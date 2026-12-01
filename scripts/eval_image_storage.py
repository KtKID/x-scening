"""截图存储格式与模型输入清晰度的离线对比评测（只读正式数据，不改任何原图）。

用途：在真实截图样本上回答两个问题，并给出可复现的数字与肉眼对比图。
  1. 换存储格式（JPEG q70 → WebP/AVIF）后，体积省多少、文字是否仍然清晰；
  2. 当前拼图前的等比缩放（每帧 ≤1440×810）丢了多少文字。

“清晰”的客观指标用 macOS Vision OCR：以原图 OCR 结果为参照，统计各变体的
行召回率（参照行在变体中被识别出的比例，按字数加权）与字符召回率。同时给出
PSNR/SSIM、编码耗时、系统 ImageIO 能否解码（即 Vision 能否直接读该格式）。

运行（项目根，macOS）：
  PYTHONPATH=src .venv/bin/python -B scripts/eval_image_storage.py --samples 40
  # 指定目录 / 只评测某几天 / 同时比较 OCR 档位
  PYTHONPATH=src .venv/bin/python -B scripts/eval_image_storage.py \
      --screenshot-dir ~/.scening/snapshots --days 2026-11-28,2026-11-29 --ocr fast,accurate
  # 先用 screencapture 采集无损 PNG 作参照（排除“原图已是 JPEG”带来的偏差）
  PYTHONPATH=src .venv/bin/python -B scripts/eval_image_storage.py --capture 10 --capture-interval 20

输出：tmp/eval-image-<时间>/report.md、results.csv、panels/*.png（同一文字区域各变体并排）。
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
from pathlib import Path
import random
import statistics
import subprocess
import sys
import time
from typing import Callable, Dict, List, Optional, Tuple

from PIL import Image, ImageChops, ImageDraw, ImageFont, ImageStat, features

ROOT = Path(__file__).resolve().parents[1]

# 当前生产参数（observer.yaml 默认值），用于“现状”基线。
CURRENT_JPEG_QUALITY = 70
COMPOSITE_MAX = (1440, 810)
COMPOSITE_JPEG_QUALITY = 85


# ---------------------------------------------------------------- 变体定义

@dataclass(frozen=True)
class Variant:
    """一种待评测的编码方式。downscale 为 None 表示保持采集尺寸。"""
    name: str
    fmt: str
    params: dict
    downscale: Optional[Tuple[int, int]] = None
    note: str = ''


def build_variants(include_avif: bool) -> List[Variant]:
    """组装变体列表；AVIF 仅在本机 Pillow 支持时加入。"""
    items = [
        Variant('jpeg70_current', 'JPEG', dict(quality=CURRENT_JPEG_QUALITY, optimize=True), note='生产现状'),
        Variant('jpeg70_progressive', 'JPEG', dict(quality=CURRENT_JPEG_QUALITY, optimize=True, progressive=True)),
        Variant('webp75', 'WEBP', dict(quality=75, method=4)),
        Variant('webp85', 'WEBP', dict(quality=85, method=4)),
        Variant('webp_lossless', 'WEBP', dict(lossless=True, method=4)),
    ]
    if include_avif:
        items += [
            Variant('avif60_s8', 'AVIF', dict(quality=60, speed=8)),
            Variant('avif70_s8', 'AVIF', dict(quality=70, speed=8)),
        ]
    items += [
        Variant('composite_current', 'JPEG', dict(quality=COMPOSITE_JPEG_QUALITY, optimize=True),
                downscale=COMPOSITE_MAX, note='模型实际看到的每帧（缩放+q85）'),
        Variant('composite_webp85', 'WEBP', dict(quality=85, method=4), downscale=COMPOSITE_MAX),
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
    import math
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
    """一次 OCR：ok 表示系统能解码并完成识别；boxes 为 Vision 归一化框（左下原点）。"""
    ok: bool
    lines: List[str] = field(default_factory=list)
    boxes: List[Tuple[float, float, float, float]] = field(default_factory=list)
    error: str = ''


def make_ocr(level: str) -> Callable[[bytes], OcrResult]:
    """返回指定档位的 OCR 函数；语言与生产一致（zh-Hans, en-US），关闭语言纠正。

    直接把编码后的字节交给 VNImageRequestHandler，因此同时验证了 ImageIO 对该格式的解码能力，
    与生产 sensitive_guard.ocr_lines 的读取方式相同。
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


def line_recall(reference: List[str], candidate: List[str], threshold: float = 0.85) -> Optional[float]:
    """参照行被识别出的比例，按字数加权；相似度≥threshold 视为识别出。参照为空返回 None。"""
    ref = [_normalize(x) for x in reference]
    ref = [x for x in ref if len(x) >= 2]
    if not ref:
        return None
    pool = [_normalize(x) for x in candidate]
    exact = set(pool)
    total = hit = 0
    for line in ref:
        total += len(line)
        if line in exact:
            hit += len(line)
            continue
        for other in pool:
            if not other or abs(len(other) - len(line)) > max(4, len(line) // 2):
                continue
            matcher = difflib.SequenceMatcher(None, line, other, autojunk=False)
            if matcher.quick_ratio() >= threshold and matcher.ratio() >= threshold:
                hit += len(line)
                break
    return hit / total


def char_recall(reference: List[str], candidate: List[str]) -> Optional[float]:
    """字符多重集合召回：参照中每个非空白字符在变体中出现的比例。"""
    ref = Counter(_normalize(''.join(reference)))
    if not ref:
        return None
    got = Counter(_normalize(''.join(candidate)))
    return sum((ref & got).values()) / sum(ref.values())


# ---------------------------------------------------------------- 样本

def discover(screenshot_dir: Path, days: Optional[List[str]]) -> List[Path]:
    """列出正式截图（jpg/webp/avif），跳过隐藏的事件临时目录；可按日期子目录过滤。"""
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


def resolve_screenshot_dir(args) -> Path:
    """优先命令行目录，其次读取项目配置的 screenshotDir。"""
    if args.screenshot_dir:
        return Path(args.screenshot_dir).expanduser().resolve()
    sys.path.insert(0, str(ROOT / 'src'))
    from scening.observer_config import load_config
    config_path = Path(args.config).expanduser() if args.config else ROOT / 'home' / 'observer.yaml'
    return Path(load_config(config_path).screenshotDir)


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


# ---------------------------------------------------------------- 主流程

def summarize(rows: List[dict], variants: List[Variant], levels: List[str]) -> str:
    """聚合为 Markdown 报告：每个变体的体积、画质与 OCR 召回。"""
    def values(name, key):
        return [r[key] for r in rows if r['variant'] == name and r.get(key) not in (None, '')]

    def fmt(items, digits=1, scale=1.0):
        if not items:
            return '—'
        return f'{statistics.mean(items) * scale:.{digits}f}'

    base_bytes = {r['sample']: r['bytes'] for r in rows if r['variant'] == variants[0].name}
    lines = ['| 变体 | 平均大小 KB | 相对当前 | 编码 ms | PSNR dB | SSIM | 系统可解码 |'
             + ''.join(f' {lv} 行召回 | {lv} 最差10% |' for lv in levels),
             '| --- | ---: | ---: | ---: | ---: | ---: | :---: |' + ' ---: | ---: |' * len(levels)]
    for variant in variants:
        mine = [r for r in rows if r['variant'] == variant.name]
        if not mine:
            continue
        ratios = [r['bytes'] / base_bytes[r['sample']] for r in mine if base_bytes.get(r['sample'])]
        decodable = [r for r in mine if r.get('decodable') != '']
        decode_text = '—' if not decodable else f"{sum(r['decodable'] for r in decodable)}/{len(decodable)}"
        row = (f"| {variant.name} | {fmt([r['bytes'] / 1024 for r in mine])} | {fmt(ratios, 0, 100)}% "
               f"| {fmt(values(variant.name, 'encode_ms'), 0)} | {fmt(values(variant.name, 'psnr'))} "
               f"| {fmt(values(variant.name, 'ssim'), 3)} | {decode_text} |")
        for level in levels:
            recalls = sorted(values(variant.name, f'{level}_line_recall'))
            worst = recalls[:max(1, len(recalls) // 10)] if recalls else []
            row += f' {fmt(recalls, 1, 100)}% | {fmt(worst, 1, 100)}% |'
        lines.append(row)
    return '\n'.join(lines)


def main(argv=None):
    parser = argparse.ArgumentParser(description='截图存储格式与清晰度对比评测（只读）')
    parser.add_argument('--config', help='observer.yaml 路径，默认 home/observer.yaml')
    parser.add_argument('--screenshot-dir', help='直接指定截图根目录，优先于配置')
    parser.add_argument('--days', help='只取这些日期子目录，逗号分隔，如 2026-11-28,2026-11-29')
    parser.add_argument('--samples', type=int, default=40, help='抽样张数，默认 40')
    parser.add_argument('--seed', type=int, default=20261201)
    parser.add_argument('--capture', type=int, default=0, help='改用 screencapture 新采 N 张无损 PNG 作参照')
    parser.add_argument('--capture-interval', type=float, default=15.0, help='新采样间隔秒')
    parser.add_argument('--ocr', default='fast', help='OCR 档位：fast / accurate / fast,accurate / none')
    parser.add_argument('--panels', type=int, default=8, help='输出肉眼对比图的样本数')
    parser.add_argument('--out', help='输出目录，默认 tmp/eval-image-<时间>')
    args = parser.parse_args(argv)

    out = Path(args.out) if args.out else ROOT / 'tmp' / ('eval-image-' + datetime.now().strftime('%Y%m%d-%H%M%S'))
    (out / 'panels').mkdir(parents=True, exist_ok=True)

    if args.capture:
        samples = capture_fresh(out, args.capture, args.capture_interval)
        source_note = f'screencapture 新采无损 PNG {len(samples)} 张（主屏，物理像素）'
    else:
        root = resolve_screenshot_dir(args)
        days = [d.strip() for d in args.days.split(',')] if args.days else None
        files = discover(root, days)
        if not files:
            parser.error(f'{root} 下没有找到截图')
        samples = sample(files, args.samples, args.seed)
        source_note = f'{root} 中 {len(files)} 张正式截图按日期轮转抽样 {len(samples)} 张（参照本身是 JPEG q70）'

    levels = [] if args.ocr == 'none' else [x.strip() for x in args.ocr.split(',') if x.strip()]
    ocr = {level: make_ocr(level) for level in levels}
    variants = build_variants(features.check('avif'))
    rows: List[dict] = []

    for index, path in enumerate(samples, 1):
        with Image.open(path) as opened:
            reference = opened.convert('RGB')
        original_bytes = path.stat().st_size
        ref_data = path.read_bytes()
        ref_ocr = {level: run(ref_data) for level, run in ocr.items()}
        decoded: Dict[str, Image.Image] = {}
        captions: Dict[str, str] = {}
        for variant in variants:
            data, size, elapsed = encode(reference, variant)
            image = Image.open(io.BytesIO(data)).convert('RGB')
            row = dict(sample=str(path), sample_bytes=original_bytes, width=reference.width,
                       height=reference.height, variant=variant.name, out_width=size[0], out_height=size[1],
                       bytes=len(data), encode_ms=round(elapsed, 1), psnr=round(psnr(reference, image), 2),
                       ssim=ssim(reference, image), decodable='')
            for level, run in ocr.items():
                result = run(data)
                row['decodable'] = result.ok
                row[f'{level}_ref_lines'] = len(ref_ocr[level].lines)
                row[f'{level}_lines'] = len(result.lines)
                row[f'{level}_line_recall'] = line_recall(ref_ocr[level].lines, result.lines)
                row[f'{level}_char_recall'] = char_recall(ref_ocr[level].lines, result.lines)
            rows.append(row)
            if index <= args.panels:
                decoded[variant.name] = image
                recall = row.get(f'{levels[0]}_line_recall') if levels else None
                captions[variant.name] = f'{len(data) // 1024}KB' + (
                    f'  line-recall {recall * 100:.0f}%' if recall is not None else '')
            else:
                image.close()
        if index <= args.panels:
            boxes = ref_ocr[levels[0]].boxes if levels else []
            keep = {k: v for k, v in decoded.items()
                    if k in ('jpeg70_current', 'webp75', 'avif60_s8', 'composite_current')}
            save_panel(out / 'panels' / f'{index:02d}-{path.stem}.png', reference, keep,
                       densest_region(boxes, reference.size), captions)
            for image in decoded.values():
                image.close()
        reference.close()
        print(f'[{index}/{len(samples)}] {path.name}', flush=True)

    keys = sorted({k for row in rows for k in row}, key=lambda k: (k != 'sample', k != 'variant', k))
    with (out / 'results.csv').open('w', newline='', encoding='utf-8') as stream:
        writer = csv.DictWriter(stream, fieldnames=keys)
        writer.writeheader()
        writer.writerows(rows)

    import platform
    report = [
        '# 截图存储与清晰度评测',
        '',
        f'- 生成时间：{datetime.now().isoformat(timespec="seconds")}',
        f'- 系统：macOS {platform.mac_ver()[0] or "（非 macOS）"}，Pillow {Image.__version__}，'
        f'AVIF {"支持" if features.check("avif") else "不支持"}，WebP {"支持" if features.check("webp") else "不支持"}',
        f'- 样本：{source_note}',
        f'- OCR：{"、".join(levels) if levels else "未启用"}；参照 = 原图 OCR 结果；行相似度≥0.85 记为识别出',
        '',
        summarize(rows, variants, levels),
        '',
        '## 怎么读',
        '',
        '- **相对当前**：与 jpeg70_current 同一张图重新编码的体积比；越小越省。',
        '- **行召回**：原图能认出的文字行，在该变体里还能认出多少（按字数加权）。'
        '存储格式变体应与 jpeg70_current 持平（差距 ≤1 个百分点视为无损于分析）。',
        '- **最差10%**：召回最低的那 10% 样本的平均值，用来发现小字号、深色终端等难例。',
        '- **composite_current**：模拟模型实际拿到的每帧（缩到 1440×810 再 q85）。'
        '它与 jpeg70_current 的召回差，就是缩放丢掉的文字。',
        '- **系统可解码**：Vision 直接读该格式成功的样本数，即生产 OCR 闸门能否读取。',
        '- 肉眼对比：panels/ 下每张图是同一文字密集区域在参照、当前、WebP、AVIF、拼图帧下的样子。',
    ]
    (out / 'report.md').write_text('\n'.join(report) + '\n', encoding='utf-8')
    print(f'\n报告：{out / "report.md"}')


if __name__ == '__main__':
    main()
