// 从本轮会话收集模型报告的用量，独立于模型提交的观察正文。
import { writeFileSync } from 'node:fs';

export const name = 'x-scening-token-usage';
export const inject = ['sessions'];

function tokenCount(usage) {
  if (!usage) return undefined;
  // DSH 的缓存输入与普通输入分别计数，推理 token 已包含在输出中。
  const total =
    usage.totalTokens ??
    usage.inputTokens +
      usage.outputTokens +
      (usage.cacheReadTokens ?? 0) +
      (usage.cacheWriteTokens ?? 0);
  return Number.isSafeInteger(total) && total >= 0 ? total : undefined;
}

export function apply(ctx, { resultFile }) {
  // 此插件仅装配在每个图片分析专用的单轮进程中。
  let total = 0;
  let complete = true;
  let hasUsage = false;
  ctx.on('session/event', (session, event) => {
    if (!session.id.startsWith('x-scening-')) return;
    if (event.type === 'assistant/message') {
      const count = tokenCount(event.data.usage);
      if (count === undefined) {
        complete = false;
      } else {
        total += count;
        hasUsage = true;
      }
    } else if (event.type === 'assistant/attempt') {
      const record = event.data.stream.findLast(
        (item) => item.type === 'chunk' && item.chunk.type === 'usage',
      );
      total += tokenCount(record?.chunk.usage) ?? 0;
    } else if (
      event.type === 'turn/end' &&
      event.data.reason.kind === 'completed' &&
      complete &&
      hasUsage &&
      Number.isSafeInteger(total)
    ) {
      try {
        writeFileSync(resultFile, String(total), { flag: 'wx', mode: 0o600 });
      } catch (error) {
        ctx.logger.warn(`x-scening token 用量保存失败：${String(error)}`);
      }
    }
  });
}
