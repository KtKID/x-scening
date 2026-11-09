import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { createServer } from 'node:http';
import { z } from 'zod';
import { parseDocument } from 'yaml';
import { ModelSettingsService } from '../src/main/models';
import { SettingsService } from '../src/main/settings';

const execute = promisify(execFile);
const root = path.resolve(import.meta.dirname, '../..');
const suppliedRuntime = process.env.KMH_TEST_RUNTIME;
const original =
  suppliedRuntime ?? path.join(root, 'desktop/.cache/kmh-runtime');
const directory = await mkdtemp(path.join(root, 'tmp/portable-kmh-'));
const runtime = suppliedRuntime ?? path.join(directory, 'runtime');
if (!suppliedRuntime) await rename(original, runtime);
const checks: string[] = [];
try {
  const home = path.join(directory, 'home');
  await mkdir(home);
  const llm = pathToFileURL(
    path.join(runtime, 'node_modules/@deepseek-ai/dsh-llm/lib/index.js'),
  ).href;
  const plugin = path.join(directory, 'mock.mjs');
  await writeFile(
    plugin,
    `import {LlmAdapter} from ${JSON.stringify(llm)};
import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
export const name='portable-mock';export const inject=['llm'];
export function apply(ctx,config){
 class Adapter extends LlmAdapter {
  index=0;
  providerInfo(id){return {id,name:'fixture'};}
  async listModels(provider){return [{provider,id:'fixture',name:'fixture',inputModalities:['text','image']}];}
  async resolveModel(provider,id){return {provider,id,name:id,inputModalities:['text','image']};}
  async *stream(options){
   if(config.imageCalls){
    appendFileSync(config.imageCalls, 'call\\n');
    assert.equal(options.messages.filter(m=>m.role==='user').flatMap(m=>m.content).filter(block=>block.type==='image'&&!block.offloaded).length,1,'首个模型请求应携带已选拼图');
    assert.deepEqual(options.tools.map(tool=>tool.name),['submit_observation']);
   }
   for(const chunk of config.script[this.index++])yield chunk;
  }
 }
 ctx.effect(()=>ctx.llm.registerAdapter(['portable-fixture'],new Adapter()));
}`,
  );
  const text = (
    value: string,
    usage?: { inputTokens: number; outputTokens: number; totalTokens: number },
  ) => [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: value },
    { type: 'block-end', index: 0, block: { type: 'text', text: value } },
    ...(usage ? [{ type: 'usage', usage }] : []),
    { type: 'finish', reason: { kind: 'stop' } },
  ];
  const tool = (
    name: string,
    args: unknown,
    usage?: {
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens?: number;
      totalTokens?: number;
    },
  ) => [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    {
      type: 'tool-call-delta',
      index: 0,
      id: name,
      name,
      argumentsDelta: JSON.stringify(args),
    },
    {
      type: 'block-end',
      index: 0,
      block: {
        type: 'tool-call',
        id: name,
        name,
        arguments: JSON.stringify(args),
      },
    },
    ...(usage ? [{ type: 'usage', usage }] : []),
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ];
  const invoke = (args: string[]) =>
    execute(
      path.join(runtime, 'node'),
      [path.join(runtime, 'kmh.mjs'), 'dsh', '--profile', 'x-scening', ...args],
      {
        cwd: directory,
        env: { ...process.env, KMH_HOME: home, DSH_TELEMETRY_DISABLED: '1' },
        timeout: 45000,
        maxBuffer: 2 * 1024 * 1024,
      },
    );
  const dump = await invoke(['--dump-config']);
  assert.match(dump.stdout, /@kmh\/x-scening/);
  assert.equal(dump.stdout.includes('/kongming-os/'), false);
  checks.push('迁移运行目录后配置展开成功，插件位置全部来自内置安装。');
  const inputFile = path.join(directory, 'input.txt');
  await writeFile(inputFile, 'fixture timeline');
  const patch = path.join(directory, 'summary.json');
  const associationUsage = path.join(directory, 'association-token-count.json');
  const associationSteps = path.join(directory, 'association-token-steps.json');
  await writeFile(
    patch,
    JSON.stringify([
      { id: 'x-scening', config: { mode: 'summary', inputFile } },
      {
        id: 'agent-default-model',
        config: { provider: 'portable-fixture', model: 'fixture' },
      },
      {
        insert: [
          {
            id: 'x-scening-token-usage',
            name: path.join(runtime, 'kmh-token-usage.mjs'),
            config: {
              resultFile: associationUsage,
              stepsFile: associationSteps,
            },
          },
          {
            id: 'mock',
            name: plugin,
            config: {
              script: [
                tool(
                  'read',
                  { file_path: inputFile },
                  {
                    inputTokens: 1151,
                    outputTokens: 55,
                    totalTokens: 1206,
                  },
                ),
                text('portable summary success', {
                  inputTokens: 8457,
                  outputTokens: 2182,
                  totalTokens: 10639,
                }),
              ],
            },
          },
        ],
      },
    ]),
  );
  const response = await invoke(['--patch', patch, 'read and summarize']);
  assert.match(response.stdout, /portable summary success/);
  assert.equal(await readFile(associationUsage, 'utf8'), '11845');
  assert.deepEqual(JSON.parse(await readFile(associationSteps, 'utf8')), [
    {
      kind: 'request',
      tool: 'read',
      totalTokens: 1206,
      breakdown: { inputTokens: 1151, outputTokens: 55 },
    },
    {
      kind: 'request',
      totalTokens: 10639,
      breakdown: { inputTokens: 8457, outputTokens: 2182 },
    },
  ]);
  checks.push(
    '真实scening Agent与原生read工具完成总结，模型响应由本地替身提供。',
  );
  const imageFile = path.join(directory, 'input.png');
  // 使用合成 PNG 验证附件，避免依赖外部图片或正式记录。
  await execute(path.join(root, '.venv/bin/python'), [
    '-c',
    'from PIL import Image; import sys; Image.new("RGB",(16,16),"blue").save(sys.argv[1])',
    imageFile,
  ]);
  const resultFile = path.join(directory, 'result.json');
  const imageCalls = path.join(directory, 'image-calls.txt');
  const usageFile = path.join(directory, 'token-count.json');
  const breakdownFile = path.join(directory, 'token-breakdown.json');
  const imageSteps = path.join(directory, 'image-token-steps.json');
  const submission = {
    visible_activity: '蓝色测试画面',
    inferred_intent: '推测在验证',
    stage_and_evidence: '可见蓝色画面',
    app_tags: ['fixture'],
    task_types: [],
  };
  await writeFile(
    patch,
    JSON.stringify([
      {
        id: 'x-scening',
        config: { mode: 'analysis', inputFile: imageFile, resultFile },
      },
      {
        id: 'agent-default-model',
        config: { provider: 'portable-fixture', model: 'fixture' },
      },
      {
        insert: [
          {
            id: 'x-scening-token-usage',
            name: path.join(runtime, 'kmh-token-usage.mjs'),
            config: {
              resultFile: usageFile,
              breakdownFile,
              stepsFile: imageSteps,
            },
          },
          {
            id: 'mock',
            name: plugin,
            config: {
              imageCalls,
              script: [
                tool('submit_observation', submission, {
                  inputTokens: 9000000,
                  outputTokens: 100,
                  cacheReadTokens: 999900,
                }),
              ],
            },
          },
        ],
      },
    ]),
  );
  await invoke(['--patch', patch, 'inspect image']);
  const observation: unknown = JSON.parse(await readFile(resultFile, 'utf8'));
  assert.match(JSON.stringify(observation), /蓝色测试画面/);
  assert.equal(await readFile(imageCalls, 'utf8'), 'call\n');
  assert.equal(await readFile(usageFile, 'utf8'), '10000000');
  const breakdown: unknown = JSON.parse(await readFile(breakdownFile, 'utf8'));
  assert.deepEqual(breakdown, { inputTokens: 9999900, outputTokens: 100 });
  assert.deepEqual(JSON.parse(await readFile(imageSteps, 'utf8')), [
    {
      kind: 'request',
      tool: 'submit_observation',
      totalTokens: 10000000,
      breakdown,
    },
  ]);
  checks.push(
    '首个模型请求携带图片，仅提供submit_observation；一次请求完成并保存用量。',
  );
  await execute(
    path.join(root, '.venv/bin/python'),
    [
      '-c',
      `from pathlib import Path
import json
import sys
from scripts.backfill_activity_tokens import session_evidence, submission_key
home, image, result = sys.argv[1:]
evidence = [
    match for file in Path(home, 'sessions-scening').rglob('*.jsonl')
    if (match := session_evidence(file, {image})) is not None
]
assert len(evidence) == 1, evidence
key, _, usage = evidence[0]
assert key == (image, submission_key(json.loads(Path(result).read_text()))), key
assert usage.total == 10000000 and usage.breakdown.outputTokens == 100, usage`,
      home,
      imageFile,
      resultFile,
    ],
    { cwd: root, env: { ...process.env, PYTHONPATH: path.join(root, 'src') } },
  );
  checks.push('历史用量回填脚本从真实直传会话匹配到完整观察及用量。');
  const corruptImage = path.join(directory, 'corrupt.jpg');
  const invalidPatch = path.join(directory, 'invalid-image.json');
  await assert.rejects(
    invoke(['--patch', patch, 'inspect image']),
    /结果目标已存在/,
  );
  assert.deepEqual(JSON.parse(await readFile(resultFile, 'utf8')), observation);
  await writeFile(corruptImage, 'invalid image');
  for (const [invalidImage, error] of [
    [corruptImage, /本轮拼图的图片格式无效/],
    [path.join(directory, 'missing.jpg'), /ENOENT|not found|不存在/i],
  ] as const) {
    const invalidResult = path.join(directory, 'invalid-result.json');
    await writeFile(
      invalidPatch,
      JSON.stringify([
        {
          id: 'x-scening',
          config: {
            mode: 'analysis',
            inputFile: invalidImage,
            resultFile: invalidResult,
          },
        },
      ]),
    );
    await assert.rejects(
      invoke(['--patch', patch, '--patch', invalidPatch, 'inspect image']),
      error,
    );
    await assert.rejects(readFile(invalidResult), { code: 'ENOENT' });
  }
  assert.equal(await readFile(imageCalls, 'utf8'), 'call\n');
  checks.push('缺图、坏图和结果已存在都在模型调用前失败，保留已有观察。');
  // 唯一替身为本机模型HTTP端点；真实KMH适配器、凭据服务和设置文件全部执行。
  const received: { model: string; authorized: boolean; images: string[] }[] =
    [];
  const RequestSchema = z.object({
    model: z.string(),
    messages: z.array(z.object({ content: z.unknown() })),
  });
  const ImagePart = z.object({
    type: z.literal('image_url'),
    image_url: z.object({ url: z.string() }),
  });
  const server = createServer((request, response) => {
    let content = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      content += chunk;
    });
    request.on('end', () => {
      const parsed = RequestSchema.safeParse(JSON.parse(content));
      if (!parsed.success) {
        response.writeHead(400).end();
        return;
      }
      received.push({
        model: parsed.data.model,
        authorized:
          request.headers.authorization === 'Bearer fixture-persisted-secret',
        images: parsed.data.messages.flatMap(({ content: message }) =>
          (Array.isArray(message) ? message : []).flatMap((part: unknown) => {
            const image = ImagePart.safeParse(part);
            return image.success ? [image.data.image_url.url] : [];
          }),
        ),
      });
      const delta =
        received.length === 1
          ? {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'read-1',
                  type: 'function',
                  function: {
                    name: 'read',
                    arguments: JSON.stringify({ file_path: inputFile }),
                  },
                },
              ],
            }
          : received.length === 2
            ? {
                role: 'assistant',
                content: 'persisted model and credential success',
              }
            : {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'submit-1',
                    type: 'function',
                    function: {
                      name: 'submit_observation',
                      arguments: JSON.stringify(submission),
                    },
                  },
                ],
              };
      const finish_reason = received.length === 2 ? 'stop' : 'tool_calls';
      const event = (part: unknown, finish: string | null) =>
        JSON.stringify({
          id: 'fixture',
          object: 'chat.completion.chunk',
          created: 0,
          model: 'fixture-vision',
          choices: [{ index: 0, delta: part, finish_reason: finish }],
        });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(
        `data: ${event(delta, null)}\n\ndata: ${event({}, finish_reason)}\n\ndata: [DONE]\n\n`,
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const config = path.join(directory, 'observer.yaml');
    const document = parseDocument(
      await readFile(path.join(root, 'observer.yaml'), 'utf8'),
    );
    document.set('home', directory);
    await writeFile(config, document.toString());
    // 设置服务采用<observer-home>/kmh，这里将其与独占KMH_HOME对齐。
    const models = new ModelSettingsService(
      new SettingsService(root, config),
      runtime,
      config,
    );
    await models.save({
      provider: 'portable-endpoint',
      kind: 'custom',
      apiKey: 'fixture-persisted-secret',
      baseURL: `http://127.0.0.1:${address.port}/v1`,
      api: 'openai-completions',
      model: 'fixture-vision',
      reasoningEffort: '',
    });
    const modelHome = path.join(directory, 'kmh');
    await writeFile(
      patch,
      JSON.stringify([
        { id: 'x-scening', config: { mode: 'summary', inputFile } },
      ]),
    );
    const invokePersisted = (task: string) =>
      execute(
        path.join(runtime, 'node'),
        [
          path.join(runtime, 'kmh.mjs'),
          'dsh',
          '--profile',
          'x-scening',
          '--patch',
          path.join(modelHome, 'observer-model.patch.yml'),
          '--patch',
          patch,
          task,
        ],
        {
          cwd: directory,
          env: {
            ...process.env,
            KMH_HOME: modelHome,
            DSH_TELEMETRY_DISABLED: '1',
          },
          timeout: 45000,
        },
      );
    const persisted = await invokePersisted('summarize');
    assert.match(persisted.stdout, /persisted model and credential success/);
    assert.deepEqual(received, [
      { model: 'fixture-vision', authorized: true, images: [] },
      { model: 'fixture-vision', authorized: true, images: [] },
    ]);
    checks.push(
      '设置保存的模型、API地址和密钥经真实llm-pi-ai适配器到达本机端点，两轮请求均通过认证与模型断言。',
    );
    const wireResult = path.join(directory, 'wire-result.json');
    const collage = path.join(directory, 'collage.jpg');
    await execute(path.join(root, '.venv/bin/python'), [
      '-c',
      'from PIL import Image; import sys; Image.new("RGB",(320,720),"blue").save(sys.argv[1])',
      collage,
    ]);
    await writeFile(
      patch,
      JSON.stringify([
        {
          id: 'x-scening',
          config: {
            mode: 'analysis',
            inputFile: collage,
            resultFile: wireResult,
          },
        },
      ]),
    );
    await invokePersisted('inspect image');
    const encodedImage = (await readFile(collage)).toString('base64');
    assert.deepEqual(received.slice(2), [
      {
        model: 'fixture-vision',
        authorized: true,
        images: [`data:image/jpeg;base64,${encodedImage}`],
      },
    ]);
    assert.match(await readFile(wireResult, 'utf8'), /蓝色测试画面/);
    checks.push(
      '实际 OpenAI 兼容 HTTP 首个请求携带完整 JPEG 拼图，单次请求发布观察。',
    );
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
  assert.ok(
    (
      await realpath(path.join(runtime, 'node_modules/@kmh/x-scening'))
    ).startsWith(runtime),
  );
  const evidence = path.join(root, 'reports/model-settings-20261105/evidence');
  await mkdir(evidence, { recursive: true });
  await writeFile(
    path.join(evidence, 'bundled-runtime.json'),
    JSON.stringify(
      { checks, externalModelCalls: 0, localEndpointRequests: received.length },
      null,
      2,
    ),
  );
  console.log(JSON.stringify(checks));
} finally {
  if (!suppliedRuntime) await rename(runtime, original);
  await rm(directory, { recursive: true, force: true });
}
