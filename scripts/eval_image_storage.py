"""截图存储格式与模型输入清晰度的离线对比评测（只读正式数据，不改任何原图）。

用途：在真实截图样本上回答两个问题，并给出可复现的数字与肉眼对比图。
  1. 换存储格式（当前 JPEG → WebP/AVIF）后，体积省多少、文字是否仍然清晰；
  2. 当前拼图前的等比缩放（analysis.frameMaxWidth/Height）丢了多少文字。

“清晰”的客观指标用 macOS Vision OCR：以参照图 OCR 结果为准，统计各变体的
行召回率（参照行与变体行一对一配对，按字数加权）与字符召回率。同时给出
PSNR/SSIM、编码耗时，以及每个 OCR 档位的“成功 / 无文字 / 请求失败”计数。
基线质量与拼图尺寸读取实际生效的 observer.yaml，并写入报告。

运行（项目根，macOS）：
  PYTHONPATH=src .venv/bin/python -B scripts/eval_image_storage.py --samples 40
  # 换格式决策请用无损参照：先 screencapture 采集 PNG，再一次编码，与生产路径一致
  PYTHONPATH=src .venv/bin/python -B scripts/eval_image_storage.py --capture 10 --capture-interval 20 --ocr fast,accurate

输出：tmp/eval-image-<时间>/report.md、results.csv、panels/*.png（同一文字区域各变体并排）。
退出码：0 正常；2 参数或样本无效，或某个请求的 OCR 档位全部参照请求失败（报告仍写出）。
不安装依赖：numpy 缺失时跳过 SSIM；Pillow 不支持 AVIF 时跳过 AVIF 变体；
非 macOS 或缺 pyobjc 时可用 --ocr none 只评测体积与 PSNR。
"""
from __future__ import annotations

import argparse
import csv
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from datetime import datetime
import difflib
import io
import math
from pathlib import Path
import platform
import random
import statistics
import subprocess
import sys
import time
from typing import Callable, Dict, List, Optional, Sequence, Tuple

from PIL import Image, ImageChops, ImageDraw, ImageFont, ImageStat, features

ROOT = Path(__file__).resolve().parents[1]

# 读不到配置时的兜底值，与 observer.yaml 模板默认值一致；报告会注明来源。
FALLBACK_STORAGE_QUALITY = 70
FALLBACK_FRAME_MAX = (1440, 810)
FALLBACK_COMPOSITE_QUALITY = 85

# 判定阈值（百分点），与 docs/development/image-storage-eval.md 一致。
MAX_MEAN_DROP = 1.0
MAX_WORST_DROP = 2.0

# 生产隐私闸门使用的 OCR 档位；可用性结论以该档为准。
PRODUCTION_LEVEL = 'fast'


# ---------------------------------------------------------------- 生效参数

@dataclass(frozen=True)
class Params:
    """评测基线参数：正式图 JPEG 质量、拼图单帧上限与拼图 JPEG 质量，以及来源说明。"""
    storage_quality: int
    frame_max: Tuple[int, int]
    composite_quality: int
    source: str


def load_params(args) -> Tuple[Params, Optional[Path]]:
    """读取实际生效配置，返回基线参数与配置中的截图目录。

    参数：args.config 显式指定配置；未指定时按项目默认规则（OBSERVER_HOME、home、模板）查找。
    返回：(Params, screenshotDir)。只给 --screenshot-dir 且配置不可读时回退内置默认值，
    并在 source 中注明，screenshotDir 为 None。
    异常：显式 --config 或需要从配置取截图目录时，配置读取失败直接抛出。
    副作用：只读配置文件。
    """
    sys.path.insert(0, str(ROOT / 'src'))
    try:
        from scening.observer_config import load_config
        path = Path(args.config).expanduser() if args.config else None
        config = load_config(path)
    except Exception as error:  # 配置缺失、格式错误或依赖缺失
        if args.config or not (args.screenshot_dir or args.capture):
            raise
        return Params(FALLBACK_STORAGE_QUALITY, FALLBACK_FRAME_MAX, FALLBACK_COMPOSITE_QUALITY,
                      f'脚本内置默认值（配置不可读：{type(error).__name__}）'), None
    label = str(path) if path else '默认配置'
    params = Params(config.scening.jpegQuality,
                    (config.analysis.frameMaxWidth, config.analysis.frameMaxHeight),
                    config.analysis.jpegQuality, f'{label}（scening.jpegQuality / analysis.*）')
    return params, Path(config.screenshotDir)


# ---------------------------------------------------------------- 变体定义

@dataclass(frozen=True)
class Variant:
    """一种待评测的编码方式。

    role：baseline 为存储基线；storage 为候选存储格式；composite_baseline 为当前拼图帧；
    composite 为候选拼图帧。downscale 为 None 表示保持采集尺寸。panel 表示进入肉眼对比图。
    """
    name: str
    fmt: str
    params: dict
    role: str
    downscale: Optional[Tuple[int, int]] = None
    panel: bool = False


def build_variants(params: Params, include_avif: bool) -> List[Variant]:
    """按生效参数组装变体；基线与当前拼图帧的名称写明实际质量和尺寸。"""
    q = params.storage_quality
    w, h = params.frame_max
    cq = params.composite_quality
    items = [
        Variant(f'jpeg{q}_current', 'JPEG', dict(quality=q, optimize=True), 'baseline', panel=True),
        Variant(f'jpeg{q}_progressive', 'JPEG', dict(quality=q, optimize=True, progressive=True), 'storage'),
        Variant('webp75', 'WEBP', dict(quality=75, method=4), 'storage'),
        Variant('webp85', 'WEBP', dict(quality=85, method=4), 'storage', panel=True),
        Variant('webp90', 'WEBP', dict(quality=90, method=4), 'storage'),
        Variant('webp_lossless', 'WEBP', dict(lossless=True, method=4), 'storage'),
    ]
    if include_avif:
        items += [
            Variant('avif60_s8', 'AVIF', dict(quality=60, speed=8), 'storage'),
            Variant('avif70_s8', 'AVIF', dict(quality=70, speed=8), 'storage', panel=True),
            Variant('avif80_s8', 'AVIF', dict(quality=80, speed=8), 'storage'),
        ]
    items += [
        Variant(f'composite_{w}x{h}_q{cq}_current', 'JPEG', dict(quality=cq, optimize=True),
                'composite_baseline', downscale=(w, h), panel=True),
        Variant(f'composite_{w}x{h}_webp85', 'WEBP', dict(quality=85, method=4), 'composite', downscale=(w, h)),
    ]
    return items


def encode(image: Image.Image, variant: Variant) -> Tuple[bytes, Tuple[int, int], float]:
    """按变体缩放并编码，返回字节、编码后尺寸与编码耗时（毫秒，含缩放）。"""
    started = time.perf_counter()
    work = image
    if variant.downscale is not None:
        work = image.copy()
        work.thumbnail(variant.downscale, Image.Resampling.LANCZOS)
    output = io.BytesIO()
    work.save(output, variant.fmt, **variant.params)
    elapsed = (time.perf_counter() - started) * 1000
    size = work.size
    if work is not image:
        work.close()
    return output.getvalue(), size, elapsed


# ---------------------------------------------------------------- 画质指标

def psnr(reference: Image.Image, other: Image.Image) -> float:
    """Pillow 计算 RGB PSNR；尺寸不同时把 other 放大回参照尺寸（反映“缩放损失”）。"""
    if other.size != reference.size:
        other = other.resize(reference.size, Image.Resampling.LANCZOS)
    diff = ImageChops.difference(reference, other)
    mse = sum(ImageStat.Stat(diff).sum2) / (reference.width * reference.height * 3)
    if mse == 0:
        return 99.0
    return 10 * math.log10(255 * 255 / mse)


def ssim(reference: Image.Image, other: Image.Image) -> Optional[float]:
    """8×8 非重叠块的灰度 SSIM 均值；本机无 numpy 时返回 None。"""
    try:
        import numpy as np
    except ImportError:
        return None
    if other.size != reference.size:
        other = other.resize(reference.size, Image.Resampling.LANCZOS)
    a = np.asarray(reference.convert('L'), dtype=np.float64)
    b = np.asarray(other.convert('L'), dtype=np.float64)
    h, w = (a.shape[0] // 8) * 8, (a.shape[1] // 8) * 8
    a = a[:h, :w].reshape(h // 8, 8, w // 8, 8).swapaxes(1, 2).reshape(-1, 64)
    b = b[:h, :w].reshape(h // 8, 8, w // 8, 8).swapaxes(1, 2).reshape(-1, 64)
    c1, c2 = (0.01 * 255) ** 2, (0.03 * 255) ** 2
    ma, mb = a.mean(1), b.mean(1)
    va, vb = a.var(1), b.var(1)
    cov = ((a - ma[:, None]) * (b - mb[:, None])).mean(1)
    value = ((2 * ma * mb + c1) * (2 * cov + c2)) / ((ma ** 2 + mb ** 2 + c1) * (va + vb + c2))
    return float(value.mean())


# ---------------------------------------------------------------- Vision OCR

@dataclass
class OcrResult:
    """一次 OCR：ok 表示系统能解码并完成识别请求；boxes 为 Vision 归一化框（左下原点）。"""
    ok: bool
    lines: List[str] = field(default_factory=list)
    boxes: List[Tuple[float, float, float, float]] = field(default_factory=list)
    error: str = ''

    @property
    def status(self) -> str:
        """三态：ok 识别出文字；empty 请求成功但无文字；failed 解码或请求失败。"""
        if not self.ok:
            return 'failed'
        return 'ok' if self.lines else 'empty'


def make_ocr(level: str) -> Callable[[bytes], OcrResult]:
    """返回指定档位的 OCR 函数；语言与生产一致（zh-Hans, en-US），关闭语言纠正。

    直接把编码后的字节交给 VNImageRequestHandler，因此同时验证了 ImageIO 对该格式的解码能力，
    与生产 sensitive_guard.ocr_lines 的读取方式相同。请求失败返回 ok=False 与错误文字，不抛出。
    """
    import objc
    import Vision
    from Foundation import NSData

    recognition = {'fast': Vision.VNRequestTextRecognitionLevelFast,
                   'accurate': Vision.VNRequestTextRecognitionLevelAccurate}[level]

    def run(data: bytes) -> OcrResult:
        with objc.autorelease_pool():
            handler = Vision.VNImageRequestHandler.alloc().initWithData_options_(
                NSData.dataWithBytes_length_(data, len(data)), None)
            request = Vision.VNRecognizeTextRequest.alloc().init()
            request.setRecognitionLevel_(recognition)
            request.setRecognitionLanguages_(['zh-Hans', 'en-US'])
            request.setUsesLanguageCorrection_(False)
            ok, error = handler.performRequests_error_([request], None)
            if not ok:
                return OcrResult(False, error=str(error))
            result = OcrResult(True)
            for observation in request.results() or []:
                candidates = observation.topCandidates_(1)
                if candidates:
                    box = observation.boundingBox()
                    result.lines.append(str(candidates[0].string()))
                    result.boxes.append((box.origin.x, box.origin.y, box.size.width, box.size.height))
            return result
    return run


def _normalize(line: str) -> str:
    return ''.join(line.split()).lower()


def line_recall(reference: Sequence[str], candidate: Sequence[str], threshold: float = 0.85) -> Optional[float]:
    """参照行被识别出的比例，按字数加权；参照与候选行一对一配对。

    先做精确配对（同文字的多条参照行各消耗一条候选行），再为剩余参照行在未使用的候选行中
    找相似度最高且 ≥threshold 的一条。单字参照行只接受精确配对。参照为空返回 None。
    """
    ref = [x for x in (_normalize(line) for line in reference) if x]
    if not ref:
        return None
    pool = [x for x in (_normalize(line) for line in candidate) if x]
    used = [False] * len(pool)
    slots: Dict[str, List[int]] = defaultdict(list)
    for index, text in enumerate(pool):
        slots[text].append(index)
    total = sum(len(x) for x in ref)
    hit = 0
    pending = []
    for line in ref:
        if slots.get(line):
            used[slots[line].pop()] = True
            hit += len(line)
        else:
            pending.append(line)
    for line in pending:
        if len(line) < 2:
            continue
        best, best_ratio = None, threshold
        for index, other in enumerate(pool):
            if used[index] or abs(len(other) - len(line)) > max(4, len(line) // 2):
                continue
            matcher = difflib.SequenceMatcher(None, line, other, autojunk=False)
            if matcher.quick_ratio() < best_ratio:
                continue
            ratio = matcher.ratio()
            if ratio > best_ratio or (best is None and ratio >= threshold):
                best, best_ratio = index, ratio
        if best is not None:
            used[best] = True
            hit += len(line)
    return hit / total


def char_recall(reference: Sequence[str], candidate: Sequence[str]) -> Optional[float]:
    """字符多重集合召回：参照中每个非空白字符在变体中出现的比例。"""
    ref = Counter(_normalize(''.join(reference)))
    if not ref:
        return None
    got = Counter(_normalize(''.join(candidate)))
    return sum((ref & got).values()) / sum(ref.values())


def recall_for(ref: OcrResult, got: OcrResult, fn) -> Optional[float]:
    """参照未成功识别出文字时不计入（None）；参照有字而变体请求失败时按 0 计，表示不可用。"""
    if ref.status != 'ok':
        return None
    if got.status == 'failed':
        return 0.0
    return fn(ref.lines, got.lines)


# ---------------------------------------------------------------- 样本

def discover(screenshot_dir: Path, days: Optional[List[str]]) -> List[Path]:
    """列出正式截图（jpg/webp/avif/png），跳过隐藏的事件临时目录；可按日期子目录过滤。"""
    files = []
    for path in screenshot_dir.rglob('*'):
        if path.suffix.lower() not in ('.jpg', '.jpeg', '.webp', '.avif', '.png'):
            continue
        if any(part.startswith('.') for part in path.relative_to(screenshot_dir).parts):
            continue
        if days and path.parent.name not in days:
            continue
        files.append(path)
    return sorted(files)


def sample(files: List[Path], count: int, seed: int) -> List[Path]:
    """按日期目录轮转抽样，避免样本集中在某一天或某一段连续画面。"""
    groups: Dict[str, List[Path]] = defaultdict(list)
    for path in files:
        groups[path.parent.name].append(path)
    rng = random.Random(seed)
    for items in groups.values():
        rng.shuffle(items)
    picked: List[Path] = []
    keys = sorted(groups)
    while len(picked) < count and any(groups.values()):
        for key in keys:
            if groups[key] and len(picked) < count:
                picked.append(groups[key].pop())
    return picked


def capture_fresh(out: Path, count: int, interval: float) -> List[Path]:
    """用系统 screencapture 静默采集主屏无损 PNG，作为不含 JPEG 损失的参照。"""
    folder = out / 'captured'
    folder.mkdir(parents=True, exist_ok=True)
    paths = []
    for index in range(count):
        target = folder / f'capture-{index + 1:03d}.png'
        subprocess.run(['screencapture', '-x', '-t', 'png', str(target)], check=True)
        paths.append(target)
        print(f'[capture] {index + 1}/{count} {target.name}', flush=True)
        if index + 1 < count:
            time.sleep(interval)
    return paths


# ---------------------------------------------------------------- 肉眼对比图

def densest_region(boxes, size, crop=(900, 520)) -> Tuple[int, int, int, int]:
    """以参照 OCR 框最密集处为中心取裁剪区域（像素坐标，左上原点）；无框时取中心。"""
    width, height = size
    cw, ch = min(crop[0], width), min(crop[1], height)
    if boxes:
        centers = [((x + w / 2) * width, (1 - (y + h / 2)) * height) for x, y, w, h in boxes]
        best = max(centers, key=lambda c: sum(abs(c[0] - o[0]) < cw / 2 and abs(c[1] - o[1]) < ch / 2
                                               for o in centers))
        cx, cy = best
    else:
        cx, cy = width / 2, height / 2
    left = int(min(max(cx - cw / 2, 0), width - cw))
    top = int(min(max(cy - ch / 2, 0), height - ch))
    return left, top, left + cw, top + ch


def label_font(size):
    """优先用 macOS 系统中文字体，缺失时回退 Pillow 默认字体（中文会显示为方框）。"""
    for path in ('/System/Library/Fonts/PingFang.ttc', '/System/Library/Fonts/Hiragino Sans GB.ttc',
                 '/System/Library/Fonts/STHeiti Medium.ttc', '/Library/Fonts/Arial Unicode.ttf',
                 '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc'):
        try:
            return ImageFont.truetype(path, size)
        except OSError:
            continue
    return ImageFont.load_default(size=size)


def save_panel(path: Path, reference: Image.Image, decoded: Dict[str, Image.Image], region, captions: Dict[str, str]):
    """把同一区域在各变体下的样子纵向排列；缩放变体按模型实际像素放大回原坐标显示。"""
    font = label_font(18)
    tiles = [('reference', reference.crop(region))]
    for name, image in decoded.items():
        if image.size != reference.size:
            sx, sy = image.width / reference.width, image.height / reference.height
            small = (int(region[0] * sx), int(region[1] * sy), int(region[2] * sx), int(region[3] * sy))
            tile = image.crop(small).resize((region[2] - region[0], region[3] - region[1]), Image.Resampling.NEAREST)
        else:
            tile = image.crop(region)
        tiles.append((f'{name}  {captions.get(name, "")}', tile))
    label = 30
    width = max(tile.width for _, tile in tiles)
    canvas = Image.new('RGB', (width, sum(tile.height + label for _, tile in tiles)), (255, 255, 255))
    draw = ImageDraw.Draw(canvas)
    y = 0
    for caption, tile in tiles:
        draw.rectangle((0, y, width, y + label), fill=(246, 241, 232))
        draw.text((8, y + label / 2), caption, font=font, fill=(36, 40, 46), anchor='lm')
        canvas.paste(tile, (0, y + label))
        y += tile.height + label
    canvas.save(path, 'PNG', optimize=True)


# ---------------------------------------------------------------- 汇总

def _mean(items):
    return statistics.mean(items) if items else None


def _worst(items):
    """召回最低的 10% 样本均值（至少 1 个）。"""
    if not items:
        return None
    ordered = sorted(items)
    return statistics.mean(ordered[:max(1, len(ordered) // 10)])


def _pct(value, digits=1):
    return '—' if value is None else f'{value * 100:.{digits}f}%'


def aggregate(rows: List[dict], variants: List[Variant], levels: List[str]) -> Dict[str, dict]:
    """按变体聚合：体积、耗时、画质、每个档位的状态计数与召回均值/最差10%。"""
    base = next(v for v in variants if v.role == 'baseline').name
    base_bytes = {r['sample']: r['bytes'] for r in rows if r['variant'] == base}
    result: Dict[str, dict] = {}
    for variant in variants:
        mine = [r for r in rows if r['variant'] == variant.name]
        if not mine:
            continue
        item = dict(
            kb=_mean([r['bytes'] / 1024 for r in mine]),
            ratio=_mean([r['bytes'] / base_bytes[r['sample']] for r in mine if base_bytes.get(r['sample'])]),
            encode_ms=_mean([r['encode_ms'] for r in mine]),
            psnr=_mean([r['psnr'] for r in mine]),
            ssim=_mean([r['ssim'] for r in mine if r.get('ssim') is not None]),
        )
        for level in levels:
            item[level] = dict(
                status=Counter(r[f'{level}_status'] for r in mine),
                ref_status=Counter(r[f'{level}_ref_status'] for r in mine),
                mean=_mean([r[f'{level}_line_recall'] for r in mine if r[f'{level}_line_recall'] is not None]),
                worst=_worst([r[f'{level}_line_recall'] for r in mine if r[f'{level}_line_recall'] is not None]),
                n=sum(r[f'{level}_line_recall'] is not None for r in mine),
            )
        result[variant.name] = item
    return result


def verdicts(stats: Dict[str, dict], variants: List[Variant], levels: List[str]) -> Dict[str, Dict[str, str]]:
    """对候选存储格式逐档判定：均值降幅 ≤1 点、最差10%降幅 ≤2 点、无请求失败，全部满足为通过。"""
    base = next(v for v in variants if v.role == 'baseline').name
    out: Dict[str, Dict[str, str]] = {}
    for variant in variants:
        if variant.role != 'storage' or variant.name not in stats:
            continue
        out[variant.name] = {}
        for level in levels:
            mine, ref = stats[variant.name][level], stats[base][level]
            if mine['mean'] is None or ref['mean'] is None:
                out[variant.name][level] = '无数据'
                continue
            mean_drop = (ref['mean'] - mine['mean']) * 100
            worst_drop = (ref['worst'] - mine['worst']) * 100
            failed = mine['status'].get('failed', 0)
            passed = mean_drop <= MAX_MEAN_DROP and worst_drop <= MAX_WORST_DROP and failed == 0
            out[variant.name][level] = (f'{"通过" if passed else "未通过"}（均值 {-mean_drop:+.1f}，'
                                        f'最差10% {-worst_drop:+.1f}，失败 {failed}）')
    return out


def render_table(stats, variants, levels) -> str:
    """Markdown 汇总表；状态列为“成功/无文字/失败”。"""
    header = '| 变体 | 平均大小 KB | 相对基线 | 编码 ms | PSNR dB | SSIM |'
    align = '| --- | ---: | ---: | ---: | ---: | ---: |'
    for level in levels:
        header += f' {level} 状态 | {level} 行召回 | {level} 最差10% |'
        align += ' :---: | ---: | ---: |'
    lines = [header, align]
    for variant in variants:
        item = stats.get(variant.name)
        if not item:
            continue
        ssim_text = '—' if item['ssim'] is None else f"{item['ssim']:.3f}"
        row = (f"| {variant.name} | {item['kb']:.1f} | {_pct(item['ratio'], 0)} | {item['encode_ms']:.0f} "
               f"| {item['psnr']:.1f} | {ssim_text} |")
        for level in levels:
            s = item[level]['status']
            row += (f" {s.get('ok', 0)}/{s.get('empty', 0)}/{s.get('failed', 0)} "
                    f"| {_pct(item[level]['mean'])} | {_pct(item[level]['worst'])} |")
        lines.append(row)
    return '\n'.join(lines)


# ---------------------------------------------------------------- 主流程

def positive_int(text):
    value = int(text)
    if value < 1:
        raise argparse.ArgumentTypeError('必须为正整数')
    return value


def non_negative_int(text):
    value = int(text)
    if value < 0:
        raise argparse.ArgumentTypeError('不能为负数')
    return value


def parse_args(argv):
    parser = argparse.ArgumentParser(description='截图存储格式与清晰度对比评测（只读）')
    parser.add_argument('--config', help='observer.yaml 路径；默认按项目规则查找')
    parser.add_argument('--screenshot-dir', help='直接指定截图根目录，优先于配置中的 screenshotDir')
    parser.add_argument('--days', help='只取这些日期子目录，逗号分隔，如 2026-11-28,2026-11-29')
    parser.add_argument('--samples', type=positive_int, default=40, help='抽样张数，正整数，默认 40')
    parser.add_argument('--seed', type=int, default=20261201)
    parser.add_argument('--capture', type=non_negative_int, default=0,
                        help='改用 screencapture 新采 N 张无损 PNG 作参照（换格式决策推荐）')
    parser.add_argument('--capture-interval', type=float, default=15.0, help='新采样间隔秒')
    parser.add_argument('--ocr', default='fast', help='OCR 档位：fast / accurate / fast,accurate / none')
    parser.add_argument('--panels', type=non_negative_int, default=8, help='输出肉眼对比图的样本数')
    parser.add_argument('--out', help='输出目录，默认 tmp/eval-image-<时间>')
    args = parser.parse_args(argv)
    levels = [] if args.ocr == 'none' else [x.strip() for x in args.ocr.split(',') if x.strip()]
    unknown = [x for x in levels if x not in ('fast', 'accurate')]
    if unknown or (args.ocr != 'none' and not levels):
        parser.error(f'--ocr 只接受 fast、accurate 或 none：{args.ocr}')
    return parser, args, levels


def main(argv=None, ocr_factory: Callable[[str], Callable[[bytes], OcrResult]] = make_ocr) -> int:
    """执行评测并写出 report.md / results.csv / panels。

    参数：argv 命令行；ocr_factory 按档位返回 OCR 函数（测试可注入替身）。
    返回：退出码。0 正常；2 参数/样本无效，或某个档位全部参照 OCR 请求失败。
    副作用：只在输出目录写文件；--capture 时调用 screencapture。
    """
    parser, args, levels = parse_args(argv)
    params, config_dir = load_params(args)

    out = Path(args.out) if args.out else ROOT / 'tmp' / ('eval-image-' + datetime.now().strftime('%Y%m%d-%H%M%S'))
    (out / 'panels').mkdir(parents=True, exist_ok=True)

    if args.capture:
        samples = capture_fresh(out, args.capture, args.capture_interval)
        source_note = f'screencapture 新采无损 PNG {len(samples)} 张（主屏，物理像素）'
    else:
        root = Path(args.screenshot_dir).expanduser().resolve() if args.screenshot_dir else config_dir
        if root is None:
            parser.error('未找到截图目录：请指定 --screenshot-dir 或 --config')
        days = [d.strip() for d in args.days.split(',')] if args.days else None
        files = discover(root, days)
        if not files:
            print(f'错误：{root} 下没有找到截图', file=sys.stderr)
            return 2
        samples = sample(files, args.samples, args.seed)
        source_note = f'{root} 中 {len(files)} 张截图按日期轮转抽样 {len(samples)} 张'
    if not samples:
        print('错误：没有可评测的样本', file=sys.stderr)
        return 2
    lossy_reference = sum(p.suffix.lower() in ('.jpg', '.jpeg', '.webp', '.avif') for p in samples)

    ocr = {level: ocr_factory(level) for level in levels}
    variants = build_variants(params, features.check('avif'))
    rows: List[dict] = []

    for index, path in enumerate(samples, 1):
        with Image.open(path) as opened:
            reference = opened.convert('RGB')
        ref_ocr = {level: run(path.read_bytes()) for level, run in ocr.items()}
        decoded: Dict[str, Image.Image] = {}
        captions: Dict[str, str] = {}
        for variant in variants:
            data, size, elapsed = encode(reference, variant)
            image = Image.open(io.BytesIO(data)).convert('RGB')
            row = dict(sample=str(path), sample_bytes=path.stat().st_size, width=reference.width,
                       height=reference.height, variant=variant.name, role=variant.role,
                       out_width=size[0], out_height=size[1], bytes=len(data), encode_ms=round(elapsed, 1),
                       psnr=round(psnr(reference, image), 2), ssim=ssim(reference, image))
            for level, run in ocr.items():
                got = run(data)
                ref = ref_ocr[level]
                row.update({
                    f'{level}_ref_status': ref.status, f'{level}_ref_error': ref.error,
                    f'{level}_ref_lines': len(ref.lines),
                    f'{level}_status': got.status, f'{level}_error': got.error, f'{level}_lines': len(got.lines),
                    f'{level}_line_recall': recall_for(ref, got, line_recall),
                    f'{level}_char_recall': recall_for(ref, got, char_recall),
                })
            rows.append(row)
            if index <= args.panels and variant.panel:
                decoded[variant.name] = image
                recall = row.get(f'{levels[0]}_line_recall') if levels else None
                captions[variant.name] = f'{len(data) // 1024}KB' + (
                    f'  line-recall {recall * 100:.0f}%' if recall is not None else '')
            else:
                image.close()
        if index <= args.panels:
            boxes = ref_ocr[levels[0]].boxes if levels else []
            save_panel(out / 'panels' / f'{index:02d}-{path.stem}.png', reference, decoded,
                       densest_region(boxes, reference.size), captions)
            for image in decoded.values():
                image.close()
        reference.close()
        print(f'[{index}/{len(samples)}] {path.name}', flush=True)

    keys: List[str] = []
    for row in rows:
        keys += [k for k in row if k not in keys]
    with (out / 'results.csv').open('w', newline='', encoding='utf-8') as stream:
        writer = csv.DictWriter(stream, fieldnames=keys)
        writer.writeheader()
        writer.writerows(rows)

    stats = aggregate(rows, variants, levels)
    base = next(v for v in variants if v.role == 'baseline')
    dead_levels = [lv for lv in levels if stats[base.name][lv]['ref_status'].get('failed', 0) == len(samples)]

    report = [
        '# 截图存储与清晰度评测',
        '',
        f'- 生成时间：{datetime.now().isoformat(timespec="seconds")}',
        f'- 系统：macOS {platform.mac_ver()[0] or "（非 macOS）"}，Pillow {Image.__version__}，'
        f'AVIF {"支持" if features.check("avif") else "不支持"}，WebP {"支持" if features.check("webp") else "不支持"}',
        f'- 样本：{source_note}',
        f'- 基线参数：正式图 JPEG q{params.storage_quality}；拼图单帧 ≤{params.frame_max[0]}×{params.frame_max[1]}、'
        f'JPEG q{params.composite_quality}；来源：{params.source}',
        f'- OCR：{"、".join(levels) if levels else "未启用"}（生产隐私闸门使用 {PRODUCTION_LEVEL}）；'
        '参照 = 参照图 OCR 结果；参照行与变体行一对一配对，相似度≥0.85 记为识别出',
    ]
    for level in levels:
        s = stats[base.name][level]['ref_status']
        report.append(f'- {level} 参照请求：成功 {s.get("ok", 0)}、无文字 {s.get("empty", 0)}、失败 {s.get("failed", 0)}'
                      f'（共 {len(samples)} 张；只有“成功”的样本计入召回）')
    if dead_levels:
        report.append(f'- **无效运行**：{"、".join(dead_levels)} 档全部参照请求失败，结果不可用于判定。'
                      '请检查屏幕录制/辅助功能权限后在正常终端重跑。')
    if lossy_reference:
        report.append(f'- **参照偏差提示**：{lossy_reference}/{len(samples)} 张参照本身是有损图。'
                      f'同质量 JPEG 重编码几乎不再损失（本次基线 PSNR {stats[base.name]["psnr"]:.1f} dB），'
                      '其他格式却要重现原有 JPEG 噪点，结果会偏向基线。换格式请以 --capture 无损参照的结果为准。')
    report += ['', render_table(stats, variants, levels), '']
    if levels:
        report += ['## 存储格式判定', '',
                   f'相对 {base.name}：均值降幅 ≤{MAX_MEAN_DROP:g} 点、最差10% 降幅 ≤{MAX_WORST_DROP:g} 点、'
                   '无请求失败为通过。生产闸门的二轮文件 OCR 读取已保存图片，'
                   f'因此 {PRODUCTION_LEVEL} 档必须通过；accurate 档近似“文字是否仍可读”。', '',
                   '| 变体 | ' + ' | '.join(levels) + ' |',
                   '| --- |' + ' --- |' * len(levels)]
        for name, item in verdicts(stats, variants, levels).items():
            report.append(f'| {name} | ' + ' | '.join(item[lv] for lv in levels) + ' |')
        report.append('')
    report += [
        '## 怎么读',
        '',
        '- **相对基线**：与基线同一张图重新编码的体积比；越小越省。',
        '- **状态**：成功/无文字/失败。“失败”表示系统无法解码或 OCR 请求出错；参照有字而变体失败时召回按 0 计。',
        '- **行召回**：参照能认出的文字行，在变体里还能认出多少（一对一配对，按字数加权）。',
        '- **最差10%**：召回最低的 10% 样本均值，用来发现小字号、深色终端等难例。',
        '- **composite_*_current**：模拟模型实际拿到的每帧。它与基线的召回差，就是缩放丢掉的 OCR 可读文字；'
        '模型的阅读能力需另行验证。',
        '- 肉眼对比：panels/ 下每张图是同一文字密集区域在参照、基线、WebP、AVIF、当前拼图帧下的样子。',
    ]
    (out / 'report.md').write_text('\n'.join(report) + '\n', encoding='utf-8')
    print(f'\n报告：{out / "report.md"}')
    if dead_levels:
        print(f'错误：{"、".join(dead_levels)} 档全部参照 OCR 请求失败，本次结果无效', file=sys.stderr)
        return 2
    return 0


if __name__ == '__main__':
    sys.exit(main())
