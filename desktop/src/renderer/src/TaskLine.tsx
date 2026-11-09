import { useMemo } from 'react';
import type { TimelineActivity } from '../../shared/protocol';
import {
  capturedApplicationLabel,
  cardPreview,
} from '../../shared/presentation';
import { taskAccent } from '../../shared/task-presentation';
import type { View } from './TaskTimeline';

type TaskActivity = { activity: TimelineActivity; action: string };

function groupTaskActivities(
  view: View | null,
  activities: readonly TimelineActivity[],
) {
  const activitiesById = new Map(
    activities.map((activity) => [activity.id, activity]),
  );
  const rowsByTask = new Map<string, Map<string, TaskActivity>>();
  for (const segment of view?.segments ?? []) {
    const { taskId, activityIds } = segment;
    if (taskId === null) continue;
    const rows = rowsByTask.get(taskId) ?? new Map<string, TaskActivity>();
    rowsByTask.set(taskId, rows);
    // 合并片段的动作可能只描述首条活动，各条优先显示自己的观察。
    const action = activityIds.length === 1 ? segment.action.trim() : '';
    for (const id of activityIds) {
      const activity = activitiesById.get(id);
      if (!activity) continue;
      if (action || !rows.has(id)) rows.set(id, { activity, action });
    }
  }
  return (view?.tasks ?? []).flatMap((task) => {
    const rows = rowsByTask.get(task.taskId);
    if (!rows?.size) return [];
    return [
      {
        task,
        entries: [...rows.values()].sort(
          (a, b) => Date.parse(a.activity.start) - Date.parse(b.activity.start),
        ),
      },
    ];
  });
}

export function TaskLine({
  view,
  activities,
  loading,
}: {
  view: View | null;
  activities: readonly TimelineActivity[];
  loading: boolean;
}) {
  const groups = useMemo(
    () => groupTaskActivities(view, activities),
    [view, activities],
  );
  return (
    <section className="task-timeline task-line" aria-label="任务线">
      <div className="eyebrow">TASK JOURNAL</div>
      <h2>按任务查看当天进展</h2>
      {groups.length === 0 && (
        <p className="muted" role="status">
          {loading ? '正在读取任务关联…' : '所选日期暂无已关联任务'}
        </p>
      )}
      {groups.map(({ task, entries }) => (
        <details
          className="task-line-task"
          key={task.taskId}
          style={{ borderLeftColor: taskAccent(task.taskId) }}
        >
          <summary>
            <strong>{task.title}</strong>
            <span>{entries.length} 条活动</span>
          </summary>
          <ol>
            {entries.map(({ activity, action }) => (
              <li key={activity.id}>
                <time dateTime={activity.start}>
                  {activity.start.slice(11, 19)}
                </time>
                <div>
                  <strong>{capturedApplicationLabel(activity)}</strong>
                  <p>
                    {cardPreview(
                      action ||
                        activity.observation?.visible_activity ||
                        activity.analysis,
                    )}
                  </p>
                </div>
              </li>
            ))}
          </ol>
        </details>
      ))}
    </section>
  );
}
