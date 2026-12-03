import { _electron as electron } from 'playwright';
import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { parseDocument } from 'yaml';
import { ModelCatalogSchema } from '../src/shared/models';

const root = path.resolve(import.meta.dirname, '../..');
const desktop = path.join(root, 'desktop');
const evidence =
  process.env.OBSERVER_MODELS_TEST_EVIDENCE ??
  path.join(root, 'reports/model-analysis-provider/20261106-01/evidence');
const pictures = evidence;
const appPath = process.env.OBSERVER_MODELS_TEST_APP ?? desktop;
const packagedExecutable = process.env.OBSERVER_MODELS_TEST_EXECUTABLE;
await mkdir(pictures, { recursive: true });
await mkdir(evidence, { recursive: true });
const temporary = await mkdtemp(path.join(root, 'tmp/model-window-'));
const config = path.join(temporary, 'observer.yaml');
const document = parseDocument(
  await readFile(path.join(root, 'observer.yaml'), 'utf8'),
);
document.set('home', path.join(temporary, 'home'));
document.set('screenshotDir', path.join(temporary, 'pictures'));
await writeFile(config, document.toString());
await symlink(path.join(root, '.venv'), path.join(temporary, '.venv'));
await symlink(path.join(root, 'src'), path.join(temporary, 'src'));
const testCache = path.join(temporary, 'desktop/.cache');
await mkdir(testCache, { recursive: true });
await symlink(
  path.join(desktop, '.cache/kmh-runtime'),
  path.join(testCache, 'kmh-runtime'),
);
const catalog = ModelCatalogSchema.parse(
  JSON.parse(
    await readFile(
      path.join(desktop, '.cache/kmh-runtime/catalog.json'),
      'utf8',
    ),
  ),
);
const openai = catalog.catalog.find((entry) => entry.id === 'openai');
const model = openai?.models.find((entry) => entry.image);
assert.ok(model);
const testEnv = { ...process.env };
for (const provider of catalog.catalog)
  for (const name of provider.env) delete testEnv[name];
for (const name of Object.keys(testEnv))
  if (name.startsWith('SCENING_KEY_')) delete testEnv[name];
const app = await electron.launch({
  executablePath:
    packagedExecutable ??
    path.join(
      desktop,
      'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron',
    ),
  args: packagedExecutable ? [] : [appPath],
  env: {
    ...testEnv,
    OBSERVER_PROJECT_ROOT: temporary,
    OBSERVER_CONFIG: config,
    ...(process.env.OBSERVER_TEST_COVERAGE === '1'
      ? { NODE_V8_COVERAGE: path.join(evidence, 'coverage/electron') }
      : {}),
  },
  timeout: 30000,
});
const observations: string[] = [];
try {
  const page = await app.firstWindow();
  page.setDefaultTimeout(10_000);
  if (process.env.OBSERVER_TEST_COVERAGE === '1')
    await page.coverage.startJSCoverage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const section = page.getByRole('region', { name: '模型设置', exact: true });
  await section.getByLabel('提供商', { exact: true }).waitFor();
  const analysis = section.getByRole('form', { name: '分析配置' });
  const supplier = analysis.getByRole('button', { name: /^分析供应商 / });
  const choices = analysis.getByRole('group', { name: '分析供应商' });
  const analysisModel = analysis.getByRole('button', { name: /^分析模型 / });
  const models = analysis.getByRole('group', { name: '分析模型' });
  const apply = analysis.getByRole('button', { name: '应用到分析' });
  assert.equal(await supplier.isDisabled(), true);
  const expectedProviders = catalog.catalog.map((entry) => ({
    id: entry.id,
    label: entry.label ?? entry.id,
  }));
  if (catalog.defaultProviders.lmstudio) {
    expectedProviders.push({ id: 'lmstudio', label: 'LM Studio' });
  }
  if (catalog.defaultProviders.ollama) {
    expectedProviders.push({ id: 'ollama', label: 'Ollama' });
  }
  if (expectedProviders.length > catalog.catalog.length) {
    expectedProviders.sort((a, b) => a.id.localeCompare(b.id));
  }
  assert.deepEqual(
    await section
      .getByLabel('提供商', { exact: true })
      .locator('option')
      .allTextContents(),
    expectedProviders.map((entry) => entry.label),
  );
  observations.push(
    `供应商目录包括通用目录和包内本地预设：${expectedProviders.length}项。`,
  );
  await section.getByLabel('提供商', { exact: true }).selectOption('openai');
  await section
    .getByLabel('供应商模型', { exact: true })
    .selectOption(model.id);
  await section
    .getByLabel('API 密钥', { exact: true })
    .fill('fixture-ui-secret');
  assert.equal(
    await section.getByLabel('API 密钥', { exact: true }).getAttribute('type'),
    'password',
  );
  await section
    .getByRole('button', { name: '保存供应商', exact: true })
    .click();
  await section
    .getByRole('status')
    .filter({ hasText: '供应商已保存' })
    .waitFor();
  await section.getByRole('button', { name: '编辑供应商 openai' }).click();
  assert.equal(
    await section.getByLabel('API 密钥', { exact: true }).inputValue(),
    '',
  );
  await section
    .getByRole('button', { name: '保存供应商', exact: true })
    .click();
  await section
    .getByRole('status')
    .filter({ hasText: '供应商已保存' })
    .waitFor();
  observations.push('密钥遮挡，保存后清空输入；编辑留空可保留原凭据。');
  const zai = catalog.catalog.find((entry) => entry.id === 'zai-coding-cn');
  assert.ok(zai);
  const zaiModel = zai.models.find(
    (entry) => entry.image && entry.efforts.length,
  );
  assert.ok(zaiModel);
  const effort = zaiModel.efforts[0];
  assert.ok(effort);
  await section
    .getByLabel('提供商', { exact: true })
    .selectOption('zai-coding-cn');
  await section
    .getByLabel('供应商模型', { exact: true })
    .selectOption(zaiModel.id);
  await section
    .getByLabel('API 密钥', { exact: true })
    .fill('fixture-zai-secret');
  await section
    .getByRole('button', { name: '保存供应商', exact: true })
    .click();
  await section
    .getByRole('status')
    .filter({ hasText: '供应商已保存' })
    .waitFor();
  await analysis
    .getByText(`当前使用 openai / ${model.name}`, { exact: true })
    .waitFor();
  await supplier.press('Enter');
  await choices.waitFor();
  assert.deepEqual(await choices.getByRole('button').allTextContents(), [
    'openai',
    'zai-coding-cn',
  ]);
  await page.keyboard.press('Escape');
  await choices.waitFor({ state: 'hidden' });
  await supplier.click();
  await choices.waitFor();
  const triggerBox = await supplier.boundingBox();
  const menuBox = await choices.boundingBox();
  assert.ok(triggerBox && menuBox);
  assert.ok(
    Math.abs(triggerBox.x - menuBox.x) <= 1,
    JSON.stringify({ triggerBox, menuBox }),
  );
  assert.ok(
    Math.abs(triggerBox.width - menuBox.width) <= 1,
    JSON.stringify({ triggerBox, menuBox }),
  );
  const analysisBox = await analysis.boundingBox();
  assert.ok(analysisBox);
  await page.screenshot({
    path: path.join(pictures, 'analysis-provider.png'),
    clip: {
      x: analysisBox.x - 8,
      y: analysisBox.y - 8,
      width: analysisBox.width + 16,
      height:
        Math.max(
          analysisBox.height,
          menuBox.y + menuBox.height - analysisBox.y,
        ) + 20,
    },
  });
  await page.screenshot({
    path: path.join(pictures, 'analysis-provider-menu.png'),
  });
  await choices
    .getByRole('button', { name: 'zai-coding-cn', exact: true })
    .click();
  await choices.waitFor({ state: 'hidden' });
  await analysis
    .getByText(`当前使用 openai / ${model.name}`, { exact: true })
    .waitFor();
  await analysisModel.click();
  await models.waitFor();
  assert.deepEqual(
    await models.getByRole('button').allTextContents(),
    zai.models.map((item) => `${item.name}${item.image ? '' : ' · 仅文字'}`),
  );
  for (const button of await models
    .getByRole('button', { name: /仅文字/ })
    .all())
    assert.equal(await button.isDisabled(), true);
  await models
    .getByRole('button', { name: zaiModel.name, exact: true })
    .first()
    .click();
  await analysis.getByRole('button', { name: /^思考等级 / }).click();
  const efforts = analysis.getByRole('group', { name: '思考等级' });
  await efforts.getByRole('button', { name: effort, exact: true }).click();
  await apply.click();
  await section
    .getByRole('status')
    .filter({ hasText: '分析配置已更新' })
    .waitFor();
  await analysis
    .getByText(`当前使用 zai-coding-cn / ${zaiModel.name}`, { exact: true })
    .waitFor();
  assert.deepEqual(
    (await page.evaluate(() => window.observer?.readModelSettings()))?.selected,
    { provider: 'zai-coding-cn', model: zaiModel.id, reasoningEffort: effort },
  );
  observations.push(
    '应用内下拉仅列已登记供应商，选择供应商后模型随之更新，应用前保留原路由，应用后重读供应商、模型和思考等级。',
  );
  await page.screenshot({
    path: path.join(pictures, 'models-wide.png'),
    fullPage: true,
  });
  await page.setViewportSize({ width: 900, height: 900 });
  await supplier.click();
  await choices.waitFor();
  await page.screenshot({
    path: path.join(pictures, 'models-narrow.png'),
    fullPage: true,
  });
  await page.keyboard.press('Escape');
  await choices.waitFor({ state: 'hidden' });
  await section
    .getByRole('button', { name: '删除供应商 zai-coding-cn' })
    .click();
  await section
    .getByRole('status')
    .filter({ hasText: '供应商已删除' })
    .waitFor();
  assert.equal(
    await section
      .getByRole('button', { name: '编辑供应商 zai-coding-cn' })
      .count(),
    0,
  );
  await analysis.getByText('当前使用 待配置', { exact: true }).waitFor();
  await section.getByRole('tab', { name: '自定义模型 API' }).click();
  await section.getByLabel('自定义提供商名称').fill('local-gateway');
  await section.getByLabel('自定义 API 地址').fill('https://example.test/v1');
  await section.getByLabel('自定义模型名称').fill('vision-model');
  await section
    .getByRole('button', { name: '保存供应商', exact: true })
    .click();
  await section
    .getByRole('alert')
    .filter({ hasText: '请填写API密钥' })
    .waitFor();
  await section
    .getByLabel('API 密钥', { exact: true })
    .fill('fixture-custom-secret');
  await section
    .getByRole('button', { name: '保存供应商', exact: true })
    .click();
  await section
    .getByRole('status')
    .filter({ hasText: '供应商已保存' })
    .waitFor();
  await section
    .getByRole('button', { name: '编辑供应商 local-gateway' })
    .waitFor();
  observations.push('删除供应商和自定义API表单可用，操作完成后列表立即更新。');
  const credentialPath = path.join(temporary, 'home/kmh/.env');
  const credentials = await readFile(credentialPath, 'utf8');
  await writeFile(
    credentialPath,
    credentials
      .split('\n')
      .filter((line) => !line.includes('fixture-ui-secret'))
      .join('\n'),
  );
  await page.reload();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await supplier.click();
  assert.equal(
    await choices
      .getByRole('button', { name: 'openai · 待填写密钥' })
      .isDisabled(),
    true,
  );
  await page.keyboard.press('Escape');
  await choices.waitFor({ state: 'hidden' });
  await writeFile(credentialPath, credentials);
  observations.push(
    '凭据失效后已登记供应商仍可见且禁选，删除当前供应商后提示待配置。',
  );
  await page.locator('summary').filter({ hasText: '存储与高级设置' }).click();
  await page
    .getByLabel('活动与总结目录', { exact: true })
    .fill(path.join(temporary, 'next-home'));
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByRole('status').filter({ hasText: '设置已保存' }).waitFor();
  await section.getByText('添加一个供应商，选择用于观察屏幕的模型。').waitFor();
  assert.equal(
    await section.getByRole('button', { name: '编辑供应商 openai' }).count(),
    0,
  );
  assert.equal(
    (await readFile(path.join(temporary, 'home/kmh/.env'), 'utf8')).includes(
      'fixture-ui-secret',
    ),
    true,
  );
  observations.push('切换数据目录后模型列表刷新为新目录状态，旧目录凭据保留。');
  if (catalog.defaultProviders.lmstudio) {
    await section
      .getByLabel('提供商', { exact: true })
      .selectOption('lmstudio');
    const localModels = section.getByLabel('供应商模型', { exact: true });
    await localModels.selectOption('qwen/qwen3-vl-4b');
    assert.equal(
      await section.getByLabel('API 密钥', { exact: true }).inputValue(),
      '',
    );
    const textOption = localModels.locator(
      'option[value="qwen/qwen3-30b-a3b-2507"]',
    );
    assert.ok(
      await textOption.evaluate(
        (element) => element instanceof HTMLOptionElement && element.disabled,
      ),
    );
    await section
      .locator('.model-provider-form')
      .screenshot({ path: path.join(pictures, 'lm-studio.png') });
    await section
      .getByRole('button', { name: '保存供应商', exact: true })
      .click();
    await analysis
      .getByText('当前使用 LM Studio / qwen/qwen3-vl-4b', { exact: true })
      .waitFor();
    const settings = await page.evaluate(() =>
      window.observer?.readModelSettings(),
    );
    assert.equal(
      settings?.saved.find((entry) => entry.provider === 'lmstudio')
        ?.credential,
      'local',
    );
    observations.push(
      'LM Studio 在提供商下拉框中可选。图片模型可保存，API 密钥留空。',
    );
  }
  if (catalog.defaultProviders.ollama) {
    await section.getByLabel('提供商', { exact: true }).selectOption('ollama');
    const localModels = section.getByLabel('供应商模型', { exact: true });
    await localModels.selectOption('qwen3-vl:4b');
    assert.ok(
      await localModels
        .locator('option[value="qwen3:8b"]')
        .evaluate(
          (element) => element instanceof HTMLOptionElement && element.disabled,
        ),
    );
    assert.equal(
      await section.getByLabel('API 密钥', { exact: true }).inputValue(),
      '',
    );
    await section
      .locator('.model-provider-form')
      .screenshot({ path: path.join(pictures, 'ollama.png') });
    await section
      .getByRole('button', { name: '保存供应商', exact: true })
      .click();
    await section
      .getByRole('button', { name: '编辑供应商 ollama', exact: true })
      .waitFor();
    const settings = await page.evaluate(() =>
      window.observer?.readModelSettings(),
    );
    assert.equal(
      settings?.saved.find((entry) => entry.provider === 'ollama')?.credential,
      'local',
    );
    observations.push('Ollama 可选，Qwen3-VL 可免密钥保存，文本模型禁选。');
  }
  await section
    .getByLabel('提供商', { exact: true })
    .selectOption('minimax-cn');
  await section
    .getByLabel('供应商模型', { exact: true })
    .selectOption('MiniMax-M3');
  await section
    .getByLabel('API 密钥', { exact: true })
    .fill('fixture-minimax-key');
  await section
    .getByRole('button', { name: '保存供应商', exact: true })
    .click();
  await section
    .getByRole('button', { name: '编辑供应商 minimax-cn' })
    .waitFor();
  const activeBeforeRefresh = await analysis
    .locator('.model-analysis-current')
    .innerText();
  // 保留真实窗口、IPC 和文件保存，仅替换 MiniMax 官方网络边界。
  await app.evaluate(() => {
    const original = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (
        ![
          'https://api.minimax.cn/anthropic/v1/models',
          'https://api.minimaxi.com/anthropic/v1/models',
        ].includes(url)
      )
        return original(input, init);
      if (new Headers(init?.headers).get('x-api-key') !== 'fixture-minimax-key')
        return Promise.resolve(new Response(null, { status: 401 }));
      return Promise.resolve(
        Response.json({
          data: [{ id: 'MiniMax-M3' }, { id: 'MiniMax-M3.1-Flash' }],
          has_more: false,
        }),
      );
    };
  });
  await section.getByRole('button', { name: '刷新模型', exact: true }).click();
  await section
    .getByRole('status')
    .filter({ hasText: 'MiniMax 模型列表已刷新。' })
    .waitFor();
  assert.equal(
    await analysis.locator('.model-analysis-current').innerText(),
    activeBeforeRefresh,
  );
  await supplier.click();
  await choices
    .getByRole('button', { name: 'minimax-cn', exact: true })
    .click();
  await analysisModel.click();
  await models
    .getByRole('button', { name: 'MiniMax-M3', exact: true })
    .waitFor();
  await models
    .getByRole('button', { name: 'MiniMax-M3.1-Flash', exact: true })
    .waitFor();
  await section.screenshot({
    path: path.join(pictures, 'minimax-flash-model-list.png'),
  });
  await models
    .getByRole('button', { name: 'MiniMax-M3.1-Flash', exact: true })
    .click();
  await apply.click();
  await analysis
    .getByText('当前使用 minimax-cn / MiniMax-M3.1-Flash', { exact: true })
    .waitFor();
  observations.push(
    'MiniMax 刷新复用原凭据，保留原模型与当前选择，应用后显示 Flash。',
  );
  assert.deepEqual(errors, []);
  if (process.env.OBSERVER_TEST_COVERAGE === '1') {
    const coverage = await page.coverage.stopJSCoverage();
    await writeFile(
      path.join(evidence, 'coverage/main-index.js.map'),
      await readFile(path.join(appPath, 'out/main/index.js.map')),
    );
    await writeFile(
      path.join(evidence, 'coverage/main-index.js'),
      await readFile(path.join(appPath, 'out/main/index.js')),
    );
    await writeFile(
      path.join(evidence, 'coverage/renderer-v8.json'),
      JSON.stringify(coverage),
    );
    for (const entry of coverage)
      if (entry.url.startsWith('file:') && entry.url.endsWith('.js')) {
        const file = new URL(entry.url);
        const map = await readFile(new URL(`${file.href}.map`), 'utf8');
        await writeFile(
          path.join(
            evidence,
            'coverage',
            `${path.basename(file.pathname)}.map`,
          ),
          map,
        );
      }
  }
  await writeFile(
    path.join(evidence, 'window.json'),
    JSON.stringify(
      { observations, pageErrors: errors, networkModelCalls: 0 },
      null,
      2,
    ),
  );
  console.log(JSON.stringify(observations));
} finally {
  await app.close();
  await rm(temporary, { recursive: true, force: true });
}
