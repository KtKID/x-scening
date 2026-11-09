"""从实际会话回填指定日期的卡片逐请求用量。

预览：PYTHONPATH=src .venv/bin/python scripts/backfill_card_token_details.py 2026-11-09 --config observer_dev.yaml
只验最新卡加 --latest；备份后写入加 --apply。两者可同时使用。
"""
import argparse
from collections import defaultdict
from contextlib import nullcontext
from datetime import datetime
import fcntl
import json
from pathlib import Path
from types import SimpleNamespace

from backfill_activity_tokens import completed_session, plan, read_records, turn_usage, write_with_backup
from scening.observer_config import load_config
from scening.screenshot_queue import analysis_lock
from scening.task_models import DayTasks, Task
from scening.task_proposal import compile_proposal
from scening.task_store import day_key, read_activities, read_tasks


def association_input(events, home):
    """还原成功 read 的各页原始 JSON，拒绝缺页、冲突和非整理输入。"""
    pages = {}
    totals = set()
    inputs = set()
    for event in events:
        if event['type'] != 'tool/result':
            continue
        data = event['data']
        meta = data.get('meta') or {}
        source = Path(meta.get('path', ''))
        if (source.name != 'organize-input.json' or source.parent.parent != home / 'kmh'
                or not source.parent.name.startswith('task-timeline-')
                or data['message'].get('isError') is not False):
            continue
        inputs.add(source)
        totals.add(meta['totalLines'])
        for line in meta['lines']:
            number, text = line['number'], line['text']
            if pages.setdefault(number, text) != text:
                return None
    if len(inputs) != 1 or len(totals) != 1 or not pages:
        return None
    total = next(iter(totals))
    if len(pages) != total or min(pages) != 1 or max(pages) != total:
        return None
    return json.loads('\n'.join(pages[number] for number in range(1, total + 1)))


def association_result(events):
    """取已接受的工具建议或旧运行时最终 JSON 文本。"""
    calls = {}
    accepted = []
    reply = ''
    for event in events:
        data = event['data']
        if event['type'] == 'tool/call' and data['name'] == 'task-connect':
            calls[data['callId']] = data['arguments']
        elif event['type'] == 'tool/result':
            result = data['message']
            arguments = calls.get(result['toolCallId'])
            if arguments and result.get('isError') is False and any(
                block.get('text') == '{"accepted":true}' for block in result['content']
            ):
                accepted.append(arguments)
        elif event['type'] == 'assistant/message':
            reply = ''.join(block['text'] for block in data['message']['content'] if block['type'] == 'text')
    if calls:
        if len(accepted) != 1:
            return None
        return json.dumps({**json.loads(accepted[0]), 'schemaVersion': 2})
    return reply or None


def matching_assignments(payload, result, day, rows, saved, tasks):
    """重走正式建议校验，核对当前关系的任务、动作和原文依据。"""
    batch = [rows[row['id']] for row in payload['activities']]
    if any(source['signature'] != row['signature'] for source, row in zip(payload['activities'], batch)):
        return len(batch), set()
    catalog = [Task.model_validate(item) for item in payload['tasks']]
    before = SimpleNamespace(tasks=catalog, assignments=[], progress=[])
    compiled_tasks, assignments, _ = compile_proposal(result, batch, before, day, batch)
    # 原有任务沿用其 ID；重放编译生成的临时 ID 按完整声明匹配当日保存的任务。
    existing = {task.taskId for task in catalog}
    aliases = {task_id: task_id for task_id in existing}
    for task in compiled_tasks[len(catalog):]:
        ids = [item.taskId for item in tasks
               if (item.title, item.object, item.goal) == (task.title, task.object, task.goal)]
        if len(ids) == 1:
            aliases[task.taskId] = ids[0]
    matched = set()
    for item in assignments:
        old = saved.get(item.activityId)
        if old is None or old.sourceSignature != item.sourceSignature:
            continue
        if any(link.taskId not in aliases for link in item.taskLinks):
            continue
        links = [link.model_copy(update={'taskId': aliases[link.taskId]}) for link in item.taskLinks]
        if links == old.taskLinks and item.unassignedEvidence == old.unassignedEvidence:
            matched.add(item.activityId)
    return len(batch), matched


def association_plan(home, day, rows, doc, raw, selected):
    """仅使用唯一可对账的会话，保持已知批次 ID 和全批用量。"""
    saved = {item.activityId: item for item in doc.assignments}
    current = {row['id']: row for row in rows}
    groups = defaultdict(set)
    for item in doc.assignments:
        if item.associationBatchId:
            groups[item.associationBatchId].add(item.activityId)
    known = {saved[key].associationBatchId for key in selected & saved.keys()}
    batches = raw.get('associationBatches', {})
    found = defaultdict(dict)
    start = datetime.fromisoformat(day).astimezone().timestamp()
    for file in (home / 'kmh' / 'sessions-scening').rglob('*.jsonl'):
        try:
            if file.stat().st_mtime < start or (session := completed_session(file)) is None:
                continue
            session_id, events = session
            payload = association_input(events, home)
            if not payload or payload['day'] != day:
                continue
            result = association_result(events)
            usage = turn_usage(events)
            if not result or not usage:
                continue
            size, matched = matching_assignments(payload, result, day, current, saved, doc.tasks)
            for key in selected & matched:
                batch_id = saved[key].associationBatchId
                if batch_id is None:
                    found[key][session_id] = (size, usage)
            for batch_id in known & batches.keys():
                batch = batches[batch_id]
                if (not batch.get('tokenSteps') and groups[batch_id] <= matched
                        and batch['activityCount'] == size and batch['tokenCount'] == usage.total):
                    found[batch_id][session_id] = (size, usage)
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            # 残缺日志、变化来源或建议不一致均不进入候选。
            continue
    changed = set()
    for assignment in raw['assignments']:
        key = assignment['activityId']
        if key not in selected:
            continue
        known_id = assignment.get('associationBatchId')
        candidates = found[known_id or key]
        if len(candidates) != 1:
            continue
        session, (size, usage) = next(iter(candidates.items()))
        batch_id = known_id or session
        steps = [step.model_dump(mode='json') for step in usage.steps]
        batches[batch_id] = dict(batchId=batch_id, tokenCount=usage.total, activityCount=size, tokenSteps=steps)
        assignment['associationBatchId'] = batch_id
        changed.add(batch_id)
    if changed:
        raw['associationBatches'] = batches
        DayTasks.model_validate(raw)
    return raw, changed


def encoded(value):
    """原子写入前生成完整 UTF-8 文档。"""
    return (json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + '\n').encode()


def main():
    """只读预览默认选全天，写入前锁住原写入者并逐文件备份。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('day', type=day_key)
    parser.add_argument('--config', type=Path)
    parser.add_argument('--latest', action='store_true')
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    try:
        config = load_config(args.config)
        home, day = config.home, args.day
        activity_file = home / 'records' / f'{day}.json'
        task_file = home / 'task-timeline' / f'{day}.json'
        activity_bytes = activity_file.read_bytes()
        records = read_records(activity_bytes, day)
        if not records:
            raise ValueError('指定日期无活动记录')
        rows, _ = read_activities(home, day)
        latest = max(range(len(records)),
                     key=lambda index: (datetime.fromisoformat(records[index]['start']), index))
        selected = {row['id'] for row in (rows[-1:] if args.latest else rows)}
        updates, _, _, unreadable = plan(config, records, include_steps=True)
        if args.latest:
            updates = {index: value for index, value in updates.items() if index == latest}
        revised = [dict(row, **updates.get(index, {})) for index, row in enumerate(records)]
        tasks = None
        changed = set()
        if task_file.is_file():
            task_bytes = task_file.read_bytes()
            doc = read_tasks(home, day)
            tasks, changed = association_plan(home, day, rows, doc, json.loads(task_bytes), selected)
        assoc = {item['activityId']: tasks.get('associationBatches', {}).get(item.get('associationBatchId'))
                 for item in tasks['assignments']} if tasks else {}
        result = {
            'day': day, 'activities': len(selected), 'imageUpdates': len(updates),
            'associationBatchUpdates': len(changed), 'unreadableLogs': unreadable,
            'imageWithSteps': sum(bool(row.get('tokenSteps')) for row in ([revised[latest]] if args.latest else revised)),
            'associationWithSteps': sum(bool((assoc.get(key) or {}).get('tokenSteps')) for key in selected),
            'backups': [],
        }
        if args.latest:
            result.update(start=revised[latest]['start'], imageSteps=revised[latest].get('tokenSteps'),
                          associationSteps=(assoc.get(rows[-1]['id']) or {}).get('tokenSteps'))
        if args.apply and (updates or changed):
            task_lock = (task_file.parent / '.organize.lock').open('a') if changed else nullcontext()
            with task_lock as lock, analysis_lock(config, day) as acquired:
                if lock is not None:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                if not acquired or activity_file.read_bytes() != activity_bytes or (
                    changed and task_file.read_bytes() != task_bytes
                ):
                    raise RuntimeError('当天数据正在更新，请重新预览')
                if (updates and activity_file.is_symlink()) or (changed and task_file.is_symlink()):
                    raise RuntimeError('回填目标须为原始记录文件')
                if updates:
                    output = encoded(revised)
                    read_records(output, day)
                    result['backups'].append(str(write_with_backup(activity_file, activity_bytes, output).relative_to(home)))
                if changed:
                    result['backups'].append(str(write_with_backup(task_file, task_bytes, encoded(tasks)).relative_to(home)))
        print(json.dumps(result, ensure_ascii=False, indent=2))
    except (OSError, ValueError, RuntimeError) as error:
        parser.exit(1, f'回填失败：{error}\n')


if __name__ == '__main__':
    main()
