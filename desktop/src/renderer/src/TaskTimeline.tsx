import { useEffect, useId, useLayoutEffect, useRef } from 'react';
import type { z } from 'zod';
import type {
  DayTaskViewSchema,
  AssociationUsageSchema,
  SegmentSchema,
  TokenStepSchema,
} from '../../shared/scening.generated';
import type { TimelineActivity } from '../../shared/protocol';
import { clock } from '../../shared/protocol';
import { capturedApplicationNames } from '../../shared/presentation';
import {
  taskAccent,
  investmentLabel,
  groupSingleTaskActivities,
} from '../../shared/task-presentation';
import { TaskTypeLabels } from './TaskTypeLabels';
export type View = z.infer<typeof DayTaskViewSchema>;
export type Segment = z.infer<typeof SegmentSchema>;
type AssociationUsage = z.infer<typeof AssociationUsageSchema>;
type TokenStep = z.infer<typeof TokenStepSchema>;

const tokenToolNames = {
  read_image: '读取拼图',
  submit_observation: '提交观察',
  read: '读取活动资料',
  'task-connect': '提交关联',
};

function tokenFormula(total: number | null, breakdown: TokenStep['breakdown']) {
  return breakdown
    ? `输入 ${String(breakdown.inputTokens)} + 输出 ${String(breakdown.outputTokens)} = 总量 ${String(total)}`
    : (total ?? '未记录');
}

function TokenStepRows({
  steps,
  prefix = '',
  finalLabel = '',
}: {
  steps?: TokenStep[] | null;
  prefix?: string;
  finalLabel?: string;
}) {
  return steps?.map((step, index) => {
    const purpose =
      step.kind === 'attempt'
        ? '重试'
        : step.tool
          ? tokenToolNames[step.tool]
          : index === steps.length - 1
            ? finalLabel
            : '';
    return (
      <div className="task-card-token-step" key={index}>
        <dt>
          {prefix}请求 {index + 1}
          {purpose && ` · ${purpose}`}
        </dt>
        <dd>
          {step.breakdown
            ? tokenFormula(step.totalTokens, step.breakdown)
            : `输入未记录 · 输出未记录 · 总量 ${String(step.totalTokens)}`}
        </dd>
      </div>
    );
  });
}

function associationBreakdown(usage: AssociationUsage) {
  const steps = usage.tokenSteps;
  if (
    !steps?.length ||
    steps.reduce((total, step) => total + step.totalTokens, 0) !==
      usage.tokenCount
  )
    return null;
  return steps.reduce<TokenStep['breakdown']>(
    (sum, { breakdown }) =>
      sum && breakdown
        ? {
            inputTokens: sum.inputTokens + breakdown.inputTokens,
            outputTokens: sum.outputTokens + breakdown.outputTokens,
          }
        : null,
    { inputTokens: 0, outputTokens: 0 },
  );
}

function TokenDetails({
  imageTotal,
  imageBreakdown,
  imageActivities,
  association,
}: {
  imageTotal: number | null;
  imageBreakdown: TimelineActivity['tokenBreakdown'];
  imageActivities: TimelineActivity[];
  association: (AssociationUsage | null | undefined)[];
}) {
  const id = useId();
  const anchor = `--token-${id.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const panel = useRef<HTMLDListElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const batches = new Map<string, AssociationUsage>();
  for (const usage of association) {
    if (usage) batches.set(usage.batchId, usage);
  }
  const show = () => {
    const top = trigger.current?.getBoundingClientRect().top ?? 0;
    panel.current?.style.setProperty(
      '--token-space-above',
      `${Math.max(0, top - 8)}px`,
    );
    panel.current?.showPopover();
  };
  const hide = () => panel.current?.hidePopover();
  return (
    <div className="task-card-token" onMouseEnter={show} onMouseLeave={hide}>
      <button
        ref={trigger}
        type="button"
        className="task-card-token-button"
        style={{ anchorName: anchor }}
        aria-describedby={id}
        onFocus={show}
        onBlur={hide}
        onClick={show}
        onKeyDown={(event) => {
          if (
            event.key === 'Escape' &&
            panel.current?.matches(':popover-open')
          ) {
            event.stopPropagation();
            hide();
          }
        }}
      >
        token详情
      </button>
      <dl
        id={id}
        ref={panel}
        role="tooltip"
        popover="manual"
        className="task-card-token-panel"
        style={{ positionAnchor: anchor }}
      >
        <div className="task-card-image-usage">
          <dt>图片分析</dt>
          <dd>{tokenFormula(imageTotal, imageBreakdown)}</dd>
        </div>
        {imageActivities.map((activity, index) => (
          <TokenStepRows
            key={activity.id}
            steps={activity.tokenSteps}
            prefix={imageActivities.length > 1 ? `活动 ${index + 1} · ` : ''}
          />
        ))}
        {[...batches.values()].map((usage) => (
          <div className="task-card-token-batch" key={usage.batchId}>
            <div className="task-card-image-usage">
              <dt>
                任务关联
                {usage.activityCount > 1
                  ? `（${String(usage.activityCount)} 条共用）`
                  : ''}
              </dt>
              <dd>
                {tokenFormula(usage.tokenCount, associationBreakdown(usage))}
              </dd>
            </div>
            <TokenStepRows steps={usage.tokenSteps} finalLabel="生成关联结果" />
          </div>
        ))}
        {association.some((usage) => usage == null) && (
          <div>
            <dt>任务关联</dt>
            <dd>
              {association.some((usage) => usage === null)
                ? '未记录'
                : '待关联'}
            </dd>
          </div>
        )}
      </dl>
    </div>
  );
}

export function TaskTimeline({
  view,
  activities,
  filter,
  selected,
  onSelect,
  pending,
  onLocated,
  onImage,
  maxGapSeconds = null,
}: {
  view: View;
  activities: TimelineActivity[];
  filter: string;
  selected: string | null;
  onSelect: (id: string) => void;
  pending: string | null;
  onLocated: () => void;
  onImage?: (id: string) => void;
  maxGapSeconds?: number | null;
}) {
  const container = useRef<HTMLElement>(null);
  const anchor = useRef<{ id: string; offset: number; filter: string } | null>(
    null,
  );
  useEffect(() => {
    const root = container.current?.closest('.workspace-body');
    if (!(root instanceof HTMLElement)) return;
    const remember = () => {
      const top = root.getBoundingClientRect().top;
      const first = Array.from(
        container.current?.querySelectorAll<HTMLElement>('[data-segment-id]') ??
          [],
      ).find((node) => node.getBoundingClientRect().bottom > top);
      if (first?.dataset.segmentId)
        anchor.current = {
          id: first.dataset.segmentId,
          offset: first.getBoundingClientRect().top - top,
          filter,
        };
    };
    root.addEventListener('scroll', remember);
    return () => root.removeEventListener('scroll', remember);
  }, [filter]);
  useLayoutEffect(() => {
    if (pending || anchor.current?.filter !== filter) return;
    const root = container.current?.closest('.workspace-body');
    const saved = anchor.current;
    const target = Array.from(
      container.current?.querySelectorAll<HTMLElement>('[data-segment-id]') ??
        [],
    ).find((node) => node.dataset.segmentId === saved?.id);
    if (root instanceof HTMLElement && target && saved)
      root.scrollTop +=
        target.getBoundingClientRect().top -
        root.getBoundingClientRect().top -
        saved.offset;
  }, [view, filter, pending, maxGapSeconds]);
  const selectedTask = view.segments.find(
    (s) => s.segmentId === selected,
  )?.taskId;
  const visible = view.segments.filter(
    (s) =>
      filter === 'all' ||
      s.activityIds.some((id) =>
        activities.some(
          (a) => a.id === id && capturedApplicationNames(a).includes(filter),
        ),
      ),
  );
  useLayoutEffect(() => {
    if (!pending) return;
    const target = Array.from(
      container.current?.querySelectorAll<HTMLElement>('[data-segment-id]') ??
        [],
    ).find((node) => node.dataset.segmentId === pending);
    if (target) {
      const root = container.current?.closest('.workspace-body');
      if (root instanceof HTMLElement) {
        root.scrollTop +=
          target.getBoundingClientRect().top -
          root.getBoundingClientRect().top -
          16;
        // 主动回看完成后立即保存新锚点，后续刷新沿用目标位置。
        anchor.current = {
          id: pending,
          offset:
            target.getBoundingClientRect().top -
            root.getBoundingClientRect().top,
          filter,
        };
      }
      target.focus({ preventScroll: true });
      onLocated();
    }
  }, [pending, visible, filter, onLocated]);
  // 分组先于筛选，避免隐藏的任务切换把两侧同任务误接起来。
  const groups = groupSingleTaskActivities(view.segments, maxGapSeconds);
  const visibleIds = new Set(visible.map((s) => s.segmentId));
  const renderRecord = (
    record: (typeof groups)[number]['records'][number],
    nested = false,
  ) => {
    const { key, members } = record;
    const segment = members[0];
    if (!segment) return null;
    const multiple = members.length > 1;
    const task = view.tasks.find((t) => t.taskId === segment.taskId);
    const related = members.some(
      (s) => selectedTask && s.taskId === selectedTask,
    );
    const recordActivities = activities.filter((a) =>
      segment.activityIds.includes(a.id),
    );
    const apps = [
      ...new Set(recordActivities.flatMap(capturedApplicationNames)),
    ];
    const counts = recordActivities.map((activity) => activity.tokenCount);
    const totalTokens =
      counts.length > 0 &&
      counts.length === segment.activityIds.length &&
      counts.every((count) => count != null)
        ? counts.reduce((total, count) => total + count, 0)
        : null;
    const imageTotal = Number.isSafeInteger(totalTokens) ? totalTokens : null;
    const imageBreakdown =
      imageTotal === null
        ? null
        : recordActivities.reduce<TimelineActivity['tokenBreakdown']>(
            (sum, { tokenCount, tokenBreakdown }) =>
              sum &&
              tokenBreakdown &&
              tokenBreakdown.inputTokens + tokenBreakdown.outputTokens ===
                tokenCount
                ? {
                    inputTokens: sum.inputTokens + tokenBreakdown.inputTokens,
                    outputTokens:
                      sum.outputTokens + tokenBreakdown.outputTokens,
                  }
                : null,
            { inputTokens: 0, outputTokens: 0 },
          );
    const originalId = multiple ? segment.activityIds[0] : undefined;
    const body = (
      <>
        <div className="task-segment-meta task-segment-header">
          <div className="task-segment-context">
            <span className="task-segment-time">
              {clock(segment.start)} — {clock(segment.end)}
            </span>
            <span className="task-segment-task">
              关联任务：
              {multiple ? (
                <span className="task-link-tags">
                  {members.map((branch) => (
                    <button
                      type="button"
                      key={branch.segmentId}
                      className={`task-link-tag ${selected === branch.segmentId ? 'selected-task-tag' : ''}`}
                      data-segment-id={branch.segmentId}
                      aria-pressed={selected === branch.segmentId}
                      onClick={() => onSelect(branch.segmentId)}
                      style={{ color: taskAccent(branch.taskId) }}
                    >
                      {view.tasks.find((t) => t.taskId === branch.taskId)
                        ?.title ?? '待关联'}
                    </button>
                  ))}
                </span>
              ) : (
                <span className="task-link-label">
                  {task?.title ?? '待关联'}
                </span>
              )}
            </span>
          </div>
          <TaskTypeLabels activities={recordActivities} />
        </div>
        {!nested && (
          <h3>
            {multiple
              ? (recordActivities[0]?.title ?? '本次活动')
              : (task?.title ?? '待关联活动')}
          </h3>
        )}
        <p>
          {multiple
            ? recordActivities
                .map((a) => a.observation?.visible_activity ?? a.analysis)
                .join('\n') || segment.action
            : segment.action}
        </p>
        <span className="task-segment-meta">
          <span>{apps.join(' · ')}</span>
          <span>
            {multiple
              ? '时长待确认'
              : investmentLabel(segment.estimateSeconds, segment.partial)}
          </span>
        </span>
      </>
    );
    const footer = (
      <div className="task-card-footer">
        {onImage && originalId && (
          <button
            type="button"
            className="text-button original-record-link"
            onClick={() => onImage(originalId)}
          >
            查看原观察与截图
          </button>
        )}
        <TokenDetails
          imageTotal={imageTotal}
          imageBreakdown={imageBreakdown}
          imageActivities={recordActivities}
          association={segment.activityIds.map(
            (id) => view.associationUsage?.[id],
          )}
        />
      </div>
    );
    const className = `task-segment ${multiple ? 'multi-task-card' : ''} ${related ? 'related' : ''} ${nested ? 'task-group-child' : ''}`;
    if (multiple) {
      return (
        <article
          key={key}
          className={className}
          data-testid="activity-card"
          aria-label="关联多个任务的活动记录"
          style={{ borderLeftColor: taskAccent(null) }}
        >
          {body}
          {footer}
        </article>
      );
    }
    return (
      <article
        key={key}
        className={className}
        style={{ borderLeftColor: taskAccent(segment.taskId) }}
      >
        <button
          type="button"
          className="task-card-select"
          data-testid="activity-card"
          data-segment-id={segment.segmentId}
          aria-pressed={selected === segment.segmentId}
          onClick={() => onSelect(segment.segmentId)}
        >
          {body}
        </button>
        {footer}
      </article>
    );
  };
  return (
    <section className="task-timeline" ref={container} aria-label="事情时间线">
      <div className="eyebrow">TODAY'S JOURNEY</div>
      <h2>今天推进的事情</h2>
      {visible.length === 0 && <p>当前筛选暂无活动</p>}
      {groups.map((group) => {
        const records = group.records.filter((record) =>
          record.members.some((s) => visibleIds.has(s.segmentId)),
        );
        if (records.length === 0) return null;
        if (records.length === 1) {
          const only = records[0];
          return only ? renderRecord(only) : null;
        }
        const first = records[0]?.members[0];
        const last = records
          .flatMap((r) => r.members)
          .reduce<Segment | undefined>(
            (latest, item) =>
              !latest || Date.parse(item.end) > Date.parse(latest.end)
                ? item
                : latest,
            undefined,
          );
        if (!first || !last) return null;
        const task = view.tasks.find((t) => t.taskId === group.taskId);
        return (
          <article
            key={group.key}
            className="task-group"
            data-testid="task-group"
            aria-label={`${task?.title ?? '关联任务'}的活动组`}
            style={{ borderLeftColor: taskAccent(group.taskId) }}
          >
            <div className="task-group-heading">
              <h3>{task?.title ?? '关联任务'}</h3>
              <span>
                观察范围 {clock(first.start)} — {clock(last.end)} ·{' '}
                {records.length}段活动
              </span>
            </div>
            <div className="task-group-activities">
              {records.map((record) => renderRecord(record, true))}
            </div>
          </article>
        );
      })}
    </section>
  );
}
