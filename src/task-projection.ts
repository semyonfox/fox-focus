import { addCalendarDays, dublinDateKey, dublinTimeValue, formatDublinDateKey } from "./calendar-time.ts";
import type { TaskCreateActionRow } from "./inbox-client.ts";
import { isTask, type Area, type Task, type TaskState } from "./model.ts";
import type { TaskPlanRow, TaskRow } from "./row-model.ts";
import { localTaskArea } from "./workspace-rules.ts";

export function deadlineDateLabel(deadlineDate: string, today: string): string {
  if (deadlineDate === today) return "Today";
  if (deadlineDate === addCalendarDays(today, 1)) return "Tomorrow";
  return formatDublinDateKey(deadlineDate, { day: "numeric", month: "short" });
}

export function providerDue(dueOn: string | null, today: string): { due: string; dueOn: string | null } {
  return { due: dueOn ? deadlineDateLabel(dueOn, today) : "No deadline", dueOn };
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
    const plannedInstant = plan?.plannedAt ? new Date(plan.plannedAt) : null;
    const plannedAtIsValid = plannedInstant !== null && !Number.isNaN(plannedInstant.getTime());
    const scheduledDate = plannedAtIsValid
      ? dublinDateKey(plannedInstant)
      : plan?.plannedOn ?? undefined;
    const scheduledTime = plannedAtIsValid && plan?.plannedAt ? dublinTimeValue(plan.plannedAt) : null;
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
    const plannedInstant = plan?.plannedAt ? new Date(plan.plannedAt) : null;
    const plannedAtIsValid = plannedInstant !== null && !Number.isNaN(plannedInstant.getTime());
    const scheduledDate = plannedAtIsValid ? dublinDateKey(plannedInstant) : plan?.plannedOn ?? undefined;
    const scheduledTime = plannedAtIsValid && plan?.plannedAt ? dublinTimeValue(plan.plannedAt) : null;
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
      source: "Google Tasks · pending",
      createdAt: row.createdAt,
      ...(plan?.deadlineOn ? { deadlineDate: plan.deadlineOn } : {}),
    };
  }
  if (!row.observed) return legacyTask ? { ...legacyTask, area: localTaskArea(legacyTask) } : null;

  const completed = row.observed.status === "completed";
  const plannedInstant = plan?.plannedAt ? new Date(plan.plannedAt) : null;
  const plannedAtIsValid = plannedInstant !== null && !Number.isNaN(plannedInstant.getTime());
  const scheduledDate = plannedAtIsValid
    ? dublinDateKey(plannedInstant)
    : plan?.plannedOn ?? undefined;
  const scheduledTime = plannedAtIsValid && plan?.plannedAt ? dublinTimeValue(plan.plannedAt) : null;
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
