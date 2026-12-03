import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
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
import { localDay, moveDay } from '../src/shared/protocol';

const desktop = fileURLToPath(new URL('..', import.meta.url));
const root = path.resolve(desktop, '..');
const tempRoot = path.join(root, 'tmp');
await mkdir(tempRoot, { recursive: true });
const fixture = await mkdtemp(path.join(tempRoot, 'daily-failure-'));
const home = path.join(fixture, 'home');
const status = path.join(home, 'daily-review-status');
const day = moveDay(localDay(), -1);
const stateFile = path.join(status, `${day}.json`);
const configPath = path.join(fixture, 'observer.yaml');
const launcher = path.join(fixture, 'model.mjs');
const modelCalled = path.join(fixture, 'model-called');
const message = '【测试数据】昨日总结超时';
const failureTime = new Date().toISOString();
await mkdir(status, { recursive: true });
await mkdir(path.join(fixture, 'logs'));
await symlink(path.join(root, '.venv'), path.join(fixture, '.venv'));
await symlink(path.join(root, 'src'), path.join(fixture, 'src'));
const config = parseDocument(
  await readFile(path.join(root, 'observer.yaml'), 'utf8'),
);
config.set('home', home);
config.set('screenshotDir', path.join(fixture, 'snapshots'));
config.set('kmhProfile', 'daily-failure-test');
config.set('kmhLauncher', launcher);
config.setIn(['dailyReview', 'scheduledTime'], '00:00');
config.setIn(['dailyReview', 'checkIntervalSeconds'], 0.5);
await writeFile(configPath, config.toString());
await writeFile(
  launcher,
  `import {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(modelCalled)}, 'called');process.exit(2);`,
);
const initial = JSON.stringify({
  schemaVersion: 1,
  day,
  phase: 'failed',
  attemptId: 'terminal-failure',
  autoAttempts: 3,
  autoExhausted: true,
  finishedAt: failureTime,
  lastError: {
    source: 'model',
    occurredAt: failureTime,
    message,
    details: message,
  },
});
await writeFile(stateFile, initial);

const packaged = process.env.DAILY_REVIEW_PACKAGE_PATH;
const app = await electron.launch({
  executablePath:
    packaged ??
    path.join(
      desktop,
      'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron',
    ),
  args: packaged ? [] : [desktop],
  env: {
    ...process.env,
    OBSERVER_PROJECT_ROOT: fixture,
    OBSERVER_CONFIG: configPath,
  },
});
try {
  const page = await app.firstWindow();
  page.setDefaultTimeout(10000);
  const show = () =>
    app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      window?.show();
      window?.focus();
    });
  const dialog = page.getByRole('dialog', { name: '当日档案', exact: true });
  await show();
  await dialog.getByText(message, { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });

  // 关闭失败弹窗后模拟用户反复切出、切回，真实调度只读原有失败状态。
  for (let i = 0; i < 2; i++) {
    const hidden = await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      window?.hide();
      return window?.isVisible() === false;
    });
    assert.equal(hidden, true);
    await show();
    await page.waitForTimeout(900);
    const focused = await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      return window?.isVisible() === true && window.isFocused();
    });
    assert.equal(focused, true);
    assert.equal(await dialog.count(), 0);
  }
  await page
    .getByRole('navigation')
    .getByRole('button', { name: /^(回顾|总结)$/, exact: true })
    .click();
  await page.getByRole('tab', { name: '每日总结', exact: true }).click();
  await page.getByLabel('选择日期').fill(day);
  await page.getByText(message, { exact: true }).waitFor();
  assert.equal(await dialog.count(), 0);
  assert.equal(await readFile(stateFile, 'utf8'), initial);
  assert.equal(existsSync(modelCalled), false);
  await page.screenshot({
    path: path.join(tempRoot, 'daily-review-failure-acceptance.png'),
  });
  console.log(
    '昨日失败自动提示一次。关闭后两次隐藏再聚焦保持无弹窗、零模型调用，回顾页仍显示错误。',
  );
} finally {
  await app.close();
  await rm(fixture, { recursive: true, force: true });
}
