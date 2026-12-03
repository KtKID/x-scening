import { z } from 'zod';

export const miniMaxProvider = 'minimax-cn';
export const miniMaxOfficialBase = 'https://api.minimax.cn/anthropic';
export const miniMaxFlash = {
  id: 'MiniMax-M3.1-Flash',
  input: ['text', 'image'],
  contextWindow: 1_000_000,
  reasoningEfforts: {
    low: 'low',
    medium: 'medium',
    high: 'high',
    xhigh: 'xhigh',
    max: 'max',
  },
  compat: { forceAdaptiveThinking: true },
};

const ModelPageSchema = z.object({
  data: z.array(
    z.object({
      id: z.string().trim().min(1),
      display_name: z.string().optional(),
    }),
  ),
  has_more: z.boolean(),
  last_id: z.string().min(1).nullish(),
});
const ProbeReplySchema = z.object({ content: z.array(z.unknown()) });
const ColorToolSchema = z.object({
  type: z.literal('tool_use'),
  name: z.literal('report_color'),
  input: z.object({ color: z.literal('blue') }),
});

// 64×64 纯蓝 PNG。验证只发送这个固定色块，输入中没有用户数据。
const blueSample =
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAATUlEQVR42u3PQQ0AAAgEoNP+nTWFDzdoQCWTzzrPCQgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICNxbUIcBf7p/yPgAAAAASUVORK5CYII=';

async function requestMiniMax(
  url: URL,
  key: string,
  signal: AbortSignal,
  label: string,
  body?: object,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, {
      signal,
      redirect: 'error',
      headers: {
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
        ...(body && { 'content-type': 'application/json' }),
      },
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
    });
  } catch (cause: unknown) {
    throw new Error(`${label}${signal.aborted ? '超时' : '网络请求失败'}。`, {
      cause,
    });
  }
  if (!response.ok)
    throw new Error(`${label}失败（HTTP ${response.status}）。`);
  try {
    return await response.json();
  } catch (cause: unknown) {
    throw new Error(`${label}收到无效的服务响应。`, { cause });
  }
}

export async function listMiniMaxModels(
  base: string,
  key: string,
  signal: AbortSignal,
) {
  const url = new URL(`${base}/v1/models`);
  const models = new Map<string, string>();
  const cursors = new Set<string>();
  for (;;) {
    const page = ModelPageSchema.safeParse(
      await requestMiniMax(url, key, signal, '刷新 MiniMax 模型'),
    );
    if (!page.success) throw new Error('MiniMax 返回的模型列表格式无效。');
    for (const { id, display_name: name } of page.data.data)
      models.set(id, name?.trim() || id);
    if (!page.data.has_more) return models;
    const cursor = page.data.last_id;
    if (!cursor || cursors.has(cursor))
      throw new Error('MiniMax 返回的模型列表分页游标无效。');
    cursors.add(cursor);
    url.searchParams.set('after_id', cursor);
  }
}

export async function verifyMiniMaxImageModel(
  base: string,
  id: string,
  key: string,
  signal: AbortSignal,
): Promise<void> {
  const reply = ProbeReplySchema.safeParse(
    await requestMiniMax(
      new URL(`${base}/v1/messages`),
      key,
      signal,
      '验证 MiniMax 图片模型',
      {
        model: id,
        max_tokens: 1024,
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: 'image/png',
                  data: blueSample,
                },
              },
              {
                type: 'text',
                text: 'Call report_color with the English name of the solid color in this image.',
              },
            ],
          },
        ],
        tools: [
          {
            name: 'report_color',
            description: 'Report the actual color in the image.',
            input_schema: {
              type: 'object',
              properties: { color: { type: 'string' } },
              required: ['color'],
            },
          },
        ],
      },
    ),
  );
  if (
    !reply.success ||
    !reply.data.content.some((part) => ColorToolSchema.safeParse(part).success)
  )
    throw new Error('图片与工具调用验证未通过，当前分析模型仍可使用。');
}
