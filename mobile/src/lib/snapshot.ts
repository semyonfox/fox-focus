import { areas, isOneOf, isRecord, isTask, isTimelineEvent, type Area } from "@shared/model";
import {
  isBriefingRow,
  type ActionRow,
  type AssistantInfo,
  type DraftRevision,
  type InboxItemRow,
  type Job,
  type JobUpdate,
  type ReminderRow,
  type ReplyEnvelope,
  type TaskPlanRow,
  type TaskRow,
} from "@shared/row-model";
import type { CalendarSource, Rows } from "./api";
import type { TaskDestination } from "@shared/inbox-client";

const secretKeys = new Set([
  "password", "secret", "accesstoken", "refreshtoken", "authorization", "apikey", "api_key", "clientsecret", "client_secret",
]);
const snapshotLimit = 2_000_000;

export function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

export function cacheKey(connection: { baseUrl: string; username: string }): string {
  return fnv1a64(`${normalizeBaseUrl(connection.baseUrl)}\n${connection.username}`);
}

function fnv1a64(text: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  for (const char of text) {
    hash ^= BigInt(char.codePointAt(0) ?? 0);
    hash = BigInt.asUintN(64, hash * prime);
  }
  return hash.toString(16).padStart(16, "0");
}

export function stripSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSecrets);
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    if (secretKeys.has(key.toLowerCase())) continue;
    out[key] = stripSecrets(item);
  }
  return out;
}

export type CachedWorkspace = {
  savedAt: string;
  rows: Rows;
  calendar: CalendarSource;
};

export function serializeSnapshot(input: { cacheKey: string; savedAt: string; rows: unknown; calendar: unknown }): string {
  return JSON.stringify({
    version: 1,
    cacheKey: input.cacheKey,
    savedAt: input.savedAt,
    rows: stripSecrets(input.rows),
    calendar: stripSecrets(input.calendar),
  });
}

export function parseSnapshot(raw: string, expectedKey: string): CachedWorkspace | null {
  if (raw.length === 0 || raw.length > snapshotLimit) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const clean = stripSecrets(parsed);
  if (!isRecord(clean) || clean.version !== 1 || clean.cacheKey !== expectedKey || typeof clean.savedAt !== "string") return null;
  const rows = readRows(clean.rows);
  if (!rows) return null;
  return { savedAt: clean.savedAt, rows, calendar: readCalendar(clean.calendar) };
}

function keep<T>(value: unknown, item: (value: unknown) => value is T): T[] | null {
  if (!Array.isArray(value)) return null;
  const out: T[] = [];
  for (const entry of value) if (item(entry)) out.push(entry);
  return out;
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isBinding(value: unknown): value is TaskRow["binding"] {
  if (!isRecord(value)) return false;
  if (value.kind === "legacy") return isRecord(value.source);
  if (value.kind === "pending") {
    return isRecord(value.destination) && typeof value.destination.accountId === "string" &&
      typeof value.destination.listId === "string" && typeof value.createActionId === "string";
  }
  if (value.kind === "google" || value.kind === "todoist") {
    return isRecord(value.ref) && typeof value.ref.accountId === "string" &&
      typeof value.ref.listId === "string" && typeof value.ref.externalId === "string";
  }
  return false;
}

function isObserved(value: unknown): value is NonNullable<TaskRow["observed"]> {
  return isRecord(value) && typeof value.title === "string" && (value.status === "open" || value.status === "completed") &&
    isStringOrNull(value.completedAt) && isStringOrNull(value.doOn) && isStringOrNull(value.notes) &&
    isStringOrNull(value.parentId) && isStringOrNull(value.position) && isStringOrNull(value.sourceUrl) &&
    isStringOrNull(value.etag) && typeof value.observedAt === "string" && typeof value.completionWritable === "boolean";
}

function isTaskRow(value: unknown): value is TaskRow {
  return isRecord(value) && typeof value.id === "string" && typeof value.version === "number" && isBinding(value.binding) &&
    (value.observed === null || isObserved(value.observed)) && isStringOrNull(value.unavailableAt) &&
    typeof value.intentVersion === "number" && isStringOrNull(value.originInboxId) &&
    typeof value.createdAt === "string" && typeof value.updatedAt === "string";
}

function isPlan(value: unknown): value is TaskPlanRow {
  return isRecord(value) && typeof value.taskId === "string" && typeof value.version === "number" &&
    (value.priority === "high" || value.priority === "medium" || value.priority === "low") &&
    typeof value.waiting === "boolean" && isStringOrNull(value.deadlineOn) && isStringOrNull(value.plannedOn) &&
    isStringOrNull(value.plannedAt) && (value.estimateMinutes === null || typeof value.estimateMinutes === "number") &&
    typeof value.createdAt === "string" && typeof value.updatedAt === "string";
}

function isInboxSource(value: unknown): value is InboxItemRow["source"] {
  if (!isRecord(value)) return false;
  if (value.kind === "email") {
    return typeof value.accountId === "string" && typeof value.messageId === "string" && typeof value.threadId === "string";
  }
  if (value.kind === "hermes" || value.kind === "capture") return typeof value.reference === "string";
  return false;
}

function isInboxItem(value: unknown): value is InboxItemRow {
  return isRecord(value) && typeof value.id === "string" && typeof value.version === "number" && isInboxSource(value.source) &&
    typeof value.title === "string" && typeof value.summary === "string" &&
    (value.state === "open" || value.state === "waiting" || value.state === "resolved") &&
    (value.outcome === null || value.outcome === "sent" || value.outcome === "task" || value.outcome === "dismissed" || value.outcome === "noise" || value.outcome === "read") &&
    isStringOrNull(value.taskId) && isStringOrNull(value.currentDraftId) && typeof value.likelyNoise === "boolean" &&
    isStringOrNull(value.snoozedUntil) && typeof value.createdAt === "string" && typeof value.updatedAt === "string";
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === "string");
}

function isReply(value: unknown): value is ReplyEnvelope {
  return isRecord(value) && typeof value.accountId === "string" && typeof value.threadId === "string" &&
    typeof value.replyToMessageId === "string" && typeof value.inReplyTo === "string" && isStringList(value.references) &&
    typeof value.from === "string" && isStringList(value.to) && isStringList(value.cc) && isStringList(value.bcc) &&
    typeof value.subject === "string" && typeof value.bodyText === "string";
}

function isDraft(value: unknown): value is DraftRevision {
  return isRecord(value) && typeof value.id === "string" && typeof value.inboxId === "string" &&
    typeof value.revision === "number" && (value.author === "owner" || value.author === "hermes") &&
    isReply(value.reply) && typeof value.createdAt === "string";
}

const actionStates = new Set(["queued", "running", "succeeded", "failed", "conflict", "unknown", "superseded", "cancelled"]);

function isAction(value: unknown): value is ActionRow {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.version !== "number") return false;
  if (typeof value.operationKey !== "string" || typeof value.requestHash !== "string") return false;
  if (!isRecord(value.approval) || value.approval.actor !== "owner" || typeof value.approval.at !== "string" || typeof value.approval.previewText !== "string") return false;
  if (typeof value.state !== "string" || !actionStates.has(value.state)) return false;
  if (typeof value.attemptCount !== "number" || isStringOrNull(value.nextAttemptAt) === false) return false;
  if (isStringOrNull(value.claimId) === false || isStringOrNull(value.leaseUntil) === false || isStringOrNull(value.error) === false) return false;
  if (value.receipt !== null && !isRecord(value.receipt)) return false;
  if (typeof value.createdAt !== "string" || typeof value.updatedAt !== "string" || !isRecord(value.payload)) return false;
  const { payload } = value;
  if (payload.kind === "task-create") return typeof payload.taskId === "string" && typeof payload.title === "string";
  if (payload.kind === "task-status") return typeof payload.taskId === "string";
  if (payload.kind === "email-send") return typeof payload.inboxId === "string" && typeof payload.draftId === "string";
  if (payload.kind === "task-migration") return typeof payload.taskId === "string" && typeof payload.title === "string";
  return false;
}

function isJob(value: unknown): value is Job {
  return isRecord(value) && typeof value.id === "string" && typeof value.version === "number" &&
    typeof value.title === "string" && typeof value.instruction === "string" && isStringOrNull(value.taskId) &&
    isStringOrNull(value.inboxId) && (value.assistant === "hermes" || value.assistant === "fox") &&
    (value.state === "queued" || value.state === "working" || value.state === "needs_you" || value.state === "review" || value.state === "settled") &&
    (value.outcome === null || value.outcome === "accepted" || value.outcome === "dropped") && isStringOrNull(value.question) &&
    (value.prompt === null || isRecord(value.prompt)) &&
    (value.resultKind === null || value.resultKind === "complete" || value.resultKind === "failed") &&
    isStringOrNull(value.resultNote) && isStringOrNull(value.claimId) && isStringOrNull(value.leaseUntil) &&
    isStringOrNull(value.snoozedUntil) && isStringOrNull(value.snoozedAt) && isStringOrNull(value.attentionAt) &&
    typeof value.createdAt === "string" && typeof value.updatedAt === "string";
}

function isJobUpdate(value: unknown): value is JobUpdate {
  return isRecord(value) && typeof value.seq === "number" && typeof value.jobId === "string" &&
    (value.author === "hermes" || value.author === "owner") && typeof value.kind === "string" &&
    typeof value.text === "string" && isStringOrNull(value.url) && typeof value.at === "string";
}

function isReminder(value: unknown): value is ReminderRow {
  return isRecord(value) && typeof value.id === "string" && typeof value.version === "number" &&
    isRecord(value.target) && (value.target.kind === "task" || value.target.kind === "local-event") &&
    typeof value.target.id === "string" && typeof value.fireAt === "string" &&
    (value.state === "scheduled" || value.state === "fired" || value.state === "cancelled") &&
    typeof value.createdAt === "string" && typeof value.updatedAt === "string";
}

function isDestination(value: unknown): value is TaskDestination {
  return isRecord(value) && typeof value.accountId === "string" && typeof value.listId === "string" &&
    typeof value.listName === "string" && isOneOf(value.area, areas) &&
    typeof value.isFallback === "boolean" && typeof value.explicitMapping === "boolean";
}

function isAssistant(value: unknown): value is AssistantInfo {
  return isRecord(value) && (value.id === "hermes" || value.id === "fox") && typeof value.name === "string" &&
    typeof value.role === "string" && (value.engine === "claude" || value.engine === "hermes") &&
    typeof value.available === "boolean";
}

const providers = ["google", "microsoft", "todoist", "linear"] as const;

function isImportedRecord(value: unknown): value is CalendarSource["records"][number] {
  return isRecord(value) && typeof value.id === "number" && isOneOf(value.provider, providers) &&
    isStringOrNull(value.connectionId) && (value.kind === "calendar_event" || value.kind === "task") &&
    typeof value.containerId === "string" && typeof value.containerName === "string" &&
    typeof value.externalId === "string" && typeof value.title === "string" && isStringOrNull(value.status) &&
    isStringOrNull(value.startsAt) && isStringOrNull(value.endsAt) && isStringOrNull(value.startsOn) &&
    isStringOrNull(value.endsOn) && isStringOrNull(value.dueOn) && typeof value.allDay === "boolean" &&
    isStringOrNull(value.adoptedTaskId);
}

function readListNames(value: unknown): Record<string, string> | null {
  if (!isRecord(value)) return null;
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== "string") return null;
    out[key] = item;
  }
  return out;
}

function readRows(value: unknown): Rows | null {
  if (!isRecord(value)) return null;
  const tasks = keep(value.tasks, isTaskRow);
  const taskPlans = keep(value.taskPlans, isPlan);
  const inbox = keep(value.inbox, isInboxItem);
  const drafts = keep(value.drafts, isDraft);
  const jobs = keep(value.jobs, isJob);
  const jobUpdates = keep(value.jobUpdates, isJobUpdate);
  const actions = keep(value.actions, isAction);
  const reminders = keep(value.reminders, isReminder);
  const briefings = keep(value.briefings, isBriefingRow);
  const destinations = keep(value.destinations, isDestination);
  const taskRecords = keep(value.taskRecords, isImportedRecord);
  const failedScopes = keep(value.failedScopes, (item): item is string => typeof item === "string");
  const listNames = readListNames(value.listNames);
  const capabilities = isRecord(value.capabilities) ? value.capabilities : null;
  const assistants = capabilities ? keep(capabilities.assistants, isAssistant) : null;
  if (!tasks || !taskPlans || !inbox || !drafts || !jobs || !jobUpdates || !actions || !reminders || !briefings) return null;
  if (!destinations || !taskRecords || !failedScopes || !listNames || !assistants || !capabilities) return null;
  if (typeof capabilities.emailSendEnabled !== "boolean") return null;
  return {
    tasks, taskPlans, inbox, drafts, jobs, jobUpdates, actions, reminders, briefings, destinations, taskRecords, failedScopes, listNames,
    capabilities: { emailSendEnabled: capabilities.emailSendEnabled, assistants },
  };
}

function readListAreas(value: unknown): Record<string, Area> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, Area> = {};
  for (const [key, area] of Object.entries(value)) {
    if (!isOneOf(area, areas)) continue;
    out[key] = area;
  }
  return out;
}

function readCalendar(value: unknown): CalendarSource {
  const empty: CalendarSource = { events: [], legacyTasks: [], listAreas: undefined, records: [], failed: false };
  if (!isRecord(value)) return empty;
  return {
    events: keep(value.events, isTimelineEvent) ?? [],
    legacyTasks: keep(value.legacyTasks, isTask) ?? [],
    listAreas: readListAreas(value.listAreas),
    records: keep(value.records, isImportedRecord) ?? [],
    failed: value.failed === true,
  };
}
