import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { parseDocument } from 'yaml';
import { localDay } from '../src/shared/protocol';

const desktop = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const root = path.dirname(desktop);
const temp = await mkdtemp(path.join(root, 'tmp/task-line-'));
const home = path.join(temp, 'home');
const configPath = path.join(temp, 'observer.yaml');
const day = localDay();
const evidence = process.env.TASK_LINE_SCREENSHOTS;
const coverage = process.env.TASK_LINE_COVERAGE;
const appEntry = process.env.TASK_LINE_APP_ENTRY ?? desktop;

try {
  for (const folder of ['records', 'task-timeline', 'activity-evidence']) {
    await mkdir(path.join(home, folder), { recursive: true });
  }
  await symlink(path.join(root, '.venv'), path.join(temp, '.venv'));
  await symlink(path.join(root, 'src'), path.join(temp, 'src'));
  const config = parseDocument(
    await readFile(path.join(root, 'observer.yaml'), 'utf8'),
  );
  config.set('home', home);
  config.set('screenshotDir', path.join(temp, 'snapshots'));
  await writeFile(configPath, config.toString());
  const recordPath = path.join(home, 'records', `${day}.json`);
  const taskPath = path.join(home, 'task-timeline', `${day}.json`);
  const rows = [
    ['09:10:00', 'Chrome', '查阅登录超时的接口文档'],
    ['10:20:00', 'Notes', '记录发布窗口'],
    ['10:20:11', 'Notes', '核对发布清单'],
    ['11:30:00', 'VS Code', '调整登录超时处理'],
    ['14:40:00', '终端', '回归通过，另记录发布前的检查结果'],
    ['16:00:00', 'Finder', '浏览文件'],
  ].map(([time, app, analysis]) => ({
    start: `${day}T${time}+08:00`,
    end: `${day}T${time === '10:20:11' ? '10:20:35' : time}+08:00`,
    app,
    analysis: `【测试数据】${analysis}`,
    ...(time === '10:20:00'
      ? {
          tokenCount: 600,
          tokenBreakdown: { inputTokens: 550, outputTokens: 50 },
        }
      : {}),
    ...(time === '10:20:11'
      ? {
          tokenCount: 400,
          tokenBreakdown: { inputTokens: 300, outputTokens: 100 },
        }
      : {}),
    screenshot: 'fixture.jpg',
    mini: 'fixture.jpg',
  }));
  await writeFile(recordPath, JSON.stringify(rows));
  execFileSync(
    path.join(root, '.venv/bin/python'),
    [
      '-B',
      '-c',
      `
import json, sys
from pathlib import Path
from scening.task_store import read_activities
home, day = Path(sys.argv[1]), sys.argv[2]
rows, _ = read_activities(home, day)
branches = [
    [('login', '查阅登录超时的接口文档')],
    [('release', '记录发布窗口')],
    [('release', '核对发布清单')],
    [('login', '调整登录超时处理')],
    [('login', '验证登录超时回归通过'), ('release', '记录发布前检查结果')],
    [],
]
tasks = [dict(taskId=key, day=day, title=title, object=title, goal=title)
         for key, title in [('login', '修复登录超时'), ('release', '准备发布')]]
assignments = []
for index, (row, links) in enumerate(zip(rows, branches)):
    proof = dict(activityId=row['id'], sourceSignature=row['signature'], excerpt=row['analysis'])
    assignments.append(dict(activityId=row['id'], sourceSignature=row['signature'],
        associationBatchId='release-batch' if index in (1, 2) else None,
        taskLinks=[dict(taskId=key, action=action, evidence=[proof]) for key, action in links]))
doc = dict(schemaVersion=2, day=day, generatedAt=rows[-1]['end'],
           coveredUntil=rows[-1]['end'], semanticRevision='', tasks=tasks,
           assignments=assignments, progress=[], associationBatches={
               'release-batch':dict(batchId='release-batch',tokenCount=11845,activityCount=2)})
(home/'task-timeline'/f'{day}.json').write_text(json.dumps(doc, ensure_ascii=False))
# 两条发布活动共用一个连续片段；第二条在中断后还出现在另一个片段。
points = [(rows[1], '10:20:00'), (rows[2], '10:20:11'),
          (rows[2], '10:20:30'), (rows[2], '10:20:35')]
samples = [dict(sampleId=str(i), activityId=row['id'], sourceSignature=row['signature'],
    capturedAt=f'{day}T{time}+08:00', runId='fixture', continuityId='fixture',
    sampleSequence=i, app='Notes', bundleId=None, screen=None)
    for i, (row, time) in enumerate(points)]
breaks = [dict(kind='point', at=f'{day}T10:20:20+08:00', runId='fixture', reason='fixture')]
(home/'activity-evidence'/f'{day}.json').write_text(json.dumps(dict(day=day, samples=samples, breaks=breaks)))
`,
      home,
      day,
    ],
    { env: { ...process.env, PYTHONPATH: path.join(root, 'src') } },
  );
  const taskBefore = await readFile(taskPath);
  const app = await electron.launch({
    ...(process.env.TASK_LINE_EXECUTABLE
      ? { executablePath: process.env.TASK_LINE_EXECUTABLE }
      : { args: [appEntry] }),
    env: {
      ...process.env,
      OBSERVER_PROJECT_ROOT: temp,
      OBSERVER_CONFIG: configPath,
    },
  });
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    if (coverage) {
      await page.coverage.startJSCoverage({ resetOnNavigation: false });
      await page.reload();
    }
    const timeline = page.getByRole('button', { name: '时间线', exact: true });
    const taskLine = page.getByRole('button', { name: '任务线', exact: true });
    const chrome = page.getByRole('button', { name: 'Chrome', exact: true });
    const cards = page.getByTestId('activity-card');
    await page.getByRole('heading', { name: '今天推进的事情' }).waitFor();
    const releaseCards = page
      .locator('.task-segment')
      .filter({ hasText: '准备发布' });
    const releaseButtons = releaseCards.getByRole('button', {
      name: 'token详情',
    });
    let foundMerged = false;
    for (const button of await releaseButtons.all()) {
      await button.hover();
      const usage = page.getByRole('tooltip');
      const content = await usage.innerText();
      if (!/图片分析\s+输入 850 \+ 输出 150 = 总量 1000/.test(content))
        continue;
      assert.match(content, /任务关联（2 条共用）\s+11845/);
      assert.equal(await usage.getByText('11845', { exact: true }).count(), 1);
      foundMerged = true;
      break;
    }
    assert.ok(foundMerged);
    console.log('合并卡的图片量相加，同一关联批次只显示一次');
    await cards.filter({ hasText: '浏览文件' }).waitFor();
    await chrome.click();
    assert.equal(await cards.count(), 1);
    console.log('原时间线与 Chrome 筛选就绪');
    const navigation = page.getByRole('navigation').getByRole('button');
    assert.deepEqual((await navigation.allTextContents()).slice(0, 2), [
      '时间线',
      '任务线',
    ]);
    await taskLine.click();
    const section = page.getByRole('region', { name: '任务线', exact: true });
    const login = section
      .locator('details')
      .filter({ hasText: '修复登录超时' });
    const release = section.locator('details').filter({ hasText: '准备发布' });
    const loginSummary = login.locator('summary');
    await loginSummary.waitFor();
    assert.equal(await login.count(), 1);
    assert.equal(await login.getAttribute('open'), null);
    await loginSummary.focus();
    await loginSummary.press('Enter');
    const loginRows = login.getByRole('listitem');
    assert.deepEqual(await loginRows.locator('time').allTextContents(), [
      '09:10:00',
      '11:30:00',
      '14:40:00',
    ]);
    for (const [index, expected] of [
      /Chrome.*查阅登录超时的接口文档/s,
      /VS Code.*调整登录超时处理/s,
      /终端.*验证登录超时回归通过/s,
    ].entries()) {
      assert.match(await loginRows.nth(index).innerText(), expected);
    }
    await loginSummary.press('Enter');
    assert.equal(await login.getAttribute('open'), null);
    await loginSummary.click();
    console.log('TL01 通过 · 单任务跨应用、按时间排列并支持键盘展开收起');

    await release.locator('summary').click();
    const releaseRows = release.getByRole('listitem');
    assert.equal(await releaseRows.count(), 3);
    assert.match(
      await releaseRows.nth(0).innerText(),
      /10:20:00.*记录发布窗口/s,
    );
    assert.match(
      await releaseRows.nth(1).innerText(),
      /10:20:11.*核对发布清单/s,
    );
    assert.match(
      await releaseRows.last().innerText(),
      /14:40.*终端.*记录发布前检查结果/s,
    );
    assert.doesNotMatch(await releaseRows.last().innerText(), /登录超时/);
    assert.equal(await section.getByText('浏览文件').count(), 0);
    console.log('TL02 通过 · 多任务动作各自展示，合并与重叠片段逐活动去重');

    if (evidence) {
      await mkdir(evidence, { recursive: true });
      await page.screenshot({ path: path.join(evidence, 'task-line.png') });
    }
    await timeline.click();
    assert.equal(await cards.count(), 1);
    await page.getByRole('button', { name: '全部应用', exact: true }).click();
    await cards.filter({ hasText: '浏览文件' }).waitFor();
    console.log('TL04 通过 · 原时间线继续支持应用筛选并显示待关联活动');

    await taskLine.click();
    assert.deepEqual(await readFile(taskPath), taskBefore);
    const updatedTasks = taskBefore
      .toString('utf8')
      .replace(
        '"action": "调整登录超时处理"',
        '"action": "完成登录超时重试调整"',
      );
    await writeFile(taskPath, updatedTasks);
    await page.getByRole('button', { name: '刷新记录', exact: true }).click();
    await login.getByText('完成登录超时重试调整', { exact: true }).waitFor();
    assert.equal(await login.getAttribute('open'), '');
    await page.getByRole('button', { name: '前一天', exact: true }).click();
    await section.getByText('所选日期暂无已关联任务').waitFor();
    assert.equal(await login.count(), 0);
    await page.getByRole('button', { name: '后一天', exact: true }).click();
    await loginSummary.waitFor();
    assert.equal(await login.getAttribute('open'), null);
    await page.setViewportSize({ width: 850, height: 720 });
    await loginSummary.click();
    assert.equal(await loginRows.count(), 3);
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    assert.equal(await readFile(taskPath, 'utf8'), updatedTasks);
    assert.equal(await readFile(recordPath, 'utf8'), JSON.stringify(rows));
    assert.deepEqual(errors, []);
    console.log('TL03 通过 · 刷新、切日、窄窗、原文件只读与页面异常检查');
    // 只固定后台整理状态；日期、任务投影、页面切换和应用布局都走客户端原入口。
    const reply = await page.evaluate((day) => {
      if (!window.observer) throw new Error('缺少桌面数据入口');
      return window.observer.readTaskTimeline({
        day,
        source: 'local',
        refreshReason: 'manual',
        expectedSourceRevision: '',
      });
    }, day);
    await app.evaluate(({ ipcMain }, reply) => {
      ipcMain.removeHandler('observer:task-timeline');
      ipcMain.handle('observer:task-timeline', () => ({
        ...reply,
        organizing: 'running',
      }));
    }, reply);
    await page.getByRole('button', { name: '刷新记录', exact: true }).click();
    const notice = page.getByText('正在关联当天任务，已有记录可继续查看。', {
      exact: true,
    });
    await notice.waitFor();
    const textLeft = (element: Element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return range.getBoundingClientRect().left;
    };
    for (const width of [1800, 1200, 850]) {
      await page.setViewportSize({ width, height: 800 });
      for (const [tab, title] of [
        [timeline, '今天推进的事情'],
        [taskLine, '按任务查看当天进展'],
      ] as const) {
        await tab.click();
        const heading = page.getByRole('heading', { name: title });
        const offset =
          (await notice.evaluate(textLeft)) -
          (await heading.evaluate(textLeft));
        assert.ok(
          Math.abs(offset) <= 1,
          `${width}px ${title}：提示与标题左缘相差 ${offset}px`,
        );
        if (evidence && tab === timeline && width === 1800) {
          const box = await notice.boundingBox();
          assert.ok(box);
          await page.screenshot({
            path: path.join(evidence, 'association-notice.png'),
            clip: { x: box.x - 18, y: box.y - 4, width: 570, height: 182 },
          });
        }
      }
    }
    console.log(
      'TL05 通过 · 宽、中、窄窗口的关联提示与时间线、任务线标题左缘一致',
    );
    // 首次关联尚无任务时，提示跟随普通活动列表的内边距。
    await app.evaluate(({ ipcMain }, reply) => {
      ipcMain.removeHandler('observer:task-timeline');
      ipcMain.handle('observer:task-timeline', () => ({
        ...reply,
        organizing: 'running',
        view: null,
      }));
    }, reply);
    await timeline.click();
    await page.getByRole('button', { name: '刷新记录', exact: true }).click();
    const firstHour = page.locator('.timeline-hour .hour-label').first();
    await firstHour.waitFor();
    assert.ok(
      Math.abs(
        (await notice.evaluate(textLeft)) -
          (await firstHour.evaluate(textLeft)),
      ) <= 1,
    );
    if (coverage) {
      await writeFile(
        coverage,
        JSON.stringify(await page.coverage.stopJSCoverage()),
      );
    }
  } finally {
    await app.close();
  }
} finally {
  await rm(temp, { recursive: true, force: true });
}
