import { isDateKey } from './calendar-time.ts';
import { isRecord } from './model.ts';
import {
  isNullableUtcInstant,
  isUtcInstant,
  type TaskMigrationPreview,
  type TaskMigrationPreviewItem,
} from './row-model.ts';

export type MigrationProgress = {
  migrationId: string;
  previewHash: string;
  state: 'queued' | 'working' | 'needs_review' | 'settled';
  counts: {
    total: number;
    queued: number;
    running: number;
    succeeded: number;
    failed: number;
    conflict: number;
    unknown: number;
    superseded?: number;
    cancelled?: number;
  };
  mappings: Array<{
    sourceKey: string;
    externalId: string | null;
    actionId: string;
    state: 'queued' | 'running' | 'succeeded' | 'failed' | 'conflict' | 'unknown' | 'superseded' | 'cancelled';
  }>;
};


function isNullableText(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isNullableDateKey(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && isDateKey(value));
}

function isMigrationSource(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return value.kind === 'fox'
    ? typeof value.taskId === 'string' && Number.isSafeInteger(value.version)
    : value.kind === 'hermes' && typeof value.boardSlug === 'string' &&
      typeof value.taskId === 'string' && Number.isSafeInteger(value.version);
}

function isMigrationPreviewItem(value: unknown): value is TaskMigrationPreviewItem {
  if (!isRecord(value) || !isRecord(value.source) || !isRecord(value.destination) || !isRecord(value.plan)) return false;
  const source = isMigrationSource(value.source) && Array.isArray(value.sourceAliases) &&
    value.sourceAliases.every(isMigrationSource);
  const outgoing = value.outgoing === null || (isRecord(value.outgoing) &&
    typeof value.outgoing.title === 'string' && typeof value.outgoing.notes === 'string' &&
    isNullableDateKey(value.outgoing.doOn));
  const target = value.targetSnapshot === null || (isRecord(value.targetSnapshot) &&
    typeof value.targetSnapshot.title === 'string' &&
    (value.targetSnapshot.status === 'open' || value.targetSnapshot.status === 'completed') &&
    isNullableDateKey(value.targetSnapshot.doOn) && isNullableText(value.targetSnapshot.etag) &&
    isNullableUtcInstant(value.targetSnapshot.observedAt));
  const reminder = value.reminder === null || (isRecord(value.reminder) &&
    typeof value.reminder.id === 'string' && isUtcInstant(value.reminder.fireAt));
  const preservedReminders = Array.isArray(value.preservedReminders) &&
    value.preservedReminders.every(candidate => isRecord(candidate) && typeof candidate.id === 'string' &&
      typeof candidate.version === 'number' && Number.isSafeInteger(candidate.version) && candidate.version >= 1 &&
      isUtcInstant(candidate.fireAt) && ['scheduled', 'fired', 'cancelled'].includes(String(candidate.state)));
  const resume = isNullableText(value.replacesActionId) &&
    (value.resumeMode === null || value.resumeMode === 'create' || value.resumeMode === 'reconcile') &&
    (value.replacesActionId === null) === (value.resumeMode === null);
  return source && typeof value.sourceKey === 'string' && isRecord(value.sourceSnapshot) &&
    (value.expectedTaskVersion === null || (typeof value.expectedTaskVersion === 'number' && Number.isSafeInteger(value.expectedTaskVersion) && value.expectedTaskVersion >= 1)) &&
    (value.expectedPlanVersion === null || (typeof value.expectedPlanVersion === 'number' && Number.isSafeInteger(value.expectedPlanVersion) && value.expectedPlanVersion >= 1)) &&
    typeof value.title === 'string' && (value.status === 'open' || value.status === 'completed') &&
    typeof value.localTaskId === 'string' && (value.operation === 'bind' || value.operation === 'create') &&
    typeof value.destination.accountId === 'string' && typeof value.destination.listId === 'string' &&
    typeof value.destination.listName === 'string' && isNullableText(value.existingExternalId) && target && outgoing &&
    (value.plan.priority === 'low' || value.plan.priority === 'medium' || value.plan.priority === 'high') &&
    typeof value.plan.waiting === 'boolean' && isNullableDateKey(value.plan.deadlineOn) &&
    isNullableDateKey(value.plan.plannedOn) && isNullableUtcInstant(value.plan.plannedAt) &&
    (value.plan.estimateMinutes === null || Number.isSafeInteger(value.plan.estimateMinutes)) &&
    reminder && preservedReminders && resume && typeof value.approvalText === 'string';
}

export function isMigrationPreviewResponse(value: unknown): value is { preview: TaskMigrationPreview } {
  if (!isRecord(value) || !isRecord(value.preview)) return false;
  const preview = value.preview;
  const blockerCodes = [
    'google_unavailable', 'hermes_unavailable', 'wrong_board', 'destination_missing', 'source_missing',
    'ambiguous_source', 'duplicate_target', 'pending_create', 'status_conflict', 'planning_conflict',
    'completed_create',
  ];
  return /^[a-f0-9]{64}$/.test(String(preview.hash)) && isNullableText(preview.accountId) &&
    isNullableText(preview.connectionGeneration) && isUtcInstant(preview.generatedAt) &&
    Array.isArray(preview.items) && preview.items.every(isMigrationPreviewItem) &&
    Array.isArray(preview.blockers) && preview.blockers.every(blocker => isRecord(blocker) &&
      isNullableText(blocker.sourceKey) && blockerCodes.includes(String(blocker.code)) && typeof blocker.message === 'string');
}

function isMigrationProgress(value: unknown): value is MigrationProgress {
  if (!isRecord(value) || !isRecord(value.counts) || !Array.isArray(value.mappings)) return false;
  const counts = value.counts;
  const state = value.state === 'queued' || value.state === 'working' ||
    value.state === 'needs_review' || value.state === 'settled';
  const countKeys = ['total', 'queued', 'running', 'succeeded', 'failed', 'conflict', 'unknown'] as const;
  const actionStates = ['queued', 'running', 'succeeded', 'failed', 'conflict', 'unknown', 'superseded', 'cancelled'];
  return typeof value.migrationId === 'string' && /^[a-f0-9]{64}$/.test(String(value.previewHash)) && state &&
    countKeys.every(key => typeof counts[key] === 'number' && Number.isSafeInteger(counts[key]) && Number(counts[key]) >= 0) &&
    [counts.superseded, counts.cancelled].every(count => count === undefined ||
      (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0)) &&
    value.mappings.every(mapping => isRecord(mapping) && typeof mapping.sourceKey === 'string' &&
      isNullableText(mapping.externalId) && typeof mapping.actionId === 'string' && actionStates.includes(String(mapping.state)));
}

export function isMigrationProgressResponse(value: unknown): value is { migration: MigrationProgress } {
  return isRecord(value) && isMigrationProgress(value.migration);
}

export function isMigrationHistoryResponse(value: unknown): value is { migrations: MigrationProgress[] } {
  return isRecord(value) && Array.isArray(value.migrations) && value.migrations.every(isMigrationProgress);
}

export function migrationSourceLabel(item: TaskMigrationPreviewItem): string {
  return item.source.kind === 'fox' ? 'Fox Focus' : item.source.boardSlug;
}

export function migrationActionLabel(item: TaskMigrationPreviewItem): string {
  return item.operation === 'bind' ? 'Bind existing Google task' : 'Create in Google Tasks';
}

export function migrationStateLabel(state: MigrationProgress['state']): string {
  if (state === 'needs_review') return 'Needs review';
  return state.charAt(0).toUpperCase() + state.slice(1);
}
