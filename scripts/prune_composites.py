"""清理或重建派生拼图（home/analysis 下的三帧拼图 JPEG）。

拼图只在模型分析时使用；每条新记录的 frames 保存了三张原图引用与采集信息，可随时重建。
本脚本处理 analysis.keepComposite=false 之前留下的历史拼图，以及失败重试留下的孤儿拼图。

用法（项目根）：
  # 1. 只统计，不删除（默认）：列出可删、保留、孤儿三类的数量与体积
  PYTHONPATH=src .venv/bin/python -B scripts/prune_composites.py prune
  # 2. 确认统计结果后执行删除
  PYTHONPATH=src .venv/bin/python -B scripts/prune_composites.py prune --apply
  # 3. 需要拼图时（如模型验收）按原图重建某天的拼图，输出到 tmp，不写回 home
  PYTHONPATH=src .venv/bin/python -B scripts/prune_composites.py rebuild --day 2026-11-30

publish 安装加 --config <observer-home>/observer.yaml。

删除规则（只删 home/analysis 内的 .jpg）：
  - 可删：被活动记录引用，且该记录 frames 非空、三张原图都在；
  - 保留：被没有 frames 的旧记录引用，或原图有缺失（拼图是唯一图片证据）；
  - 孤儿：没有任何记录引用，且修改时间早于 --min-age-minutes（默认 60 分钟，避开正在分析的批次）。
执行删除时逐日取得与实时分析、补分析相同的同日锁；该日正在分析时跳过并提示。
活动记录、原图、frames 与索引都不修改。
"""
from __future__ import annotations

import argparse
from collections import defaultdict
from contextlib import ExitStack
from dataclasses import dataclass, field
from datetime import date, datetime
import json
from pathlib import Path
import sys
import time
from typing import Dict, List, Optional

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'src'))

from scening.observer_config import load_config  # noqa: E402


@dataclass
class Plan:
    """一次扫描结果：按日期分组的可删、保留、孤儿拼图及读取问题。"""
    deletable: Dict[str, List[Path]] = field(default_factory=lambda: defaultdict(list))
    kept: Dict[str, List[Path]] = field(default_factory=lambda: defaultdict(list))
    orphans: Dict[str, List[Path]] = field(default_factory=lambda: defaultdict(list))
    problems: List[str] = field(default_factory=list)

    def candidates(self) -> set[Path]:
        """返回本次核实为可删的路径，供锁内取两次结果的交集。"""
        return {p for groups in (self.deletable, self.orphans) for paths in groups.values() for p in paths}


def resolve(home: Path, reference: str) -> Path:
    """记录中的图片引用：绝对路径原样使用，相对路径以 home 为基准。"""
    path = Path(reference)
    return path if path.is_absolute() else home / path


def read_records(home: Path, problems: List[str]) -> List[dict]:
    """读取全部活动记录，将目录读取失败、损坏文件和无效行报给调用方。"""
    rows: List[dict] = []
    directory = home / 'records'
    try:
        paths = sorted(path for path in directory.iterdir() if path.suffix == '.json')
    except OSError as error:
        problems.append(f'记录目录无法读取：{directory}（{error}）')
        return rows
    for path in paths:
        try:
            data = json.loads(path.read_text(encoding='utf-8'))
        except (OSError, ValueError) as error:
            problems.append(f'记录无法读取：{path.name}（{error}）')
            continue
        if not isinstance(data, list) or not all(isinstance(item, dict) for item in data):
            problems.append(f'记录格式错误，期望活动对象列表：{path.name}')
            continue
        rows.extend(data)
    return rows


def scan(home: Path, min_age_minutes: float, before: Optional[date] = None) -> Plan:
    """按引用分类拼图；指定 before 时只统计严格早于该日的直属日期目录。"""
    plan = Plan()
    analysis = (home / 'analysis').resolve()
    if not analysis.is_dir():
        return plan
    keep: set = set()
    removable: set = set()
    records = read_records(home, plan.problems)
    if plan.problems:
        return plan
    for record in records:
        targets = {resolve(home, record[key]).resolve() for key in ('screenshot', 'mini')
                   if isinstance(record.get(key), str) and record[key].strip()}
        frames = record.get('frames') or []
        complete = bool(frames) and all(
            isinstance(frame, dict) and isinstance(frame.get('screenshot'), str)
            and resolve(home, frame['screenshot']).is_file() for frame in frames)
        (removable if complete else keep).update(targets)
    removable -= keep  # 任一记录仍需要它作为唯一图片时保留
    cutoff = time.time() - min_age_minutes * 60
    for path in sorted(analysis.rglob('*.jpg')):
        day = path.parent.name
        if before is not None:
            try:
                folder_date = date.fromisoformat(day)
            except ValueError:
                continue
            if path.parent.parent != analysis or folder_date.isoformat() != day or folder_date >= before:
                continue
        resolved = path.resolve()
        if resolved in keep:
            plan.kept[day].append(path)
        elif resolved in removable:
            plan.deletable[day].append(path)
        elif path.stat().st_mtime < cutoff:
            plan.orphans[day].append(path)
    return plan


def size_mb(groups: Dict[str, List[Path]]) -> float:
    return sum(p.stat().st_size for paths in groups.values() for p in paths if p.exists()) / 1024 / 1024


def count(groups: Dict[str, List[Path]]) -> int:
    return sum(len(paths) for paths in groups.values())


def report_problems(plan: Plan) -> int:
    """将记录读取问题逐一打印，并返回失败退出码。"""
    for problem in plan.problems:
        print(f'[问题] {problem}')
    print('无法核对所有记录的图片引用，清理已中止。')
    return 2


def prune(config, apply: bool, min_age_minutes: float, list_path: Optional[Path], before: Optional[date] = None) -> int:
    """统计并（--apply 时）删除可删与孤儿拼图；返回退出码。"""
    from scening.screenshot_queue import analysis_lock
    from scening.task_store import day_key

    home = Path(config.home)
    plan = scan(home, min_age_minutes, before)
    if plan.problems:
        return report_problems(plan)
    print(f'home：{home}')
    print(f'可删（记录有 frames 且原图齐全）：{count(plan.deletable)} 张，{size_mb(plan.deletable):.1f} MB')
    print(f'孤儿（无记录引用，早于 {min_age_minutes:g} 分钟）：{count(plan.orphans)} 张，{size_mb(plan.orphans):.1f} MB')
    print(f'保留（旧记录无 frames 或原图缺失）：{count(plan.kept)} 张，{size_mb(plan.kept):.1f} MB')
    if list_path:
        listing = {'deletable': plan.deletable, 'orphans': plan.orphans, 'kept': plan.kept}
        list_path.parent.mkdir(parents=True, exist_ok=True)
        list_path.write_text(json.dumps({k: {d: [str(p) for p in v] for d, v in g.items()} for k, g in listing.items()},
                                        ensure_ascii=False, indent=2), encoding='utf-8')
        print(f'明细：{list_path}')
    if not apply:
        print('当前为统计模式，未删除任何文件。确认后加 --apply 执行。')
        return 0
    removed = freed = 0
    busy: List[str] = []
    with ExitStack() as locks:
        for day in sorted(set(plan.deletable) | set(plan.orphans)):
            try:
                day_key(day)
            except ValueError:
                continue  # 兼容旧平铺目录，它没有对应的同日锁。
            if not locks.enter_context(analysis_lock(config, day, wait=False)):
                busy.append(day)
        # 扫描到拿锁之间，补分析可能已为孤儿写入记录。只处理两次都核实的路径。
        checked = scan(home, min_age_minutes, before)
        if checked.problems:
            return report_problems(checked)
        for path in sorted(plan.candidates() & checked.candidates()):
            if path.parent.name in busy:
                continue
            try:
                size = path.stat().st_size
                path.unlink()
            except FileNotFoundError:
                continue
            removed += 1
            freed += size
    print(f'已删除 {removed} 张，释放 {freed / 1024 / 1024:.1f} MB。')
    if busy:
        print(f'以下日期正在分析，已跳过，稍后重跑：{"、".join(busy)}')
    return 0


def rebuild(config, day: str, out: Optional[Path]) -> int:
    """按记录 frames 用当前 analysis 配置重建某天拼图，输出到独立目录；不改 home。"""
    from PIL import Image
    from scening.activity_memory import ActivityFrame
    from scening.analysis_batch import BatchFrame, compose_batch
    from scening.frame_store import PreparedImage

    home = Path(config.home)
    target = out or ROOT / 'tmp' / f'composites-{day}-{datetime.now().strftime("%H%M%S")}'
    path = home / 'records' / f'{day}.json'
    try:
        records = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError) as error:
        print(f'错误：无法读取 {path}：{error}', file=sys.stderr)
        return 2
    built: List[dict] = []
    skipped = 0
    for record in records:
        frames = record.get('frames') or []
        paths = [resolve(home, frame.get('screenshot', '')) for frame in frames]
        if not frames or not all(p.is_file() for p in paths):
            skipped += 1
            continue
        batch = []
        for frame, image_path in zip(frames, paths):
            with Image.open(image_path) as image:
                size = image.size
            evidence = ActivityFrame.model_validate(frame, context={'allow_absolute_images': True})
            batch.append(BatchFrame(PreparedImage(image_path, image_path, size, size), evidence))
        collage = compose_batch(batch, target, config.analysis, allow_partial=True)
        built.append({'start': record.get('start'), 'originalComposite': record.get('screenshot'),
                      'rebuilt': str(collage.original)})
    target.mkdir(parents=True, exist_ok=True)
    (target / 'index.json').write_text(json.dumps(built, ensure_ascii=False, indent=2), encoding='utf-8')
    print(f'已重建 {len(built)} 张拼图，跳过 {skipped} 条（无 frames 或原图缺失）：{target}')
    return 0


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description='清理或重建派生拼图')
    parser.add_argument('--config', help='observer.yaml 路径；默认按项目规则查找')
    commands = parser.add_subparsers(dest='command', required=True)
    p_prune = commands.add_parser('prune', help='统计并可删除历史/孤儿拼图（默认只统计）')
    p_prune.add_argument('--apply', action='store_true', help='执行删除；不加时只统计')
    p_prune.add_argument('--before', type=date.fromisoformat, help='仅处理此日期之前的拼图目录，YYYY-MM-DD；不含当天')
    p_prune.add_argument('--min-age-minutes', type=float, default=60.0, help='孤儿拼图的最小年龄，分钟')
    p_prune.add_argument('--list', type=Path, help='把三类明细写入该 JSON 文件')
    p_rebuild = commands.add_parser('rebuild', help='按原图重建某天拼图到独立目录')
    p_rebuild.add_argument('--day', required=True, help='日期，YYYY-MM-DD')
    p_rebuild.add_argument('--out', type=Path, help='输出目录，默认 tmp/composites-<日期>-<时间>')
    args = parser.parse_args(argv)
    config = load_config(Path(args.config).expanduser() if args.config else None)
    if args.command == 'prune':
        if args.min_age_minutes < 0:
            parser.error('--min-age-minutes 不能为负数')
        return prune(config, args.apply, args.min_age_minutes, args.list, args.before)
    return rebuild(config, args.day, args.out)


if __name__ == '__main__':
    sys.exit(main())
