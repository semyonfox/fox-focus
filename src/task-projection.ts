import { addCalendarDays, dublinDateKey, dublinTimeValue, formatDublinDateKey } from "./calendar-time.ts";
import type { TaskCreateActionRow } from "./inbox-client.ts";
import { isTask, type Area, type Task, type TaskState } from "./model.ts";
import type { ActionRow, ReminderRow, TaskPlanRow, TaskRow } from "./row-model.ts";
import { localTaskArea } from "./workspace-rules.ts";

export function deadlineDateLabel(deadlineDate: string, today: string): string {
  if (deadlineDate === today) return "Today";
  if (deadlineDate === addCalendarDays(today, 1)) return "Tomorrow";
  return formatDublinDateKey(deadlineDate, { day: "numeric", month: "short" });
}

export function providerDue(dueOn: string | null, today: string): { due: string; dueOn: string | null } {
  return { due: dueOn ? deadlineDateLabel(dueOn, today) : "No deadline", dueOn };
}

function plannedSchedule(plan: TaskPlanRow | undefined): { scheduledDate: string | undefined; scheduledTime: string | null } {
  const instant = plan?.plannedAt ? new Date(plan.plannedAt) : null;
  if (!plan?.plannedAt || !instant || Number.isNaN(instant.getTime())) {
    return { scheduledDate: plan?.plannedOn ?? undefined, scheduledTime: null };
  }
  return { scheduledDate: dublinDateKey(instant), scheduledTime: dublinTimeValue(plan.plannedAt) };
}

export function rowTaskProjection(
  row: TaskRow,
  plan: TaskPlanRow | undefined,
  legacyTask: Task | undefined,
  area: Area,
  today: string,
  createAction?: TaskCreateActionRow,
): Task | null {
  if (row.binding.kind === "legacy") {
    const sourceTask = isTask(row.binding.source) ? row.binding.source : legacyTask;
    if (!sourceTask) return null;
    const { scheduledDate, scheduledTime } = plannedSchedule(plan);
    return {
      ...sourceTask,
      area: localTaskArea(sourceTask),
      priority: plan?.priority ?? sourceTask.priority,
      duration: plan?.estimateMinutes ? `${plan.estimateMinutes} min` : sourceTask.duration,
      state: sourceTask.completed ? "done" : plan?.waiting ? "waiting" : scheduledDate ? "scheduled" : "up-next",
      scheduledTime,
      scheduledDate,
      deadlineDate: plan?.deadlineOn ?? undefined,
      linkedEventId: undefined,
    };
  }
  if (!row.observed && row.binding.kind === "pending" && createAction) {
    const { scheduledDate, scheduledTime } = plannedSchedule(plan);
    return {
      id: row.id,
      title: createAction.payload.title,
      area,
      state: plan?.waiting ? "waiting" : scheduledDate ? "scheduled" : "up-next",
      duration: plan?.estimateMinutes ? `${plan.estimateMinutes} min` : "30 min",
      ...providerDue(createAction.payload.doOn, today),
      priority: plan?.priority ?? "medium",
      completed: false,
      scheduledTime,
      ...(scheduledDate ? { scheduledDate } : {}),
      origin: row.originInboxId ? "inbox" : "manual",
      source: createAction.payload.kind === "task-create" && createAction.payload.provider === "todoist" ? "Todoist · pending" : "Google Tasks · pending",
      createdAt: row.createdAt,
      ...(plan?.deadlineOn ? { deadlineDate: plan.deadlineOn } : {}),
    };
  }
  // a task deleted at its provider keeps its row and plan, but it is no longer open work
  if (row.unavailableAt && row.observed?.status !== "completed") return null;
  if (!row.observed) return legacyTask ? { ...legacyTask, area: localTaskArea(legacyTask) } : null;

  const completed = row.observed.status === "completed";
  const { scheduledDate, scheduledTime } = plannedSchedule(plan);
  const state: TaskState = completed
    ? "done"
    : plan?.waiting
      ? "waiting"
      : scheduledDate
        ? "scheduled"
        : "up-next";

  return {
    id: row.id,
    title: row.observed.title,
    area,
    state,
    duration: plan?.estimateMinutes ? `${plan.estimateMinutes} min` : legacyTask?.duration ?? "30 min",
    ...providerDue(row.observed.doOn, today),
    priority: plan?.priority ?? legacyTask?.priority ?? "medium",
    completed,
    scheduledTime,
    ...(scheduledDate ? { scheduledDate } : {}),
    origin: legacyTask?.origin ?? (row.originInboxId ? "inbox" : "migration"),
    source: legacyTask?.source ?? (row.binding.kind === "todoist" ? "Todoist" : "Google Tasks"),
    createdAt: row.createdAt,
    ...(plan?.deadlineOn ? { deadlineDate: plan.deadlineOn } : {}),
    ...(row.observed.completedAt ? { completedAt: row.observed.completedAt } : {}),
    ...(legacyTask?.externalLinks ? { externalLinks: legacyTask.externalLinks } : {}),
  };
}

export function taskReminderTitle(task: TaskRow | null | undefined, createAction: ActionRow | null | undefined): string {
  const legacyTitle = task?.binding.kind === "legacy" ? task.binding.source.title : null;
  return task?.observed?.title ??
    (createAction?.payload.kind === "task-create" ? createAction.payload.title : null) ??
    (typeof legacyTitle === "string" ? legacyTitle : null) ??
    "Task reminder";
}

// the reminder row stays scheduled, so reopening or restoring the task brings its reminder back
export function closedTaskReminderIds(reminders: readonly ReminderRow[], tasks: readonly TaskRow[]): Set<string> {
  const closed = new Set(tasks.filter((task) => task.unavailableAt !== null || task.observed?.status === "completed" ||
    (task.binding.kind === "legacy" && task.binding.source.completed === true)).map((task) => task.id));
  return new Set(reminders.filter(({ target }) => target.kind === "task" && closed.has(target.id)).map(({ id }) => id));
}
