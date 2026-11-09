"""任务语义回归。显式提供模型补丁后，使用真实整理入口和独占测试数据。"""
import json
import os
from pathlib import Path
import shutil
import tempfile
import unittest

from scening.observer_config import load_config
from scening.task_models import DayTasks, Task
from scening.task_store import read_tasks, save_tasks
from scening.task_timeline import organize_day


DAY = '2026-11-09'
MODEL_PATCH = os.environ.get('SCENING_TASK_MODEL_PATCH')


@unittest.skipUnless(MODEL_PATCH, '设置 SCENING_TASK_MODEL_PATCH 以运行真实模型回归')
class TaskModelRegressionTests(unittest.TestCase):
    def organize(self, start, end, analysis):
        """按事故的关键线索构造一条活动及当天目录，运行真实模型并回读保存结果。"""
        temp = tempfile.TemporaryDirectory(prefix='task-model-regression-', dir='tmp')
        self.addCleanup(temp.cleanup)
        home = Path(temp.name).resolve()
        config = load_config(home=home, screenshotDir=home/'snapshots')
        (home/'kmh').mkdir()
        shutil.copyfile(Path(MODEL_PATCH).expanduser(), home/'kmh'/'observer-model.patch.yml')
        (home/'records').mkdir()
        source = home/'records'/f'{DAY}.json'
        record = dict(start=f'{DAY}T{start}+08:00', end=f'{DAY}T{end}+08:00',
                      app='ChatGPT', source='screen', analysis=analysis,
                      screenshot='fixture.jpg', mini='fixture.jpg')
        source.write_text(json.dumps([record], ensure_ascii=False), encoding='utf-8')
        original = source.read_bytes()

        catalog = [
            Task(taskId='kmh-build', day=DAY, title='改造KMH的依赖构建',
                 object='KMH 依赖', goal='将 kmh-scening 依赖改用 Git 子模块构建'),
            Task(taskId='kmh-size', day=DAY, title='排查KMH的包体体积',
                 object='KMH 安装包', goal='查明客户端安装包体积偏大的原因'),
            Task(taskId='dsh-install', day=DAY, title='修复DSH的插件安装',
                 object='DSH 插件安装', goal='修复 DSH 脚本安装报错'),
            Task(taskId='g16-compat', day=DAY, title='适配G16设置的兼容',
                 object='dsh-guyang-design 的 G16 设置', goal='使插件兼容 G16 设置'),
        ]
        save_tasks(home/'task-timeline'/f'{DAY}.json', DayTasks(
            day=DAY, generatedAt=record['start'], coveredUntil=None, semanticRevision='',
            tasks=catalog, assignments=[], progress=[],
        ))

        organize_day(config, DAY)
        saved = read_tasks(home, DAY)
        self.assertEqual(source.read_bytes(), original)
        self.assertEqual(len(saved.assignments), 1)
        return saved

    def test_explicit_dsh_install_and_g16_evidence_support_two_links(self):
        doc = self.organize(
            '10:57:17', '10:58:59',
            '可见事实：在“修复 DSH 脚本安装报错”会话里检查 DSH 插件安装验证报告。\n'
            '观察到的变化：用户继续追问「要在 dsh-guyang-design 里对 G16 设置做兼容吗？」',
        )
        links = {link.taskId: link for link in doc.assignments[0].taskLinks}
        self.assertEqual(links.keys(), {'dsh-install', 'g16-compat'})
        self.assertTrue(any('G16' in e.excerpt for e in links['g16-compat'].evidence))

    def test_generic_document_edit_does_not_reuse_catalog(self):
        doc = self.organize(
            '14:54:36', '14:55:37',
            '可见事实：正在编辑和审查技术文档。\n'
            '观察到的变化：多个编辑窗口显示流程图、代码片段和文档说明。',
        )
        self.assertEqual(doc.assignments[0].taskLinks, [])
        self.assertTrue(doc.assignments[0].unassignedEvidence)
        self.assertEqual(len(doc.tasks), 4)

    def test_x_scening_plugin_testing_gets_its_own_task(self):
        doc = self.organize(
            '14:55:51', '14:56:58',
            '可见事实：正在迭代 x-scening 插件的测试用例与文档。\n'
            '推测：整理和优化测试流程文档以提升代码质量。\n'
            '观察到的变化：多个编辑器窗口显示测试用例结构图、错误日志和调试信息。',
        )
        links = doc.assignments[0].taskLinks
        self.assertEqual(len(links), 1, [(link.taskId, link.action) for link in links])
        new_tasks = {task.taskId: task for task in doc.tasks
                     if task.taskId not in {'kmh-build', 'kmh-size', 'dsh-install', 'g16-compat'}}
        self.assertIn(links[0].taskId, new_tasks)
        self.assertTrue(any('x-scening' in e.excerpt for e in links[0].evidence))
