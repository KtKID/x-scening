"""截图存储评测脚本回归测试：对应 CR 20261201 的 B1～B4。

脚本位于 scripts/，按文件路径加载。OCR 以替身注入，不依赖 macOS Vision；
样本为合成小图，输出写入临时目录并在结束后清理。
"""
import contextlib
import csv
import importlib.util
import io
from pathlib import Path
import sys
import tempfile
import unittest

from PIL import Image, ImageDraw
import yaml

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'src'))
SPEC = importlib.util.spec_from_file_location('eval_image_storage', ROOT / 'scripts' / 'eval_image_storage.py')
evaluator = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = evaluator  # dataclass 解析延迟注解时需要模块已登记
SPEC.loader.exec_module(evaluator)
OcrResult = evaluator.OcrResult


def make_sample(folder: Path, name='2026-12-01/sample.png', size=(256, 144)) -> Path:
    """在日期子目录写一张带文字的 PNG 截图样本。"""
    path = folder / name
    path.parent.mkdir(parents=True, exist_ok=True)
    image = Image.new('RGB', size, (250, 250, 250))
    ImageDraw.Draw(image).text((10, 10), 'def process_report(data):', fill=(20, 20, 20))
    image.save(path)
    return path


def run_main(argv, factory=None):
    """静默运行 main，返回 (退出码, stderr 文本)；argparse 错误转换为退出码。"""
    err = io.StringIO()
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(err):
        try:
            code = evaluator.main(argv, ocr_factory=factory) if factory else evaluator.main(argv)
        except SystemExit as error:
            code = error.code
    return code, err.getvalue()


def read_rows(out: Path):
    with (out / 'results.csv').open(encoding='utf-8') as stream:
        return list(csv.DictReader(stream))


class LineRecallTest(unittest.TestCase):
    """B1：参照行与候选行一对一配对，候选行不能重复加分。"""

    def test_duplicate_exact_line_counts_once(self):
        """原图两条相同代码行，变体只认出一条：召回应为 50%。"""
        line = 'def process_report(data):'
        self.assertAlmostEqual(evaluator.line_recall([line, line], [line]), 0.5)

    def test_fuzzy_match_does_not_reuse_exact_hit(self):
        """精确命中已消耗的候选行，不能再给近似参照行加分。"""
        ref = ['def process_report(data):', 'def process_report(data)']
        recall = evaluator.line_recall(ref, ['def process_report(data):'])
        self.assertLess(recall, 0.6)

    def test_two_near_lines_share_single_fuzzy_candidate(self):
        """两条近似参照行只有一条候选：只有一条能配对。"""
        ref = ['hello world foobar', 'hello world foobaz']
        self.assertAlmostEqual(evaluator.line_recall(ref, ['hello world fooba0']), 0.5)

    def test_single_character_lines_are_counted(self):
        """单字行计入总量，只接受精确配对。"""
        self.assertEqual(evaluator.line_recall(['x'], ['x']), 1.0)
        self.assertEqual(evaluator.line_recall(['x'], ['y']), 0.0)
        recall = evaluator.line_recall(['x', 'longer line here'], ['longer line here'])
        self.assertAlmostEqual(recall, len('longerlinehere') / (1 + len('longerlinehere')))

    def test_empty_reference_returns_none(self):
        self.assertIsNone(evaluator.line_recall([], ['abc']))
        self.assertIsNone(evaluator.line_recall(['  '], ['abc']))


class OcrStatusTest(unittest.TestCase):
    """B2：每个档位分别记录成功/无文字/失败，全部参照失败时非零退出。"""

    def test_fast_failure_not_masked_by_accurate(self):
        """fast 全失败、accurate 成功：fast 状态保留为失败，退出码 2，报告标记无效运行。"""
        def factory(level):
            if level == 'fast':
                return lambda data: OcrResult(False, error='CVPixelBuffer -6662')
            return lambda data: OcrResult(True, ['def process_report(data):'])

        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            make_sample(tmp / 'shots')
            out = tmp / 'out'
            code, err = run_main(['--screenshot-dir', str(tmp / 'shots'), '--samples', '1', '--ocr',
                                  'fast,accurate', '--panels', '0', '--out', str(out)], factory)
            self.assertEqual(code, 2)
            self.assertIn('fast', err)
            rows = read_rows(out)
            self.assertTrue(all(r['fast_status'] == 'failed' for r in rows))
            self.assertTrue(all(r['fast_ref_status'] == 'failed' for r in rows))
            self.assertTrue(all('6662' in r['fast_error'] for r in rows))
            self.assertTrue(all(r['accurate_status'] == 'ok' for r in rows))
            self.assertTrue(all(r['fast_line_recall'] == '' for r in rows))
            report = (out / 'report.md').read_text(encoding='utf-8')
            self.assertIn('无效运行', report)
            self.assertIn('成功 0、无文字 0、失败 1', report)

    def test_variant_decode_failure_counts_as_zero_and_fails_verdict(self):
        """参照可读但 WebP 变体请求失败：该变体召回按 0 计，状态计失败，判定未通过，整体退出 0。"""
        def factory(level):
            def run(data):
                if data[:4] == b'RIFF':
                    return OcrResult(False, error='decode failed')
                return OcrResult(True, ['def process_report(data):'])
            return run

        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            make_sample(tmp / 'shots')
            out = tmp / 'out'
            code, _ = run_main(['--screenshot-dir', str(tmp / 'shots'), '--samples', '1', '--ocr', 'fast',
                                '--panels', '1', '--out', str(out)], factory)
            self.assertEqual(code, 0)
            rows = {r['variant']: r for r in read_rows(out)}
            self.assertEqual(rows['webp85']['fast_status'], 'failed')
            self.assertEqual(float(rows['webp85']['fast_line_recall']), 0.0)
            self.assertEqual(rows['jpeg70_current']['fast_status'], 'ok')
            report = (out / 'report.md').read_text(encoding='utf-8')
            webp_line = next(line for line in report.splitlines() if line.startswith('| webp85 |') and '通过' in line)
            self.assertIn('未通过', webp_line)
            self.assertIn('失败 1', webp_line)
            self.assertTrue(list((out / 'panels').glob('*.png')))

    def test_empty_text_is_distinguished_from_failure(self):
        """请求成功但无文字记为 empty，不计入召回，不触发无效运行。"""
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            make_sample(tmp / 'shots')
            out = tmp / 'out'
            code, _ = run_main(['--screenshot-dir', str(tmp / 'shots'), '--samples', '1', '--ocr', 'fast',
                                '--panels', '0', '--out', str(out)], lambda level: (lambda data: OcrResult(True)))
            self.assertEqual(code, 0)
            rows = read_rows(out)
            self.assertTrue(all(r['fast_ref_status'] == 'empty' and r['fast_line_recall'] == '' for r in rows))


class EffectiveConfigTest(unittest.TestCase):
    """B3：基线质量与拼图尺寸取自实际生效配置，并写入名称与报告。"""

    def test_custom_quality_and_composite_size(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            make_sample(tmp / 'shots')
            config = yaml.safe_load((ROOT / 'observer.yaml').read_text(encoding='utf-8'))
            config['scening']['jpegQuality'] = 35
            config['analysis'].update(frameMaxWidth=96, frameMaxHeight=54, jpegQuality=40)
            config['screenshotDir'] = str(tmp / 'shots')
            config_path = tmp / 'observer.yaml'
            config_path.write_text(yaml.safe_dump(config, allow_unicode=True), encoding='utf-8')
            out = tmp / 'out'
            code, err = run_main(['--config', str(config_path), '--samples', '1', '--ocr', 'none',
                                  '--panels', '0', '--out', str(out)])
            self.assertEqual(code, 0, err)
            rows = {r['variant']: r for r in read_rows(out)}
            self.assertIn('jpeg35_current', rows)
            self.assertNotIn('jpeg70_current', rows)
            composite = rows['composite_96x54_q40_current']
            self.assertLessEqual(int(composite['out_width']), 96)
            self.assertLessEqual(int(composite['out_height']), 54)
            report = (out / 'report.md').read_text(encoding='utf-8')
            self.assertIn('正式图 JPEG q35', report)
            self.assertIn('≤96×54、JPEG q40', report)
            self.assertIn(str(config_path), report)


class SampleValidationTest(unittest.TestCase):
    """B4：样本数必须为正，零样本不能生成成功报告。"""

    def test_zero_samples_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            make_sample(tmp / 'shots')
            out = tmp / 'out'
            code, err = run_main(['--screenshot-dir', str(tmp / 'shots'), '--samples', '0', '--ocr', 'none',
                                  '--out', str(out)])
            self.assertEqual(code, 2)
            self.assertIn('正整数', err)
            self.assertFalse((out / 'results.csv').exists())

    def test_empty_directory_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            (tmp / 'shots').mkdir()
            out = tmp / 'out'
            code, _ = run_main(['--screenshot-dir', str(tmp / 'shots'), '--ocr', 'none', '--out', str(out)])
            self.assertEqual(code, 2)
            self.assertFalse((out / 'results.csv').exists())

    def test_unknown_ocr_level_rejected(self):
        code, _ = run_main(['--ocr', 'fastest'])
        self.assertEqual(code, 2)


if __name__ == '__main__':
    unittest.main()
