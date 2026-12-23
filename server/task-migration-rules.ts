import { createHash } from 'node:crypto';
import type { HermesTask } from '../src/hermes-model.ts';
import { toUtcInstant } from '../src/instant.ts';
import { hermesDueOn, type Area, type Task, type TaskExternalLink } from '../src/model.ts';
import type { TaskMigrationBlocker, TaskMigrationPlan, TaskMigrationPreviewItem } from '../src/row-model.ts';
import type { GoogleTaskDestinationCatalogue } from './integrations.ts';
import { canonicalHash, canonicalJson } from './row-store.ts';
import type { Store, StoredRecord } from './store.ts';

export function stableSuffix(value: string): string {
  return createHash('sha256').update(value).digest('base64url').slice(0, 32);
}

export function googleLinks(task: Task): TaskExternalLink[] {
  return (task.externalLinks ?? []).filter(link => link.provider === 'google_tasks');
}

export function hermesLinks(task: Task, boardSlug: string): TaskExternalLink[] {
  return (task.externalLinks ?? []).filter(link =>
    link.provider === 'hermes' && link.containerId === boardSlug);
}

export function migrationPlan(taskId: string, store: Store): TaskMigrationPlan | null {
  const plan = store.getTaskPlan(taskId);
  return plan ? {
    priority: plan.priority,
    waiting: plan.waiting,
    deadlineOn: plan.deadlineOn,
    plannedOn: plan.plannedOn,
    plannedAt: plan.plannedAt,
    estimateMinutes: plan.estimateMinutes,
  } : null;
}

export function migrationPlanVersion(taskId: string, store: Store): number | null {
  return store.getTaskPlan(taskId)?.version ?? null;
}

function hermesPriority(priority: number): TaskMigrationPlan['priority'] {
  if (priority >= 4) return 'high';
  if (priority >= 2) return 'medium';
  return 'low';
}

function durationMinutes(value: string): number | null {
  const hours = value.trim().match(/^(\d+(?:\.\d+)?)\s*(?:h|hrs?|hours?)$/i);
  if (hours) {
    const minutes = Math.round(Number(hours[1]) * 60);
    return minutes >= 1 && minutes <= 1_440 ? minutes : null;
  }
  const minutes = value.trim().match(/^(\d+)\s*(?:m|mins?|minutes?)$/i);
  if (!minutes) return null;
  const parsed = Number(minutes[1]);
  return parsed >= 1 && parsed <= 1_440 ? parsed : null;
}

export function planForHermes(task: HermesTask, referenceDate: string): TaskMigrationPlan {
  const dueOn = hermesDueOn(task.due, referenceDate);
  return {
    priority: hermesPriority(task.priority),
    waiting: task.localState === 'waiting',
    deadlineOn: dueOn,
    plannedOn: null,
    plannedAt: toUtcInstant(task.scheduledAt),
    estimateMinutes: durationMinutes(task.duration),
  };
}

function hermesDueConflict(task: HermesTask, referenceDate: string): string | null {
  const due = task.due.trim();
  const lowered = due.toLowerCase();
  if (!due || lowered === 'no deadline' || hermesDueOn(due, referenceDate)) return null;
  if (lowered === 'waiting' && task.localState === 'waiting') return null;
  return `Hermes task ${task.id} has a due label without an exact migration date.`;
}

export function hermesPlanningConflict(task: HermesTask, referenceDate: string): string | null {
  const due = hermesDueConflict(task, referenceDate);
  if (due) return due;
  const duration = task.duration.trim();
  if (duration && duration.toLowerCase() !== 'no estimate' && durationMinutes(duration) === null) {
    return `Hermes task ${task.id} has a duration without an exact minute value.`;
  }
  if (task.scheduledAt !== null && toUtcInstant(task.scheduledAt) === null) {
    return `Hermes task ${task.id} has a scheduled time that is not an offset-bearing instant.`;
  }
  if (task.reminderFireAt !== null && toUtcInstant(task.reminderFireAt) === null) {
    return `Hermes task ${task.id} has a reminder time that is not an offset-bearing instant.`;
  }
  return null;
}

export function defaultPlan(plan: TaskMigrationPlan): boolean {
  return plan.priority === 'medium' && !plan.waiting && plan.deadlineOn === null &&
    plan.plannedOn === null && plan.plannedAt === null && plan.estimateMinutes === null;
}

export function samePlan(first: TaskMigrationPlan, second: TaskMigrationPlan): boolean {
  return canonicalHash(first) === canonicalHash(second);
}

export function destinationForArea(catalogue: GoogleTaskDestinationCatalogue, area: Area) {
  const explicit = catalogue.destinations.filter(destination =>
    destination.fresh && destination.accountId === catalogue.accountId &&
    destination.explicitMapping && destination.area === area);
  if (explicit.length === 1) return explicit[0];
  return catalogue.fallbackListId
    ? catalogue.destinations.find(destination =>
        destination.fresh && destination.accountId === catalogue.accountId &&
        destination.listId === catalogue.fallbackListId) ?? null
    : null;
}

export function freshDestination(
  catalogue: GoogleTaskDestinationCatalogue,
  accountId: string,
  listId: string,
) {
  if (!catalogue.connectionGeneration || catalogue.accountId !== accountId) return null;
  return catalogue.destinations.find(destination =>
    destination.fresh && destination.accountId === accountId && destination.listId === listId) ?? null;
}

export function taskReferences(store: Store): Set<string> {
  const referenced = new Set<string>();
  for (const item of store.listInboxItems()) if (item.taskId) referenced.add(item.taskId);
  for (const job of store.listJobs()) if (job.taskId) referenced.add(job.taskId);
  for (const reminder of store.listReminders()) {
    if (reminder.target.kind === 'task') referenced.add(reminder.target.id);
  }
  return referenced;
}

export function taskRecordStatus(record: StoredRecord): 'open' | 'completed' {
  return record.status === 'completed' ? 'completed' : 'open';
}

export function targetSnapshot(record: StoredRecord): NonNullable<TaskMigrationPreviewItem['targetSnapshot']> {
  return {
    title: record.title,
    status: taskRecordStatus(record),
    doOn: record.dueOn,
    etag: record.sourceVersion,
    observedAt: record.sourceUpdatedAt,
  };
}

export function providerIdentity(accountId: string, listId: string, externalId: string): string {
  return `${accountId}\u0000${listId}\u0000${externalId}`;
}

export function taskMigrationPreviewHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

export function isLegacyAccountIdentity(accountId: string): boolean {
  return accountId.startsWith('legacy:') ||
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(accountId);
}

function approvalText(item: Omit<TaskMigrationPreviewItem, 'approvalText'>): string {
  const source = item.source.kind === 'fox'
    ? `Fox Focus task ${item.source.taskId}`
    : `Hermes task ${item.source.taskId} on ${item.source.boardSlug}`;
  const planning = [
    `Local priority: ${item.plan.priority}`,
    `Local waiting: ${item.plan.waiting}`,
    `Local deadline: ${item.plan.deadlineOn ?? 'none'}`,
    `Local planned date: ${item.plan.plannedOn ?? 'none'}`,
    `Local planned instant: ${item.plan.plannedAt ?? 'none'}`,
    `Local estimate minutes: ${item.plan.estimateMinutes ?? 'none'}`,
    `Reminder: ${item.reminder ? `${item.reminder.id} at ${item.reminder.fireAt}` : 'none'}`,
    ...item.preservedReminders.map(reminder =>
      `Existing reminder unchanged: ${reminder.id} at ${reminder.fireAt} (${reminder.state}, version ${reminder.version})`),
    ...(item.sourceAliases.length
      ? [`Source aliases: ${item.sourceAliases.map(alias =>
          alias.kind === 'hermes' ? `${alias.boardSlug}/${alias.taskId}` : `fox/${alias.taskId}`).join(', ')}`]
      : []),
    ...(item.replacesActionId
      ? [`Resume ${item.resumeMode} from terminal migration action ${item.replacesActionId}.`]
      : []),
  ];
  if (item.operation === 'bind') {
    return [
      `Bind ${source} to Google Tasks account ${item.destination.accountId}, list "${item.destination.listName}" (${item.destination.listId}), task ${item.existingExternalId}.`,
      `Source title: ${item.title}`,
      `Source status: ${item.status}`,
      `Google title: ${item.targetSnapshot?.title ?? ''}`,
      `Google status: ${item.targetSnapshot?.status ?? ''}`,
      `Google due: ${item.targetSnapshot?.doOn ?? 'none'}`,
      `Google ETag: ${item.targetSnapshot?.etag ?? 'none'}`,
      `Keep local planning on Fox Focus task ${item.localTaskId}.`,
      ...planning,
    ].join('\n');
  }
  return [
    `Create ${source} in Google Tasks account ${item.destination.accountId}, list "${item.destination.listName}" (${item.destination.listId}).`,
    `Source title: ${item.title}`,
    `Source status: ${item.status}`,
    `Google title: ${item.outgoing?.title ?? ''}`,
    `Google status: ${item.completeAfterCreate ? 'completed after verified creation' : 'open'}`,
    `Google notes: ${item.outgoing?.notes ?? ''}`,
    `Google due: ${item.outgoing?.doOn ?? 'none'}`,
    `Keep local planning on Fox Focus task ${item.localTaskId}.`,
    ...planning,
  ].join('\n');
}

export function withApproval(item: Omit<TaskMigrationPreviewItem, 'approvalText'>): TaskMigrationPreviewItem {
  return { ...item, approvalText: approvalText(item) };
}

export function sourceBlocker(sourceKey: string, code: TaskMigrationBlocker['code'], message: string): TaskMigrationBlocker {
  return { sourceKey, code, message };
}

export function reminderForHermes(task: HermesTask): TaskMigrationPreviewItem['reminder'] {
  if (task.reminderMode === 'none' || !task.reminderFireAt) return null;
  const fireAt = toUtcInstant(task.reminderFireAt);
  if (!fireAt) return null;
  return {
    id: `reminder-migration-hermes-${stableSuffix(task.id)}`,
    fireAt,
  };
}

export function validCreatePayload(title: string, notes: string): boolean {
  return title.trim().length > 0 && title.length <= 1_024 && !/[\r\n]/.test(title) && notes.length <= 8_192;
}
