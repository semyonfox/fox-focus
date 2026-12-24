import { dublinDateKey, dublinTimeValue } from "./calendar-time.ts";
import type { HermesTask } from "./hermes-model.ts";
import { areaForList, type ImportedRecord } from "./integration-model.ts";
import { hermesDueOn, type Area, type Task, type TaskFilter, type TaskSort, type TaskState } from "./model.ts";
import { providerDue } from "./task-projection.ts";
import { legacyDeadlineDate } from "./workspace-format.ts";
import { isUniversityWork } from "./workspace-rules.ts";

export function taskFilterLabel(filter: TaskFilter): string {
  if (filter === "open") return "Open";
  if (filter === "due-today") return "Due today";
  if (filter === "planned") return "Planned";
  if (filter === "waiting") return "Waiting";
  if (filter === "done") return "Done";
  return "All";
}

export function taskSortLabel(sort: TaskSort): string {
  return sort === "created" ? "Created newest" : "Due first";
}

export const allTaskSources = "__all_task_sources__";
export const localTaskSource = "__local_task_source__";
export const hermesTaskSource = "__hermes_task_source__";
export const googleTaskSource = "__google_task_source__";
export const microsoftTaskSource = "__microsoft_task_source__";
export const todoistTaskSource = "__todoist_task_source__";
export const linearTaskSource = "__linear_task_source__";
export const providerTaskSources: string[] = [googleTaskSource, microsoftTaskSource, todoistTaskSource, linearTaskSource];
export const taskSources = [allTaskSources, localTaskSource, hermesTaskSource, googleTaskSource, microsoftTaskSource, todoistTaskSource, linearTaskSource] as const;
export const allTaskCategories = "__all_task_categories__";
export const unclassifiedTaskCategory = "__unclassified_task_category__";

export type TaskSource = (typeof taskSources)[number];
export type TaskCategory = typeof allTaskCategories | typeof unclassifiedTaskCategory | Area;

export function providerTaskSource(provider: ImportedRecord["provider"]): TaskSource {
  const sources = { google: googleTaskSource, microsoft: microsoftTaskSource, todoist: todoistTaskSource, linear: linearTaskSource } as const;
  return sources[provider];
}

export function hermesTaskArea(task: HermesTask, listAreas: Record<string, Area> | undefined): Area {
  if (task.annotationUpdatedAt) return task.area;
  if (isUniversityWork(task.source, task.title, task.sourceContainerName)) return "University";
  if (task.sourceMatchUnique && task.sourceProvider && task.sourceContainerId && task.sourceContainerName) {
    return areaForList(listAreas, task.sourceProvider, task.sourceContainerId, task.sourceContainerName);
  }
  return task.area;
}

// older rows hold "Tomorrow" or "Friday", which only mean something on the day they were saved
export function hermesDeadline(task: HermesTask): string | null {
  if (!task.annotationUpdatedAt) return null;
  const savedOn = dublinDateKey(new Date(task.annotationUpdatedAt));
  return hermesDueOn(task.due, savedOn) ?? (legacyDeadlineDate(task.due, savedOn) || null);
}

export function hermesTaskProjection(task: HermesTask, today: string, effectiveArea = task.area): Task {
  const completed = task.status === "done";
  const deadline = hermesDeadline(task);
  const scheduledTime = task.scheduledAt ? dublinTimeValue(task.scheduledAt) : null;
  const state: TaskState = completed
    ? "done"
    : task.scheduledAt
      ? "scheduled"
      : task.status === "blocked" || task.localState === "waiting"
        ? "waiting"
        : "up-next";
  return {
    id: `hermes:${task.id}`,
    title: task.title,
    area: effectiveArea,
    state,
    duration: task.duration,
    ...(deadline || task.due === "No deadline" ? providerDue(deadline ?? task.sourceDueOn, today) : { due: task.due }),
    priority: task.priority >= 4 ? "high" : task.priority >= 2 ? "medium" : "low",
    completed,
    scheduledTime,
    ...(task.scheduledAt ? { scheduledDate: dublinDateKey(new Date(task.scheduledAt)) } : {}),
    origin: "manual",
    source: `Hermes · ${task.source}`,
    createdAt: task.createdAt,
  };
}
