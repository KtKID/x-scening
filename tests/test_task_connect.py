"""新内置运行时提交工具结果，Python继续拥有来源校验与正式写入。"""
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import yaml

from scening.observer_config import load_config
from scening.task_proposal import ProposalError
from scening.task_store import read_tasks
from scening.task_timeline import organize_day


DAY = '2026-11-09'


class TaskConnectTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix='task-connect-', dir='tmp')
        self.addCleanup(temp.cleanup)
        home = Path(temp.name).resolve()
        launcher = home/'kmh.mjs'
        launcher.with_name('manifest.json').write_text(json.dumps({
            'profile': '@kmh/profile-x-scening', 'taskConnect': True,
        }))
        patcher = patch.dict(os.environ, SCENING_KMH_LAUNCHER=str(launcher))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.config = load_config(home=home, screenshotDir=home/'snapshots')
        (home/'records').mkdir()
        self.source = home/'records'/f'{DAY}.json'
        self.source.write_text(json.dumps([{
            'start': f'{DAY}T09:00:00+08:00',
            'end': f'{DAY}T09:01:00+08:00',
            'app': 'Editor',
            'analysis': '完善拾绪的导出测试',
            'screenshot': 'fixture.jpg',
            'mini': 'fixture.jpg',
        }], ensure_ascii=False))

    def organize(self, *, submit):
        outer = self

        class Model:
            def run(self, task, *, patch_path, require_text=True):
                config = yaml.safe_load(patch_path.read_text())[0]['config']
                outer.assertEqual(config['mode'], 'task-connect')
                outer.assertFalse(require_text)
                outer.assertIn('task-connect', task)
                data = json.loads(Path(config['inputFile']).read_text())
                outer.assertNotIn('responseSchema', data)
                parameters = config['parameters']
                outer.assertNotIn('schemaVersion', parameters['properties'])
                assignments = parameters['properties']['assignments']
                outer.assertEqual((assignments['minItems'], assignments['maxItems']), (1, 1))
                activity_ids = parameters['$defs']['ProposedMultiAssignment']['properties']['activityId']['enum']
                outer.assertEqual(activity_ids, [data['activities'][0]['id']])
                args = {
                    'newTasks': [{
                        'key': 'new-1', 'title': '补拾绪的导出测试',
                        'object': '拾绪导出', 'goal': '完善导出测试',
                    }],
                    'assignments': [{
                        'activityId': data['activities'][0]['id'],
                        'taskLinks': [{'taskKey': 'new-1', 'action': '完善导出测试',
                                       'evidenceIds': ['e1']}],
                    }],
                }
                if submit:
                    Path(config['resultFile']).write_text(json.dumps(args, ensure_ascii=False))
                    return '随意的模型正文'
                return json.dumps({'schemaVersion': 2, **args})

        return organize_day(self.config, DAY, interpreter=Model())

    def test_only_tool_result_supplies_task_links(self):
        before = self.source.read_bytes()
        saved = self.organize(submit=True)
        self.assertEqual(saved, read_tasks(self.config.home, DAY))
        self.assertEqual(saved.assignments[0].taskLinks[0].taskId, saved.tasks[0].taskId)
        self.assertEqual(saved.assignments[0].taskLinks[0].evidence[0].excerpt,
                         '完善拾绪的导出测试')
        self.assertEqual(self.source.read_bytes(), before)

    def test_missing_tool_result_does_not_accept_valid_stdout(self):
        self.organize(submit=True)
        target = self.config.home/'task-timeline'/f'{DAY}.json'
        before = target.read_bytes()
        self.source.write_text(self.source.read_text().replace('完善拾绪', '再次完善拾绪'))
        with self.assertRaisesRegex(ProposalError, '缺少 task-connect'):
            self.organize(submit=False)
        self.assertEqual(target.read_bytes(), before)
