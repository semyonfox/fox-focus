import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ChangeRow, DraftRevision, InboxItemRow, ReminderRow, TaskPlanRow, TaskRow } from '../src/row-model.ts';
import { canonicalJson } from './canonical-json.ts';
import { prepareCached } from './db-perf.ts';

export function insertChange(
  db: DatabaseSync,
  input: Omit<ChangeRow, 'seq' | 'mutationHash'> & { mutationHash?: string },
): number {
  const snapshotJson = input.snapshot === null ? null : canonicalJson(input.snapshot);
  const detailsJson = input.details === null ? null : canonicalJson(input.details);
  const mutationHash = input.mutationHash ?? createHash('sha256').update(
    `{"actor":${JSON.stringify(input.actor)},"details":${detailsJson ?? 'null'},"entityId":${JSON.stringify(input.entityId)},"entityKind":${JSON.stringify(input.entityKind)},"entityVersion":${input.entityVersion},"operation":${JSON.stringify(input.operation)},"snapshot":${snapshotJson ?? 'null'}}`,
  ).digest('base64url');
  const result = prepareCached(db, `INSERT INTO changes (
    actor, mutation_key, mutation_hash, entity_kind, entity_id, entity_version,
    operation, snapshot_json, details_json, at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    input.actor,
    input.mutationKey,
    mutationHash,
    input.entityKind,
    input.entityId,
    input.entityVersion,
    input.operation,
    snapshotJson,
    detailsJson,
    input.at,
  );
  return Number(result.lastInsertRowid);
}

export function insertTask(db: DatabaseSync, task: TaskRow): void {
  const binding = task.binding;
  const observed = task.observed;
  prepareCached(db, `INSERT INTO tasks (
    id, version, binding_kind, account_id, list_id, external_id, create_action_id, legacy_source_json,
    title, notes, status, completed_at, do_on, parent_id, position, source_url, etag, observed_at,
    completion_writable, unavailable_at, intent_version, origin_inbox_id, created_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    task.id,
    task.version,
    binding.kind,
    'ref' in binding ? binding.ref.accountId : binding.kind === 'pending' ? binding.destination.accountId : null,
    'ref' in binding ? binding.ref.listId : binding.kind === 'pending' ? binding.destination.listId : null,
    'ref' in binding ? binding.ref.externalId : null,
    binding.kind === 'pending' ? binding.createActionId : null,
    binding.kind === 'legacy' ? canonicalJson(binding.source) : null,
    observed?.title ?? null,
    observed?.notes ?? null,
    observed?.status ?? null,
    observed?.completedAt ?? null,
    observed?.doOn ?? null,
    observed?.parentId ?? null,
    observed?.position ?? null,
    observed?.sourceUrl ?? null,
    observed?.etag ?? null,
    observed?.observedAt ?? null,
    observed?.completionWritable ? 1 : 0,
    task.unavailableAt,
    task.intentVersion,
    task.originInboxId,
    task.createdAt,
    task.updatedAt,
  );
}

export function insertPlan(db: DatabaseSync, plan: TaskPlanRow): void {
  prepareCached(db, `INSERT INTO task_plans (
    task_id, version, priority, waiting, deadline_on, planned_on, planned_at,
    estimate_minutes, created_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    plan.taskId,
    plan.version,
    plan.priority,
    plan.waiting ? 1 : 0,
    plan.deadlineOn,
    plan.plannedOn,
    plan.plannedAt,
    plan.estimateMinutes,
    plan.createdAt,
    plan.updatedAt,
  );
}

export function insertReminder(db: DatabaseSync, reminder: ReminderRow): void {
  db.prepare(`INSERT INTO reminders (
    id, version, target_kind, target_id, fire_at, state, legacy_json, created_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`).run(
    reminder.id,
    reminder.version,
    reminder.target.kind,
    reminder.target.id,
    reminder.fireAt,
    reminder.state,
    reminder.createdAt,
    reminder.updatedAt,
  );
}

export function insertInbox(db: DatabaseSync, item: InboxItemRow): void {
  const source = item.source;
  db.prepare(`INSERT INTO inbox_items (
    id, version, source_kind, account_id, message_id, thread_id, source_reference,
    title, summary, state, outcome, task_id, current_draft_id, likely_noise,
    snoozed_until, created_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    item.id,
    item.version,
    source.kind,
    source.kind === 'email' ? source.accountId : null,
    source.kind === 'email' ? source.messageId : null,
    source.kind === 'email' ? source.threadId : null,
    source.kind === 'email' ? null : source.reference,
    item.title,
    item.summary,
    item.state,
    item.outcome,
    item.taskId,
    item.currentDraftId,
    item.likelyNoise ? 1 : 0,
    item.snoozedUntil,
    item.createdAt,
    item.updatedAt,
  );
}

export function insertDraft(db: DatabaseSync, draft: DraftRevision): void {
  db.prepare(`INSERT INTO reply_drafts (id, inbox_id, revision, author, reply_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(
    draft.id,
    draft.inboxId,
    draft.revision,
    draft.author,
    canonicalJson(draft.reply),
    draft.createdAt,
  );
}
