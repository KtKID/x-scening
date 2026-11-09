// 从本轮会话收集模型报告的用量，独立于模型提交的观察正文。
import { writeFileSync } from 'node:fs';

export const name = 'x-scening-token-usage';
export const inject = ['sessions'];

function isTokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function accounting(usage) {
  if (!usage) return undefined;
  // DSH 的缓存输入与普通输入分别计数，推理 token 已包含在输出中。
  const { inputTokens, outputTokens } = usage;
  const cachedRead = usage.cacheReadTokens ?? 0;
  const cachedWrite = usage.cacheWriteTokens ?? 0;
  const input = inputTokens + cachedRead + cachedWrite;
  const total = usage.totalTokens ?? input + outputTokens;
  if (!isTokenCount(total)) return undefined;
  const breakdown =
    [inputTokens, outputTokens, cachedRead, cachedWrite].every(isTokenCount) &&
    input + outputTokens === total
      ? { inputTokens: input, outputTokens }
      : undefined;
  return { total, breakdown };
}

const trackedTools = new Set([
  'read_image',
  'submit_observation',
  'read',
  'task-connect',
]);

export function apply(ctx, { resultFile, breakdownFile, stepsFile }) {
  // 此插件装配在图片分析或任务关联的独立单轮进程中。
  let total = 0;
  let complete = true;
  let hasUsage = false;
  let breakdown = { inputTokens: 0, outputTokens: 0 };
  const steps = [];
  ctx.on('session/event', (session, event) => {
    if (!session.id.startsWith('x-scening-')) return;
    if (
      event.type === 'assistant/message' ||
      event.type === 'assistant/attempt'
    ) {
      const message = event.type === 'assistant/message';
      const usage = message
        ? event.data.usage
        : event.data.stream.findLast(
            (item) => item.type === 'chunk' && item.chunk.type === 'usage',
          )?.chunk.usage;
      const counts = accounting(usage);
      if (!counts) {
        if (message) complete = false;
        return;
      }
      total += counts.total;
      hasUsage ||= message;
      const tool = message
        ? event.data.message?.content.find(
            (block) =>
              block.type === 'tool-call' && trackedTools.has(block.name),
          )?.name
        : undefined;
      steps.push({
        kind: message ? 'request' : 'attempt',
        tool,
        totalTokens: counts.total,
        breakdown: counts.breakdown,
      });
      if (breakdown && counts.breakdown) {
        breakdown.inputTokens += counts.breakdown.inputTokens;
        breakdown.outputTokens += counts.breakdown.outputTokens;
      } else {
        breakdown = undefined;
      }
    } else if (
      event.type === 'turn/end' &&
      event.data.reason.kind === 'completed' &&
      complete &&
      hasUsage &&
      Number.isSafeInteger(total)
    ) {
      try {
        writeFileSync(resultFile, String(total), { flag: 'wx', mode: 0o600 });
        if (stepsFile)
          writeFileSync(stepsFile, JSON.stringify(steps), {
            flag: 'wx',
            mode: 0o600,
          });
        if (breakdownFile && breakdown)
          writeFileSync(breakdownFile, JSON.stringify(breakdown), {
            flag: 'wx',
            mode: 0o600,
          });
      } catch (error) {
        ctx.logger.warn(`x-scening token 用量保存失败：${String(error)}`);
      }
    }
  });
}
