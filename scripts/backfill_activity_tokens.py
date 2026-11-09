"""从本地 KMH 已完成会话恢复按日活动的实际 token 用量。

预览：PYTHONPATH=src .venv/bin/python scripts/backfill_activity_tokens.py 2026-11-09
写入：同一命令加 --apply。可用 --config 选择数据目录。
"""
import argparse
from collections import Counter, defaultdict
from datetime import datetime
import json
import os
from pathlib import Path
from stat import S_IMODE
import tempfile

from pydantic import TypeAdapter, ValidationError

from scening.activity_memory import EVENT_LIST, TokenCount
from scening.observation_generated import ObservationResult
from scening.observer_config import load_config
from scening.screenshot_queue import analysis_lock
from scening.task_store import day_key


TOKEN_COUNT = TypeAdapter(TokenCount)


def read_records(raw, day):
    """校验原始记录的结构和日期，同时保留原始字段、顺序及时间写法。"""
    records = json.loads(raw)
    EVENT_LIST.validate_python(records, context={'allow_absolute_images': True})
    if any(datetime.fromisoformat(row['start']).date().isoformat() != day for row in records):
        raise ValueError('活动日期与文件名不符')
    return records


def submission_key(arguments):
    """复现观察工具提交前的标签去重，与已保存的完整观察对象对齐。"""
    observation = ObservationResult.model_validate({'app_tags': [], **arguments, 'schema_version': 1})
    observation.app_tags = list(dict.fromkeys(observation.app_tags))
    observation.task_types = list(dict.fromkeys(observation.task_types))
    return observation.model_dump_json()


def count_usage(usage):
    """按运行时相同口径优先取报告总量，次选输入、输出及缓存分项。"""
    total = usage.get('totalTokens')
    if total is None:
        total = sum(
            TOKEN_COUNT.validate_python(usage[field]) for field in ('inputTokens', 'outputTokens')
        ) + sum(
            TOKEN_COUNT.validate_python(usage.get(field, 0)) for field in ('cacheReadTokens', 'cacheWriteTokens')
        )
    return TOKEN_COUNT.validate_python(total)


def turn_usage(events):
    """累加所有模型步骤及有回报用量的尝试，步骤用量缺失时返回 None。"""
    counts = []
    try:
        for event in events:
            data = event['data']
            if event['type'] == 'assistant/message':
                counts.append(count_usage(data.get('usage') or {}))
            elif event['type'] == 'assistant/attempt':
                for item in reversed(data['stream']):
                    if item['type'] == 'chunk' and item['chunk']['type'] == 'usage':
                        counts.append(count_usage(item['chunk']['usage']))
                        break
        return TOKEN_COUNT.validate_python(sum(counts)) if counts else None
    except (KeyError, ValidationError):
        return None


def session_evidence(path, images):
    """核对独立会话的成功读图和已确认提交，返回拼图、完整观察、会话 ID 与用量。"""
    with path.open(encoding='utf-8') as stream:
        header = json.loads(stream.readline())
        if header.get('type') != 'session' or not header.get('id', '').startswith('x-scening-'):
            return None
        events = [json.loads(line) for line in stream if line.strip()]
    ends = [event['data'] for event in events if event['type'] == 'turn/end']
    if len(ends) != 1 or ends[0]['reason']['kind'] != 'completed':
        return None
    events = [event for event in events if event['data'].get('turn') == ends[0]['turn']]
    calls = {}
    reads = set()
    submissions = set()
    for event in events:
        data = event['data']
        if event['type'] == 'tool/call':
            calls[data['callId']] = data
        if event['type'] != 'tool/result':
            continue
        message = data['message']
        call = calls.pop(message['toolCallId'], None)
        if call is None or message.get('isError') is not False:
            continue
        if call['name'] == 'read_image':
            image = json.loads(call['arguments'])['file_path']
            if image == data.get('meta', {}).get('path'):
                reads.add(image)
        elif call['name'] == 'submit_observation' and reads and any(
            block.get('type') == 'text' and block.get('text') == '{"accepted":true}'
            for block in message['content']
        ):
            submissions.add(submission_key(json.loads(call['arguments'])))
    if len(reads) != 1 or len(submissions) != 1:
        return None
    image = next(iter(reads))
    if image not in images:
        return None
    return (image, next(iter(submissions))), header['id'], turn_usage(events)


def plan(config, records):
    """按完整拼图路径与观察结果匹配会话，保持有值或有歧义的原记录。"""
    images = [str((config.home / row['mini']).resolve()) for row in records]
    occurrences = Counter(images)
    sessions = defaultdict(lambda: defaultdict(set))
    unreadable = 0
    for path in (config.home / 'kmh' / 'sessions-scening').rglob('*.jsonl'):
        try:
            evidence = session_evidence(path, occurrences)
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            unreadable += 1
            continue
        if evidence is not None:
            key, session_id, count = evidence
            sessions[key][session_id].add(count)

    updates = {}
    skipped = []
    existing = 0
    for index, (image, row) in enumerate(zip(images, records)):
        if row.get('tokenCount') is not None:
            existing += 1
            continue
        observation = row.get('observation')
        candidates = sessions.get(
            (image, ObservationResult.model_validate(observation).model_dump_json()), {}
        ) if observation else {}
        if occurrences[image] != 1 or len(candidates) > 1:
            reason = '拼图或会话匹配有歧义'
        elif not candidates:
            reason = '缺少对应的成功观察会话'
        else:
            counts = next(iter(candidates.values()))
            if len(counts) == 1 and None not in counts:
                updates[index] = next(iter(counts))
                continue
            reason = '会话用量缺失或不一致'
        skipped.append({'start': row['start'], 'reason': reason})
    return updates, existing, skipped, unreadable


def apply_updates(config, day, target, original, records, updates):
    """持同日分析锁保存原字节备份，再用同目录临时文件原子替换当日记录。"""
    revised = [dict(row, tokenCount=updates[index]) if index in updates else row
               for index, row in enumerate(records)]
    output = (json.dumps(revised, ensure_ascii=False, indent=2, allow_nan=False) + '\n').encode()
    read_records(output, day)
    with analysis_lock(config, day) as acquired:
        if not acquired:
            raise RuntimeError('当天正在提交分析，稍后重跑即可')
        if target.is_symlink() or target.read_bytes() != original:
            raise RuntimeError('活动文件已变化或为符号链接，请重新预览')
        permissions = S_IMODE(target.stat().st_mode)
        backup_dir = target.parent / '.token-backups'
        backup_dir.mkdir(mode=0o700, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=backup_dir, prefix=day + '-', suffix='.json', delete=False) as backup:
            backup.write(original)
            backup.flush()
            os.fsync(backup.fileno())
        with tempfile.NamedTemporaryFile(dir=target.parent, suffix='.tmp', delete=False) as staged:
            temporary = Path(staged.name)
            try:
                staged.write(output)
                staged.flush()
                os.fchmod(staged.fileno(), permissions)
                os.fsync(staged.fileno())
                os.replace(temporary, target)
            finally:
                temporary.unlink(missing_ok=True)
    return Path(backup.name).relative_to(config.home)


def main():
    """默认只读预览，--apply 明确授权后才写指定一天。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('day', type=day_key)
    parser.add_argument('--config', type=Path)
    parser.add_argument('--apply', action='store_true', help='备份后回填匹配到的记录')
    args = parser.parse_args()
    try:
        config = load_config(args.config)
        target = config.home / 'records' / (args.day + '.json')
        original = target.read_bytes()
        records = read_records(original, args.day)
        updates, existing, skipped, unreadable = plan(config, records)
        result = {'day': args.day, 'records': len(records), 'alreadyFilled': existing,
                  'matched': len(updates), 'skipped': skipped, 'unreadableLogs': unreadable, 'written': 0}
        if args.apply and updates:
            result['backup'] = str(apply_updates(config, args.day, target, original, records, updates))
            result['written'] = len(updates)
        print(json.dumps(result, ensure_ascii=False, indent=2))
    except (OSError, ValueError, RuntimeError) as error:
        parser.exit(1, f'回填失败：{error}\n')


if __name__ == '__main__':
    main()
