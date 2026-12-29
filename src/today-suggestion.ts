import { eventStartInstant } from "./calendar-events.ts";
import { addCalendarDays, dublinDateKey, dublinDateTimeToInstant, dublinTimeValue } from "./calendar-time.ts";
import type { HermesFeed } from "./hermes-model.ts";
import { taskDueDate, type Task, type TimelineEvent } from "./model.ts";
import type { OverviewState } from "./overview.ts";
import { parseDuration } from "./workspace-format.ts";

const step = 5 * 60_000;
const maxDaysOverdue = 14;

// a calendar that did not load or refresh cannot say when a task fits
export function scheduleIsKnown({ overview, failed }: OverviewState, hermes: { feed: HermesFeed | null; failed: boolean }): boolean {
  return overview !== null && !failed && hermes.feed !== null && !hermes.failed && hermes.feed.state !== "stale" &&
    !overview.providers.some(status => (status.provider === "google" || status.provider === "microsoft") &&
      (status.sync.state === "failed" || status.connection?.state === "needs_reconnect"));
}

function needsTimeToday(task: Task, today: string): boolean {
  if (task.completed || task.state === "waiting") return false;
  if (task.scheduledDate && task.scheduledDate >= today) return task.scheduledDate === today && !task.scheduledTime;
  const due = taskDueDate(task, today);
  return due !== null && due <= today && due >= addCalendarDays(today, -maxDaysOverdue);
}

// takes tasks in the order the page shows them, and only offers times between 08:00 and 22:00 in Dublin
export function suggestTask(tasks: readonly Task[], events: readonly TimelineEvent[], now: Date): { task: Task; time: string } | null {
  const today = dublinDateKey(now);
  const opens = Date.parse(dublinDateTimeToInstant(today, "08:00") ?? "");
  const closes = Date.parse(dublinDateTimeToInstant(today, "22:00") ?? "");
  const earliest = Math.max(opens, (Math.floor(now.getTime() / step) + 1) * step);
  const busy = events.flatMap(event => {
    const start = Date.parse(eventStartInstant(event, today) ?? "");
    return Number.isFinite(start) ? [{ start, end: start + event.duration * 60_000 }] : [];
  }).sort((first, second) => first.start - second.start);

  for (const task of tasks) {
    if (!needsTimeToday(task, today)) continue;
    const length = parseDuration(task.duration) * 60_000;
    let start = earliest;
    for (const block of busy) {
      if (block.end <= start) continue;
      if (start + length <= block.start) break;
      start = Math.ceil(block.end / step) * step;
    }
    if (start + length <= closes) return { task, time: dublinTimeValue(new Date(start)) };
  }
  return null;
}
