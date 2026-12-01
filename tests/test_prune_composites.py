"""拼图不长期保留：配置兼容与历史拼图清理/重建脚本测试。

场景：旧用户配置缺少analysis.keepComposite时按模板补齐；清理脚本默认只统计，
--apply只删除“记录有frames且原图齐全”的拼图和足够旧的孤儿拼图，同日分析进行中时跳过；
rebuild按原图重建到独立目录。合成数据写入临时目录并在结束后清理。
"""
from datetime import datetime, timedelta, timezone
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest

from PIL import Image
import yaml

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'src'))
from scening.observer_config import AnalysisConfig, load_config  # noqa: E402
from scening.screenshot_queue import analysis_lock  # noqa: E402

SPEC = importlib.util.spec_from_file_location('prune_composites', ROOT / 'scripts' / 'prune_composites.py')
prune_script = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = prune_script
SPEC.loader.exec_module(prune_script)

DAY = '2026-11-30'
AT = datetime(2026, 11, 30, 10, tzinfo=timezone(timedelta(hours=8)))


class KeepCompositeConfigTest(unittest.TestCase):
    """旧配置兼容：缺项补模板默认值，显式值保留，类型严格。"""

    def template_analysis(self):
        return yaml.safe_load((ROOT / 'observer.yaml').read_text(encoding='utf-8'))['analysis']

    def test_missing_key_uses_template_default(self):
        values = self.template_analysis()
        default = values.pop('keepComposite')
        self.assertIs(AnalysisConfig.model_validate(values).keepComposite, default)

    def test_explicit_value_is_kept_and_strict(self):
        values = self.template_analysis()
        values['keepComposite'] = True
        self.assertTrue(AnalysisConfig.model_validate(values).keepComposite)
        values['keepComposite'] = 'yes'
        with self.assertRaises(ValueError):
            AnalysisConfig.model_validate(values)

    def test_existing_user_config_without_key_still_loads(self):
        with tempfile.TemporaryDirectory() as tmp:
            values = load_config().model_dump(mode='json')
            values['analysis'].pop('keepComposite')
            values.update(home='./home', screenshotDir='./pictures')
            path = Path(tmp) / 'observer.yaml'
            path.write_text(yaml.safe_dump(values, allow_unicode=True), encoding='utf-8')
            self.assertFalse(load_config(path).analysis.keepComposite)


class BackfillReleaseTest(unittest.TestCase):
    """补分析路径：按配置删除或保留拼图；补分析CLI日志目录不可写时不中断。"""

    def test_release_respects_setting_and_tolerates_missing_log_dir(self):
        from types import SimpleNamespace
        from unittest.mock import patch
        from scening import runtime_logging, screenshot_backfill
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / f'{DAY}_x_batch.jpg'
            path.write_bytes(b'jpeg')
            collage = SimpleNamespace(original=path, mini=path)
            with patch.object(runtime_logging, 'LOG_PATH', Path(tmp) / 'missing' / 'x-scening.log'):
                screenshot_backfill._release(collage, SimpleNamespace(keepComposite=True))
                self.assertTrue(path.exists())
                screenshot_backfill._release(collage, SimpleNamespace(keepComposite=False))
                self.assertFalse(path.exists())
                screenshot_backfill._release(collage, SimpleNamespace(keepComposite=False))


class PruneCompositesTest(unittest.TestCase):
    """清理脚本：分类、只统计、执行删除、同日锁跳过与重建。"""

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        root = Path(self.temporary.name)
        self.home = root / 'home'
        self.pictures = root / 'pictures' / DAY
        self.pictures.mkdir(parents=True)
        values = load_config().model_dump(mode='json')
        values.update(home=str(self.home), screenshotDir=str(root / 'pictures'))
        self.config_path = root / 'observer.yaml'
        self.config_path.write_text(yaml.safe_dump(values, allow_unicode=True), encoding='utf-8')
        self.config = load_config(self.config_path)
        self.analysis = self.home / 'analysis' / DAY
        self.analysis.mkdir(parents=True)
        records = [
            self.record('complete', frames=3),
            self.record('legacy', frames=0),
            self.record('missing-original', frames=3, drop_original=True),
        ]
        self.orphan_old = self.composite('orphan-old')
        old = time.time() - 3 * 3600
        os.utime(self.orphan_old, (old, old))
        self.orphan_new = self.composite('orphan-new')
        (self.home / 'records').mkdir(parents=True)
        self.records_path = self.home / 'records' / f'{DAY}.json'
        self.records_path.write_text(json.dumps(records, ensure_ascii=False), encoding='utf-8')
        self.records_bytes = self.records_path.read_bytes()

    def composite(self, name):
        path = self.analysis / f'{DAY}_{name}_batch.jpg'
        Image.new('RGB', (64, 40), 'gray').save(path, 'JPEG')
        return path

    def record(self, name, frames, drop_original=False):
        """写一条活动记录及其拼图；frames>0 时同时写原图并在 frames 中引用。"""
        composite = self.composite(name)
        setattr(self, f'composite_{name.replace("-", "_")}', composite)
        row = {'start': AT.isoformat(), 'end': AT.isoformat(), 'app': 'Editor', 'analysis': name,
               'source': 'screen', 'screenshot': str(composite.relative_to(self.home)),
               'mini': str(composite.relative_to(self.home))}
        if frames:
            items = []
            for index in range(frames):
                original = self.pictures / f'{name}-{index}.jpg'
                Image.new('RGB', (320, 180), ['red', 'green', 'blue'][index]).save(original, 'JPEG')
                items.append({'capturedAt': (AT + timedelta(seconds=index)).isoformat(),
                              'screenshot': str(original), 'app': 'Editor', 'bundleId': 'editor', 'screen': 1})
            if drop_original:
                Path(items[1]['screenshot']).unlink()
            row['frames'] = items
        return row

    def run_cli(self, *argv):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = prune_script.main(['--config', str(self.config_path), *argv])
        return code, out.getvalue()

    def test_scan_classifies_without_deleting(self):
        code, output = self.run_cli('prune')
        self.assertEqual(code, 0)
        self.assertIn('可删（记录有 frames 且原图齐全）：1 张', output)
        self.assertIn('孤儿（无记录引用，早于 60 分钟）：1 张', output)
        self.assertIn('保留（旧记录无 frames 或原图缺失）：2 张', output)
        self.assertIn('未删除任何文件', output)
        self.assertEqual(len(list(self.analysis.glob('*.jpg'))), 5)

    def test_apply_deletes_only_safe_composites(self):
        code, output = self.run_cli('prune', '--apply')
        self.assertEqual(code, 0)
        self.assertIn('已删除 2 张', output)
        self.assertFalse(self.composite_complete.exists())
        self.assertFalse(self.orphan_old.exists())
        self.assertTrue(self.composite_legacy.exists())
        self.assertTrue(self.composite_missing_original.exists())
        self.assertTrue(self.orphan_new.exists())
        self.assertEqual(self.records_path.read_bytes(), self.records_bytes)
        self.assertEqual(len(list(self.pictures.glob('*.jpg'))), 5)

    def test_apply_skips_day_under_analysis_lock(self):
        with analysis_lock(self.config, DAY) as acquired:
            self.assertTrue(acquired)
            code, output = self.run_cli('prune', '--apply')
        self.assertEqual(code, 0)
        self.assertIn('已删除 0 张', output)
        self.assertIn(DAY, output.splitlines()[-1])
        self.assertTrue(self.composite_complete.exists())
        self.assertTrue(self.orphan_old.exists())

    def test_list_writes_details(self):
        listing = Path(self.temporary.name) / 'list.json'
        self.run_cli('prune', '--list', str(listing))
        data = json.loads(listing.read_text(encoding='utf-8'))
        self.assertEqual(data['deletable'][DAY], [str(self.composite_complete)])
        self.assertEqual(data['orphans'][DAY], [str(self.orphan_old)])

    def test_rebuild_writes_outside_home(self):
        out = Path(self.temporary.name) / 'rebuilt'
        before = sorted(self.analysis.glob('*.jpg'))
        code, output = self.run_cli('rebuild', '--day', DAY, '--out', str(out))
        self.assertEqual(code, 0)
        self.assertIn('已重建 1 张拼图，跳过 2 条', output)
        index = json.loads((out / 'index.json').read_text(encoding='utf-8'))
        self.assertEqual(len(index), 1)
        rebuilt = Path(index[0]['rebuilt'])
        self.assertTrue(rebuilt.is_file())
        self.assertTrue(str(rebuilt).startswith(str(out)))
        with Image.open(rebuilt) as image:
            self.assertEqual(image.width, 320)
        self.assertEqual(sorted(self.analysis.glob('*.jpg')), before)


if __name__ == '__main__':
    unittest.main()
