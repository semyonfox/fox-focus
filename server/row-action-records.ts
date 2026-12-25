import { isDateKey } from '../src/calendar-time.ts';
import { isRecord } from '../src/model.ts';
import {
  isEmailSendReceiptInput,
  isReplyEnvelope,
  isUtcInstant,
  type ActionRow,
  type EmailSendPayload,
  type MigrationPayload,
} from '../src/row-model.ts';
import { canonicalHash, emailSendPayloadHash } from './canonical-json.ts';
import { jsonRecord, stringOrNull } from './sql-values.ts';

export function actionSnapshot(row: ActionRow): Record<string, unknown> {
  return row as unknown as Record<string, unknown>;
}

export function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function migrationSourceFromJson(value: unknown): MigrationPayload['source'] | null {
  if (!isRecord(value) || typeof value.taskId !== 'string' ||
    typeof value.version !== 'number' || !Number.isSafeInteger(value.version)) return null;
  if (value.kind === 'fox' && value.version >= 1) {
    return { kind: 'fox', taskId: value.taskId, version: value.version };
  }
  return value.kind === 'hermes' && value.version >= 0 && typeof value.boardSlug === 'string'
    ? { kind: 'hermes', boardSlug: value.boardSlug, taskId: value.taskId, version: value.version }
    : null;
}

function migrationPayloadFromJson(value: Record<string, unknown>): MigrationPayload | null {
  const source = migrationSourceFromJson(value.source);
  const aliases = Array.isArray(value.sourceAliases)
    ? value.sourceAliases.map(migrationSourceFromJson)
    : null;
  const destination = isRecord(value.destination) && typeof value.destination.accountId === 'string' &&
      typeof value.destination.listId === 'string'
    ? { accountId: value.destination.accountId, listId: value.destination.listId }
    : null;
  const plan = isRecord(value.plan) && ['low', 'medium', 'high'].includes(String(value.plan.priority)) &&
      typeof value.plan.waiting === 'boolean' &&
      (value.plan.deadlineOn === null || isDateKey(value.plan.deadlineOn)) &&
      (value.plan.plannedOn === null || isDateKey(value.plan.plannedOn)) &&
      (value.plan.plannedAt === null || isUtcInstant(value.plan.plannedAt)) &&
      (value.plan.estimateMinutes === null ||
        (isPositiveInteger(value.plan.estimateMinutes) && value.plan.estimateMinutes <= 1_440)) &&
      !(value.plan.plannedOn !== null && value.plan.plannedAt !== null)
    ? value.plan as MigrationPayload['plan']
    : null;
  const reminder = value.reminder === null
    ? null
    : isRecord(value.reminder) && typeof value.reminder.id === 'string' && isUtcInstant(value.reminder.fireAt)
      ? { id: value.reminder.id, fireAt: value.reminder.fireAt }
      : undefined;
  const preservedReminders = Array.isArray(value.preservedReminders) && value.preservedReminders.every(reminderValue =>
    isRecord(reminderValue) && typeof reminderValue.id === 'string' && isPositiveInteger(reminderValue.version) &&
    isUtcInstant(reminderValue.fireAt) && ['scheduled', 'fired', 'cancelled'].includes(String(reminderValue.state)))
    ? value.preservedReminders as MigrationPayload['preservedReminders']
    : null;
  const targetSnapshot = value.targetSnapshot === null
    ? null
    : isRecord(value.targetSnapshot) && typeof value.targetSnapshot.title === 'string' &&
        (value.targetSnapshot.status === 'open' || value.targetSnapshot.status === 'completed') &&
        (value.targetSnapshot.doOn === null || isDateKey(value.targetSnapshot.doOn)) &&
        isNullableString(value.targetSnapshot.etag) &&
        (value.targetSnapshot.observedAt === null || isUtcInstant(value.targetSnapshot.observedAt))
      ? value.targetSnapshot as MigrationPayload['targetSnapshot']
      : undefined;
  const completeAfterCreate = value.completeAfterCreate === undefined
    ? undefined
    : typeof value.completeAfterCreate === 'boolean' ? value.completeAfterCreate : null;
  if (
    value.kind !== 'task-migration' || typeof value.migrationId !== 'string' ||
    typeof value.previewHash !== 'string' || typeof value.sourceKey !== 'string' ||
    !isRecord(value.sourceSnapshot) || (value.operation !== 'bind' && value.operation !== 'create') ||
    typeof value.taskId !== 'string' || !source || !aliases || aliases.some(alias => alias === null) ||
    !destination || typeof value.destinationName !== 'string' || completeAfterCreate === null || !isNullableString(value.existingExternalId) ||
    targetSnapshot === undefined || !isNullableString(value.nonce) || typeof value.title !== 'string' ||
    typeof value.notes !== 'string' || !(value.doOn === null || isDateKey(value.doOn)) || !plan ||
    reminder === undefined || !preservedReminders || !isNullableString(value.resumedFromActionId)
  ) return null;
  return {
    ...value,
    completeAfterCreate,
    source,
    sourceAliases: aliases as MigrationPayload['sourceAliases'],
    destination,
    plan,
    reminder,
    preservedReminders,
    targetSnapshot,
  } as MigrationPayload;
}

function actionPayloadFromJson(
  value: Record<string, unknown>,
  kind: unknown,
  taskId: unknown,
  inboxId: unknown,
): ActionRow['payload'] | null {
  if (value.kind !== kind) return null;
  if (value.kind === 'task-create') {
    if (
      typeof value.taskId !== 'string' || value.taskId !== taskId || inboxId !== null ||
      (value.provider !== undefined && value.provider !== 'todoist') || !isRecord(value.destination) || typeof value.destination.accountId !== 'string' ||
      typeof value.destination.listId !== 'string' || typeof value.nonce !== 'string' ||
      typeof value.title !== 'string' || typeof value.notes !== 'string' ||
      !(value.doOn === null || isDateKey(value.doOn))
    ) return null;
    return value as ActionRow['payload'];
  }
  if (value.kind === 'task-status') {
    if (
      typeof value.taskId !== 'string' || value.taskId !== taskId || inboxId !== null ||
      (value.provider !== undefined && value.provider !== 'todoist') || !isRecord(value.target) || typeof value.target.accountId !== 'string' ||
      typeof value.target.listId !== 'string' || typeof value.target.externalId !== 'string' ||
      !isPositiveInteger(value.expectedTaskVersion) || !isPositiveInteger(value.intentVersion) ||
      !isNullableString(value.expectedEtag) ||
      (value.expectedContentHash !== undefined && (typeof value.expectedContentHash !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.expectedContentHash))) ||
      (value.before !== 'open' && value.before !== 'completed') ||
      (value.after !== 'open' && value.after !== 'completed')
    ) return null;
    return value as ActionRow['payload'];
  }
  if (value.kind === 'email-send') {
    if (
      Object.keys(value).length !== 5 ||
      taskId !== null || typeof inboxId !== 'string' || typeof value.inboxId !== 'string' ||
      value.inboxId !== inboxId || typeof value.draftId !== 'string' || !isReplyEnvelope(value.reply) ||
      typeof value.payloadHash !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.payloadHash) ||
      emailSendPayloadHash({ inboxId: value.inboxId, draftId: value.draftId, reply: value.reply }) !== value.payloadHash
    ) return null;
    return value as EmailSendPayload;
  }
  if (value.kind === 'task-migration') {
    const payload = migrationPayloadFromJson(value);
    return payload && payload.taskId === taskId && inboxId === null ? payload : null;
  }
  return null;
}

export function actionFromSql(row: Record<string, unknown>): ActionRow | null {
  if (
    typeof row.id !== 'string' || !isPositiveInteger(row.version) ||
    typeof row.operation_key !== 'string' || typeof row.request_hash !== 'string' ||
    typeof row.payload_json !== 'string' || typeof row.approval_json !== 'string' ||
    !['queued', 'running', 'succeeded', 'failed', 'conflict', 'unknown', 'superseded', 'cancelled'].includes(String(row.state)) ||
    typeof row.attempt_count !== 'number' || !Number.isSafeInteger(row.attempt_count) || row.attempt_count < 0 ||
    !isUtcInstant(row.created_at) || !isUtcInstant(row.updated_at)
  ) return null;
  const payloadRecord = jsonRecord(row.payload_json);
  const payload = payloadRecord ? actionPayloadFromJson(payloadRecord, row.kind, row.task_id, row.inbox_id) : null;
  const approval = jsonRecord(row.approval_json);
  if (!payload || !approval || approval.actor !== 'owner' || !isUtcInstant(approval.at) ||
    typeof approval.previewText !== 'string' ||
    !(row.next_attempt_at === null || isUtcInstant(row.next_attempt_at)) ||
    !isNullableString(row.claim_id) || !(row.lease_until === null || isUtcInstant(row.lease_until)) ||
    !isNullableString(row.error)) return null;
  const isRunning = row.state === 'running';
  if (isRunning !== (row.claim_id !== null && row.lease_until !== null)) return null;
  if (payload.kind === 'email-send' && row.request_hash !== canonicalHash(payload)) return null;
  const receipt = row.receipt_json === null ? null : jsonRecord(row.receipt_json);
  if (row.receipt_json !== null && !receipt) return null;
  if (payload.kind === 'email-send') {
    if (row.state === 'succeeded') {
      if (!receipt || Object.keys(receipt).length !== 5 || !isUtcInstant(receipt.receivedAt)) return null;
      const receiptInput = {
        kind: receipt.kind,
        payloadHash: receipt.payloadHash,
        providerMessageId: receipt.providerMessageId,
        providerThreadId: receipt.providerThreadId,
      };
      if (!isEmailSendReceiptInput(receiptInput) || receiptInput.payloadHash !== payload.payloadHash ||
        receiptInput.providerThreadId !== payload.reply.threadId ||
        receiptInput.providerMessageId === payload.reply.replyToMessageId) return null;
    } else if (receipt !== null) return null;
  }
  return {
    id: row.id,
    version: row.version,
    payload: payload as ActionRow['payload'],
    operationKey: row.operation_key,
    requestHash: row.request_hash,
    approval: { actor: 'owner', at: approval.at, previewText: approval.previewText },
    state: row.state as ActionRow['state'],
    attemptCount: row.attempt_count,
    nextAttemptAt: stringOrNull(row.next_attempt_at),
    claimId: stringOrNull(row.claim_id),
    leaseUntil: stringOrNull(row.lease_until),
    receipt,
    error: stringOrNull(row.error),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
