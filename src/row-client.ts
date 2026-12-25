import { apiFetch } from "./api-transport.ts";
import { isDateKey } from "./calendar-time.ts";
import { isOneOf, isRecord, priorities } from "./model.ts";
import { isNullableUtcInstant, isUtcInstant, type ActionRow, type TaskPlanRow, type TaskRow, type TaskStatusPayload } from "./row-model.ts";

export type TaskStatusActionRow = ActionRow & { payload: TaskStatusPayload };

export type TaskRowsSnapshot = {
  tasks: TaskRow[];
  taskPlans: TaskPlanRow[];
  actions: TaskStatusActionRow[];
};

type TaskConflictSnapshot = {
  title: string;
  notes: string | null;
  state: "open" | "completed";
  completedAt: string | null;
  dueOn: string | null;
  parentId: string | null;
  position: string | null;
  sourceUrl: string | null;
  version: string | null;
  updatedAt: string | null;
  completionWritable: boolean;
};

const ACTION_STATES = new Set(["queued", "running", "succeeded", "failed", "conflict", "unknown", "superseded", "cancelled"]);

export function isPositiveVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

export function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

export function isTaskBinding(value: unknown): value is TaskRow["binding"] {
  if (!isRecord(value)) return false;
  if (value.kind === "legacy") return isRecord(value.source);
  if (value.kind === "pending") {
    return isRecord(value.destination) && typeof value.destination.accountId === "string" &&
      typeof value.destination.listId === "string" && typeof value.createActionId === "string";
  }
  return (value.kind === "google" || value.kind === "todoist") && isRecord(value.ref) && typeof value.ref.accountId === "string" &&
    typeof value.ref.listId === "string" && typeof value.ref.externalId === "string";
}

function isObservedTask(value: unknown): value is NonNullable<TaskRow["observed"]> {
  return isRecord(value) && typeof value.title === "string" && isNullableString(value.notes) &&
    (value.status === "open" || value.status === "completed") && isNullableUtcInstant(value.completedAt) &&
    (value.doOn === null || isDateKey(value.doOn)) && isNullableString(value.parentId) &&
    isNullableString(value.position) && isNullableString(value.sourceUrl) && isNullableString(value.etag) &&
    isUtcInstant(value.observedAt) && typeof value.completionWritable === "boolean";
}

export function isTaskRow(value: unknown): value is TaskRow {
  return isRecord(value) && typeof value.id === "string" && isPositiveVersion(value.version) &&
    isTaskBinding(value.binding) && (value.observed === null || isObservedTask(value.observed)) &&
    isNullableUtcInstant(value.unavailableAt) && typeof value.intentVersion === "number" &&
    Number.isSafeInteger(value.intentVersion) && value.intentVersion >= 0 &&
    isNullableString(value.originInboxId) && isUtcInstant(value.createdAt) && isUtcInstant(value.updatedAt);
}

export function isTaskPlanRow(value: unknown): value is TaskPlanRow {
  return isRecord(value) && typeof value.taskId === "string" && isPositiveVersion(value.version) &&
    isOneOf(value.priority, priorities) && typeof value.waiting === "boolean" &&
    (value.deadlineOn === null || isDateKey(value.deadlineOn)) &&
    (value.plannedOn === null || isDateKey(value.plannedOn)) && isNullableUtcInstant(value.plannedAt) &&
    (value.estimateMinutes === null || (
      typeof value.estimateMinutes === "number" && Number.isSafeInteger(value.estimateMinutes) &&
      value.estimateMinutes >= 1 && value.estimateMinutes <= 24 * 60
    )) && isUtcInstant(value.createdAt) && isUtcInstant(value.updatedAt);
}

export function isTaskStatusActionRow(value: unknown): value is TaskStatusActionRow {
  if (!isRecord(value) || !isPositiveVersion(value.version) || typeof value.id !== "string" ||
    !isRecord(value.payload) || value.payload.kind !== "task-status" || typeof value.payload.taskId !== "string" ||
    (value.payload.provider !== undefined && value.payload.provider !== "todoist") ||
    !isRecord(value.payload.target) || typeof value.payload.target.accountId !== "string" ||
    typeof value.payload.target.listId !== "string" || typeof value.payload.target.externalId !== "string" ||
    !isPositiveVersion(value.payload.expectedTaskVersion) || typeof value.payload.intentVersion !== "number" ||
    !Number.isSafeInteger(value.payload.intentVersion) || value.payload.intentVersion < 1 ||
    !isNullableString(value.payload.expectedEtag) ||
    (value.payload.before !== "open" && value.payload.before !== "completed") ||
    (value.payload.after !== "open" && value.payload.after !== "completed")) return false;
  return typeof value.state === "string" && ACTION_STATES.has(value.state) &&
    typeof value.operationKey === "string" && typeof value.requestHash === "string" &&
    isRecord(value.approval) && value.approval.actor === "owner" && isUtcInstant(value.approval.at) &&
    typeof value.approval.previewText === "string" && typeof value.attemptCount === "number" &&
    Number.isSafeInteger(value.attemptCount) && value.attemptCount >= 0 && isNullableUtcInstant(value.nextAttemptAt) &&
    isNullableString(value.claimId) && isNullableUtcInstant(value.leaseUntil) &&
    (value.receipt === null || isRecord(value.receipt)) && isNullableString(value.error) &&
    isUtcInstant(value.createdAt) && isUtcInstant(value.updatedAt);
}

function isTaskConflictSnapshot(value: unknown): value is TaskConflictSnapshot {
  return isRecord(value) && typeof value.title === "string" && isNullableString(value.notes) &&
    (value.state === "open" || value.state === "completed") && isNullableUtcInstant(value.completedAt) &&
    (value.dueOn === null || isDateKey(value.dueOn)) && isNullableString(value.parentId) &&
    isNullableString(value.position) && isNullableString(value.sourceUrl) && isNullableString(value.version) &&
    isNullableUtcInstant(value.updatedAt) && typeof value.completionWritable === "boolean";
}

export function taskConflictFromAction(action: TaskStatusActionRow): TaskConflictSnapshot | null {
  if (action.state !== "conflict" || !isRecord(action.receipt)) return null;
  return isTaskConflictSnapshot(action.receipt.conflict) ? action.receipt.conflict : null;
}

// rows arrive as parsed JSON, so structural equality is enough to spot an unchanged row
function jsonEqual(first: unknown, second: unknown): boolean {
  if (first === second) return true;
  if (Array.isArray(first)) {
    return Array.isArray(second) && first.length === second.length && first.every((item, index) => jsonEqual(item, second[index]));
  }
  if (!isRecord(first) || !isRecord(second)) return false;
  const keys = Object.keys(first);
  return keys.length === Object.keys(second).length &&
    keys.every((key) => Object.hasOwn(second, key) && jsonEqual(first[key], second[key]));
}

// an unchanged poll returns the current array and rows, so React has nothing new to render
function mergeKeyed<T>(
  current: T[],
  incoming: T[],
  key: (row: T) => string,
  replaces: (row: T, existing: T) => boolean,
  compare: (first: T, second: T) => number,
): T[] {
  if (incoming.length === current.length) {
    let identical = true;
    for (let i = 0; i < incoming.length; i += 1) {
      const inc = incoming[i]!;
      const cur = current[i]!;
      if (key(inc) !== key(cur) || (replaces(inc, cur) && !jsonEqual(inc, cur))) {
        identical = false;
        break;
      }
    }
    if (identical) return current;
  }
  const merged = new Map(current.map((row) => [key(row), row]));
  for (const row of incoming) {
    const id = key(row);
    const existing = merged.get(id);
    if (existing === undefined || (replaces(row, existing) && !jsonEqual(row, existing))) merged.set(id, row);
  }
  const next = [...merged.values()].sort(compare);
  return next.length === current.length && next.every((row, index) => row === current[index]) ? current : next;
}

export function mergeVersioned<T extends { version: number }>(
  current: T[],
  incoming: T[],
  key: (row: T) => string,
  compare: (first: T, second: T) => number,
): T[] {
  return mergeKeyed(current, incoming, key, (row, existing) => row.version >= existing.version, compare);
}

export function mergeLatest<T>(
  current: T[],
  incoming: T[],
  key: (row: T) => string,
  compare: (first: T, second: T) => number,
): T[] {
  return mergeKeyed(current, incoming, key, () => true, compare);
}

export function keepEqual<T>(current: T, incoming: T): T {
  return jsonEqual(current, incoming) ? current : incoming;
}

const compareAscii = (first: string, second: string) => (first < second ? -1 : first > second ? 1 : 0);

export function mergeTaskRows(current: TaskRowsSnapshot | null, incoming: TaskRowsSnapshot): TaskRowsSnapshot {
  if (!current) return incoming;
  const next: TaskRowsSnapshot = {
    tasks: mergeVersioned(current.tasks, incoming.tasks, (task) => task.id,
      (first, second) => compareAscii(second.createdAt, first.createdAt) || compareAscii(first.id, second.id)),
    taskPlans: mergeVersioned(current.taskPlans, incoming.taskPlans, (plan) => plan.taskId,
      (first, second) => compareAscii(first.taskId, second.taskId)),
    actions: mergeVersioned(current.actions, incoming.actions, (action) => action.id,
      (first, second) => compareAscii(first.createdAt, second.createdAt) || compareAscii(first.id, second.id)),
  };
  return next.tasks === current.tasks && next.taskPlans === current.taskPlans && next.actions === current.actions
    ? current
    : next;
}

export function parseTaskRows(value: unknown): TaskRowsSnapshot {
  if (!isRecord(value) || !Array.isArray(value.tasks) || !value.tasks.every(isTaskRow) ||
    !Array.isArray(value.taskPlans) || !value.taskPlans.every(isTaskPlanRow) || !Array.isArray(value.actions)) {
    throw new Error("Could not load task rows");
  }
  return {
    tasks: value.tasks,
    taskPlans: value.taskPlans,
    actions: value.actions.filter(isTaskStatusActionRow),
  };
}

type TaskPlanInput = Pick<TaskPlanRow, "priority" | "waiting" | "deadlineOn" | "plannedOn" | "plannedAt" | "estimateMinutes"> & {
  version: number;
};

export type RowResponse = { ok: boolean; status: number; value: unknown };

async function sendRow(path: string, method: "POST" | "PUT", body: unknown): Promise<RowResponse> {
  const response = await apiFetch(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  let value: unknown = null;
  try { value = await response.json(); } catch {}
  return { ok: response.ok, status: response.status, value };
}

// the caller merges value.task or value.current either way, so the response is returned rather than thrown
export function requestTaskStatus(taskId: string, version: number, state: "open" | "completed"): Promise<RowResponse> {
  return sendRow(`/api/v1/tasks/${encodeURIComponent(taskId)}/status`, "POST", { version, state });
}

export function requestTaskPlan(taskId: string, plan: TaskPlanInput): Promise<RowResponse> {
  return sendRow(`/api/v1/tasks/${encodeURIComponent(taskId)}/plan`, "PUT", plan);
}

export const ROWS_NOT_MODIFIED = Symbol("rows-not-modified");

export async function loadRows(signal?: AbortSignal): Promise<unknown> {
  const response = await apiFetch("/api/v1/rows", { cache: "no-store", signal });
  const value: unknown = await response.json();
  if (!response.ok) throw new Error("Could not load rows");
  return value;
}

export async function loadRowsIfModified(etagRef: { current: string | null }, signal?: AbortSignal): Promise<unknown> {
  const headers = etagRef.current ? { "If-None-Match": etagRef.current } : undefined;
  const response = await apiFetch("/api/v1/rows", { cache: "no-store", signal, ...(headers ? { headers } : {}) });
  if (response.status === 304) return ROWS_NOT_MODIFIED;
  const value: unknown = await response.json();
  if (!response.ok) throw new Error("Could not load rows");
  const nextEtag = response.headers.get("ETag");
  if (nextEtag) etagRef.current = nextEtag;
  return value;
}
