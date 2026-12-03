import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { parseEnv } from 'node:util';
import { parse, parseDocument } from 'yaml';
import { z } from 'zod';
import { ModelSettingsService } from '../src/main/models';
import { SettingsService } from '../src/main/settings';
import { ModelSettingsSchema } from '../src/shared/models';
import type { SaveProvider } from '../src/shared/models';

const root = path.resolve(import.meta.dirname, '../..');
const request: SaveProvider = {
  provider: 'openai',
  kind: 'catalog',
  apiKey: 'test-secret-a',
  baseURL: '',
  api: '',
  model: 'fixture-vision',
  reasoningEffort: 'high',
};
const catalog = {
  source: 'KMH test boundary fixture',
  catalog: [
    {
      id: 'openai',
      baseURL: 'https://example.test/v1',
      env: ['OPENAI_API_KEY'],
      models: [
        {
          id: 'fixture-vision',
          name: 'Fixture Vision',
          image: true,
          efforts: ['low', 'high'],
        },
        { id: 'fixture-text', name: 'Fixture Text', image: false, efforts: [] },
      ],
    },
    {
      id: 'minimax-cn',
      baseURL: 'https://example.test/anthropic',
      env: ['MINIMAX_CN_API_KEY'],
      models: [
        { id: 'fixture-mini', name: 'Fixture Mini', image: true, efforts: [] },
      ],
    },
  ],
  protocols: ['openai-completions', 'anthropic-messages'],
  defaultSelection: { provider: 'minimax-cn', model: 'fixture-mini' },
  defaultProviders: {
    'minimax-cn': {
      apiKeyEnv: 'MINIMAX_CN_API_KEY',
      baseURL: 'https://api.minimax.cn/anthropic',
    },
    lmstudio: {
      baseURL: 'http://127.0.0.1:1234/v1',
      api: 'openai-completions',
      headers: { Authorization: 'Bearer lm-studio' },
      models: [{ id: 'qwen/qwen3-vl-4b' }, { id: 'qwen/qwen3-30b-a3b-2507' }],
    },
    ollama: {
      baseURL: 'http://127.0.0.1:11434/v1',
      api: 'openai-completions',
      headers: { Authorization: 'Bearer ollama' },
      models: [{ id: 'qwen3:8b', contextWindow: 131072, maxTokens: 16384 }],
    },
  },
};

async function fixture(
  run: (
    service: ModelSettingsService,
    home: string,
    runtime: string,
  ) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(path.join(root, 'tmp/models-unit-'));
  try {
    const document = parseDocument(
      await readFile(path.join(root, 'observer.yaml'), 'utf8'),
    );
    const home = path.join(directory, 'home/kmh');
    document.set('home', path.dirname(home));
    const file = path.join(directory, 'observer.yaml');
    await writeFile(file, document.toString());
    const runtime = path.join(directory, 'runtime');
    await mkdir(runtime);
    await mkdir(home, { recursive: true });
    await writeFile(
      path.join(runtime, 'catalog.json'),
      JSON.stringify(catalog),
    );
    await run(
      new ModelSettingsService(new SettingsService(root, file), runtime, file),
      home,
      runtime,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

await test('models: MiniMax 刷新复用原密钥，保留旧模型和当前选择', (t) =>
  fixture(async (service, home, runtime) => {
    const env = path.join(home, '.env');
    const credentials = 'MINIMAX_CN_API_KEY=fixture-mini-key\n';
    await writeFile(env, credentials);
    await service.save(request);
    await service.select(requestSelection());
    const fetchModels = t.mock.method(
      globalThis,
      'fetch',
      (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input);
        assert.equal(
          url.origin + url.pathname,
          'https://api.minimax.cn/anthropic/v1/models',
        );
        assert.equal(
          new Headers(init?.headers).get('x-api-key'),
          'fixture-mini-key',
        );
        return Promise.resolve(
          url.searchParams.has('after_id')
            ? Response.json({
                data: [{ id: 'MiniMax-M3.1-Flash' }, { id: 'MiniMax-Future' }],
                has_more: false,
              })
            : Response.json({
                data: [{ id: 'fixture-mini' }],
                has_more: true,
                last_id: 'fixture-mini',
              }),
        );
      },
    );
    const before = await readFile(env, 'utf8');
    const first = await service.refreshMiniMaxModels();
    assert.deepEqual(first.selected, requestSelection());
    assert.equal(fetchModels.mock.callCount(), 2);
    const provider = first.saved.find((row) => row.provider === 'minimax-cn');
    assert.deepEqual(
      provider?.models.map((row) => row.id),
      ['fixture-mini', 'MiniMax-M3.1-Flash', 'MiniMax-Future'],
    );
    assert.ok(provider?.models[1]?.efforts.includes('low'));
    assert.deepEqual(await service.refreshMiniMaxModels(), first);
    assert.equal(await readFile(env, 'utf8'), before);
    const patchPath = path.join(home, 'observer-model.patch.yml');
    const patch = await readFile(patchPath, 'utf8');
    assert.match(patch, /forceAdaptiveThinking: true/);
    assert.match(patch, /MINIMAX_CN_API_KEY/);
    assert.ok(!patch.includes('fixture-mini-key'));
    const reopened = new ModelSettingsService(
      new SettingsService(root, path.join(runtime, '../observer.yaml')),
      runtime,
      path.join(runtime, '../observer.yaml'),
    );
    const selection = {
      provider: 'minimax-cn',
      model: 'MiniMax-M3.1-Flash',
      reasoningEffort: 'low',
    };
    assert.deepEqual((await reopened.select(selection)).selected, selection);
    // 刷新获得的 Flash 应通过已登记供应商原来的编辑校验，留空仍复用 Key。
    assert.deepEqual(
      (
        await reopened.save({
          ...selection,
          kind: 'catalog',
          apiKey: '',
          baseURL: 'https://api.minimax.cn/anthropic',
          api: '',
        })
      ).selected,
      selection,
    );
    const selectedSnapshot = await reopened.refreshMiniMaxModels();
    assert.ok(
      selectedSnapshot.saved
        .find((row) => row.provider === 'minimax-cn')
        ?.models.some((row) => row.needsProbe),
    );
    const selectedPatch = await readFile(patchPath, 'utf8');
    fetchModels.mock.mockImplementation(() =>
      Promise.resolve(new Response(null, { status: 401 })),
    );
    await assert.rejects(reopened.refreshMiniMaxModels(), /401/);
    assert.deepEqual(await reopened.read(), selectedSnapshot);
    assert.equal(await readFile(patchPath, 'utf8'), selectedPatch);
  }));

await test('models: MiniMax 刷新遇到连接、坏响应或不可信端点时保留文件', (t) =>
  fixture(async (service, home) => {
    const request = {
      provider: 'minimax-cn',
      kind: 'catalog',
      model: 'fixture-mini',
      apiKey: 'fixture-minimax-key',
      baseURL: 'https://api.minimax.cn/anthropic',
      api: '',
      reasoningEffort: '',
    };
    await assert.rejects(service.refreshMiniMaxModels(), /先保存/);
    const fetchModels = t.mock.method(globalThis, 'fetch', () =>
      Promise.reject(new Error('offline')),
    );
    await service.save(request);
    const patchPath = path.join(home, 'observer-model.patch.yml');
    const before = await readFile(patchPath, 'utf8');
    await assert.rejects(service.refreshMiniMaxModels(), /网络请求失败/);
    fetchModels.mock.mockImplementation(() =>
      Promise.resolve(new Response('not-json')),
    );
    await assert.rejects(service.refreshMiniMaxModels(), /无效的服务响应/);
    fetchModels.mock.mockImplementation(() =>
      Promise.resolve(Response.json({ models: [] })),
    );
    await assert.rejects(service.refreshMiniMaxModels(), /列表格式无效/);
    fetchModels.mock.mockImplementation(() =>
      Promise.resolve(
        Response.json({ data: [], has_more: true, last_id: 'repeat' }),
      ),
    );
    await assert.rejects(service.refreshMiniMaxModels(), /分页游标无效/);
    assert.equal(await readFile(patchPath, 'utf8'), before);
    await service.save({
      ...request,
      apiKey: '',
      baseURL: 'https://example.test/anthropic',
    });
    const calls = fetchModels.mock.callCount();
    await assert.rejects(service.refreshMiniMaxModels(), /官方 Anthropic 地址/);
    assert.equal(fetchModels.mock.callCount(), calls);
    await service.save({
      ...request,
      apiKey: '',
      baseURL: 'https://api.minimaxi.com/anthropic/',
    });
    fetchModels.mock.mockImplementation((input: RequestInfo | URL) => {
      assert.equal(
        input instanceof Request ? input.url : input.toString(),
        'https://api.minimaxi.com/anthropic/v1/models',
      );
      return Promise.resolve(Response.json({ data: [], has_more: false }));
    });
    await service.refreshMiniMaxModels();
  }));

function requestSelection() {
  return {
    provider: request.provider,
    model: request.model,
    reasoningEffort: request.reasoningEffort,
  };
}

await test('models: MiniMax 未知型号只有在合成图片和工具验证成功后才切换', (t) =>
  fixture(async (service, home, runtime) => {
    await writeFile(
      path.join(home, '.env'),
      'MINIMAX_CN_API_KEY=fixture-mini-key\n',
    );
    const model = 'MiniMax-Future';
    let accepted = false;
    const inspectProbe = z.object({
      model: z.literal(model),
      messages: z.tuple([
        z.strictObject({
          role: z.literal('user'),
          content: z.tuple([
            z.strictObject({
              type: z.literal('image'),
              source: z.strictObject({
                type: z.literal('base64'),
                media_type: z.literal('image/png'),
                data: z.string(),
              }),
            }),
            z.strictObject({
              type: z.literal('text'),
              text: z.literal(
                'Call report_color with the English name of the solid color in this image.',
              ),
            }),
          ]),
        }),
      ]),
      tools: z.array(z.object({ name: z.string() })),
    });
    t.mock.method(
      globalThis,
      'fetch',
      (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : input.toString();
        if (!init?.method || init.method === 'GET') {
          assert.equal(url, 'https://api.minimaxi.com/anthropic/v1/models');
          return Promise.resolve(
            Response.json({ data: [{ id: model }], has_more: false }),
          );
        }
        assert.equal(url, 'https://api.minimaxi.com/anthropic/v1/messages');
        assert.ok(typeof init.body === 'string');
        const payload = inspectProbe.parse(JSON.parse(init.body));
        const image = payload.messages[0].content[0].source;
        assert.equal(
          createHash('sha256').update(image.data).digest('hex'),
          'e12a54a0f5c58e13927b79c2c154c273b1e5ebb982883acb7593917b52b6f6db',
        );
        const tool = payload.tools[0]?.name;
        assert.ok(tool);
        return Promise.resolve(
          Response.json({
            content: accepted
              ? [{ type: 'tool_use', name: tool, input: { color: 'blue' } }]
              : [{ type: 'text', text: 'blue' }],
          }),
        );
      },
    );
    await service.save({
      provider: 'minimax-cn',
      kind: 'catalog',
      apiKey: '',
      baseURL: 'https://api.minimaxi.com/anthropic',
      api: '',
      model: 'fixture-mini',
      reasoningEffort: '',
    });
    const refreshed = await service.refreshMiniMaxModels();
    assert.ok(
      refreshed.saved[0]?.models.find((entry) => entry.id === model)
        ?.needsProbe,
    );
    const selection = { provider: 'minimax-cn', model };
    const patchPath = path.join(home, 'observer-model.patch.yml');
    const before = await readFile(patchPath, 'utf8');
    await assert.rejects(service.select(selection), /验证/);
    assert.deepEqual((await service.read()).selected, refreshed.selected);
    assert.equal(await readFile(patchPath, 'utf8'), before);
    accepted = true;
    const result = await service.select(selection);
    assert.deepEqual(result.selected, selection);
    assert.equal(
      result.saved[0]?.models.find((entry) => entry.id === model)?.needsProbe,
      undefined,
    );
    assert.match(await readFile(patchPath, 'utf8'), /MiniMax-Future/);
    const configPath = path.join(runtime, '../observer.yaml');
    const reopened = new ModelSettingsService(
      new SettingsService(root, configPath),
      runtime,
      configPath,
    );
    const reopenedModel = (await reopened.read()).saved[0]?.models.find(
      (entry) => entry.id === model,
    );
    assert.deepEqual(reopenedModel, {
      id: model,
      name: model,
      image: true,
      efforts: [],
    });
    await reopened.requireImageModel();
  }));

await test('models: 保存、重读、空密钥编辑与删除；界面只收到凭据状态', () =>
  fixture(async (service, home) => {
    assert.deepEqual((await service.read()).saved, []);
    const saved = await service.save(request);
    assert.equal(saved.saved.length, 1);
    assert.equal(saved.saved[0]?.credential, 'saved');
    assert.equal(saved.selected?.model, request.model);
    assert.equal(JSON.stringify(saved).includes('test-secret-a'), false);
    assert.equal((await stat(path.join(home, '.env'))).mode & 0o777, 0o600);
    assert.equal(
      (await stat(path.join(home, 'observer-model.patch.yml'))).mode & 0o777,
      0o600,
    );

    await test('models: 截图分析要求所选图片模型有凭据，兼容 KMH 的旧 .env', () =>
      fixture(async (service, home) => {
        const inherited = process.env.MINIMAX_CN_API_KEY;
        delete process.env.MINIMAX_CN_API_KEY;
        try {
          await assert.rejects(service.requireImageModel(), /设置 → 模型/);
          const file = path.join(home, '.env');
          await writeFile(file, 'OPENAI_API_KEY=fixture-unselected\n');
          await assert.rejects(service.requireImageModel(), /设置 → 模型/);
          await writeFile(file, 'MINIMAX_CN_API_KEY=fixture-selected\n');
          await service.requireImageModel();
          await service.save(request);
          await service.requireImageModel();
          await rm(file);
          await assert.rejects(service.requireImageModel(), /设置 → 模型/);
        } finally {
          if (inherited !== undefined)
            process.env.MINIMAX_CN_API_KEY = inherited;
        }
      }));
    const before = await readFile(path.join(home, '.env'), 'utf8');
    const edited = await service.save({
      ...request,
      apiKey: '',
      reasoningEffort: 'low',
      baseURL: 'https://example.test/proxy',
    });
    assert.equal(edited.selected?.reasoningEffort, 'low');
    assert.equal(await readFile(path.join(home, '.env'), 'utf8'), before);
    const removed = await service.remove('openai');
    assert.deepEqual(removed.saved, []);
    assert.equal(removed.selected, null);
    assert.equal(
      JSON.stringify(
        parseEnv(await readFile(path.join(home, '.env'), 'utf8')),
      ).includes('test-secret-a'),
      false,
    );
  }));

await test('models: 目录、图片能力、思考等级、密钥边界失败保留文件', () =>
  fixture(async (service, home) => {
    await service.save(request);
    const files = ['.env', 'observer-model.patch.yml'];
    const before = await Promise.all(
      files.map((file) => readFile(path.join(home, file), 'utf8')),
    );
    for (const invalid of [
      { ...request, provider: 'guessed-provider' },
      { ...request, model: 'guessed-model' },
      { ...request, model: 'fixture-text' },
      { ...request, reasoningEffort: 'imaginary' },
      { ...request, apiKey: 'key\nINJECT=secret' },
      { ...request, provider: '../bad' },
      { ...request, kind: 'custom' },
    ])
      await assert.rejects(service.save(invalid));
    assert.deepEqual(
      await Promise.all(
        files.map((file) => readFile(path.join(home, file), 'utf8')),
      ),
      before,
    );
    await assert.rejects(
      service.select({ provider: 'openai', model: 'fixture-text' }),
    );
    await assert.rejects(
      service.select({
        provider: 'openai',
        model: 'fixture-vision',
        reasoningEffort: 'imaginary',
      }),
    );
  }));

await test('models: LM Studio 从内置路由加入目录，只在本机允许留空密钥', () =>
  fixture(async (service, home) => {
    const local = {
      ...request,
      provider: 'lmstudio',
      model: 'qwen/qwen3-vl-4b',
      apiKey: '',
      reasoningEffort: '',
    };
    const initial = await service.read();
    const provider = initial.catalog.find((entry) => entry.id === 'lmstudio');
    assert.equal(provider?.label, 'LM Studio');
    assert.deepEqual(
      provider?.models.map((entry) => entry.image),
      [true, false],
    );
    assert.deepEqual(initial.saved, []);
    await assert.rejects(
      service.save({ ...local, baseURL: 'https://example.test/v1' }),
      /密钥/,
    );
    await assert.rejects(
      service.save({ ...local, model: 'qwen/qwen3-30b-a3b-2507' }),
      /支持图片/,
    );
    const saved = await service.save(local);
    assert.equal(saved.saved[0]?.credential, 'local');
    assert.equal(saved.selected?.provider, 'lmstudio');
    await assert.rejects(stat(path.join(home, '.env')), { code: 'ENOENT' });
    await service.requireImageModel();
    const patch: unknown = parse(
      await readFile(path.join(home, 'observer-model.patch.yml'), 'utf8'),
    );
    assert.ok(Array.isArray(patch));
    const profile = z
      .object({
        config: z.object({
          providers: z.object({
            lmstudio: z.object({
              models: z.array(z.object({ input: z.array(z.string()) })),
              baseURL: z.string(),
              headers: z.object({ Authorization: z.string() }),
            }),
          }),
        }),
      })
      .parse(patch[0]).config.providers.lmstudio;
    assert.deepEqual(profile.models[0]?.input, ['text', 'image']);
    assert.equal(profile.baseURL, 'http://127.0.0.1:1234/v1');
    assert.equal(profile.headers.Authorization, 'Bearer lm-studio');
    await service.save({ ...local, apiKey: 'fixture-lmstudio-key' });
    assert.equal((await service.read()).saved[0]?.credential, 'saved');
    assert.doesNotMatch(
      await readFile(path.join(home, 'observer-model.patch.yml'), 'utf8'),
      /Bearer lm-studio|fixture-lmstudio-key/,
    );
  }));

await test('models: Ollama 显示图片预设，本机免密钥保存并通过分析校验', () =>
  fixture(async (service, home) => {
    const provider = (await service.read()).catalog.find(
      (entry) => entry.id === 'ollama',
    );
    assert.equal(provider?.label, 'Ollama');
    assert.equal(
      provider?.models.find((model) => model.id === 'qwen3:8b')?.image,
      false,
    );
    const local = {
      ...request,
      provider: 'ollama',
      apiKey: '',
      model: 'qwen3-vl:4b',
      reasoningEffort: '',
    };
    await assert.rejects(
      service.save({ ...local, model: 'qwen3:8b' }),
      /支持图片/,
    );
    await assert.rejects(
      service.save({ ...local, baseURL: 'https://example.test/v1' }),
      /密钥/,
    );
    const saved = await service.save(local);
    assert.equal(saved.saved[0]?.credential, 'local');
    assert.equal(saved.saved[0]?.baseURL, 'http://127.0.0.1:11434/v1');
    assert.deepEqual(saved.selected, {
      provider: 'ollama',
      model: local.model,
    });
    await assert.rejects(stat(path.join(home, '.env')), { code: 'ENOENT' });
    await service.requireImageModel();
  }));

await test('models: 识别既有KMH凭据、自定义API、模型切换和删除后重读', () =>
  fixture(async (service, home) => {
    await writeFile(
      path.join(home, '.env'),
      '# existing\nMINIMAX_CN_API_KEY=legacy-test-secret\nOTHER=keep\n',
    );
    const legacy = await service.read();
    assert.equal(legacy.saved[0]?.provider, 'minimax-cn');
    assert.equal(legacy.saved[0]?.credential, 'saved');
    await service.save(request);
    const registered = await service.save({
      provider: 'my-gateway',
      kind: 'custom',
      apiKey: 'custom-test-secret',
      baseURL: 'https://example.test/v1',
      api: 'openai-completions',
      model: 'vision-model',
      reasoningEffort: '',
    });
    assert.deepEqual(registered.selected, legacy.selected);
    assert.ok(
      registered.saved.some((entry) => entry.provider === 'my-gateway'),
    );
    const switched = await service.select({
      provider: 'openai',
      model: 'fixture-vision',
      reasoningEffort: 'low',
    });
    assert.equal(switched.selected?.provider, 'openai');
    await service.remove('minimax-cn');
    assert.equal(
      (await service.read()).saved.some(
        (entry) => entry.provider === 'minimax-cn',
      ),
      false,
    );
    assert.equal(
      parseEnv(await readFile(path.join(home, '.env'), 'utf8')).OTHER,
      'keep',
    );
    const patchContent: unknown = parse(
      await readFile(path.join(home, 'observer-model.patch.yml'), 'utf8'),
    );
    assert.equal(
      JSON.stringify(patchContent).includes('custom-test-secret'),
      false,
    );
    ModelSettingsSchema.parse(await service.read());
  }));

await test('models: 串行保存保留所有供应商，读取坏文件明确失败', () =>
  fixture(async (service, home, runtime) => {
    await Promise.all([
      service.save(request),
      service.save({
        ...request,
        provider: 'minimax-cn',
        model: 'fixture-mini',
        reasoningEffort: '',
      }),
    ]);
    assert.equal((await service.read()).saved.length, 2);
    await writeFile(path.join(home, 'observer-model.patch.yml'), 'broken: [');
    await assert.rejects(service.read(), /模型配置读取失败/);
    await writeFile(path.join(runtime, 'catalog.json'), '{}');
    await assert.rejects(service.read());
  }));

await test('models: 模型补丁提交失败时恢复原凭据，首次保存失败移除新凭据文件', () =>
  fixture(async (service, home) => {
    await service.save(request);
    const before = await readFile(path.join(home, '.env'), 'utf8');
    const originalPatch = await readFile(
      path.join(home, 'observer-model.patch.yml'),
      'utf8',
    );
    // 在提交边界注入失败；.env的写入、恢复与清理继续经过真实文件系统。
    Object.defineProperty(service, 'commit', {
      value: () => Promise.reject(new Error('fixture patch write failure')),
    });
    await assert.rejects(
      service.save({ ...request, apiKey: 'replacement-secret' }),
      /fixture patch write failure/,
    );
    assert.equal(await readFile(path.join(home, '.env'), 'utf8'), before);
    assert.equal(
      await readFile(path.join(home, 'observer-model.patch.yml'), 'utf8'),
      originalPatch,
    );
    await rm(path.join(home, '.env'));
    await rm(path.join(home, 'observer-model.patch.yml'));
    await assert.rejects(service.save(request), /fixture patch write failure/);
    await assert.rejects(readFile(path.join(home, '.env')), { code: 'ENOENT' });
  }));
