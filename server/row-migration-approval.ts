import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ActionRow, MigrationPayload, TaskMigrationPreview, TaskRow } from '../src/row-model.ts';
import { canonicalHash, canonicalJson } from './canonical-json.ts';
import { rollbackOpenTransaction } from './db-perf.ts';
import { actionSnapshot } from './row-action-records.ts';
import { createActionRows } from './row-actions.ts';
import { createMigrationRows, migrationReminders, type TaskMigrationApprovalResult } from './row-migrations.ts';
import { planSnapshot, taskRowFromSql, taskSnapshot } from './row-records.ts';
import { createTaskRows } from './row-tasks.ts';
import { insertChange, insertPlan, insertTask } from './row-writes.ts';
import { stringOrNull } from './sql-values.ts';

export function approveTaskMigration(
  db: DatabaseSync,
  preview: TaskMigrationPreview,
  idempotencyKey: string,
  now: string,
): TaskMigrationApprovalResult {
  const { getAction, insertApprovedAction } = createActionRows(db);
  const { addMigrationReminder, migrationActions, updateMigrationPlan } = createMigrationRows(db);
  const { getTask, getTaskPlan, listReminders } = createTaskRows(db);
  const migrationId = `migration-${createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 32)}`;
  const expectedPreviewHash = createHash('sha256').update(canonicalJson({
    accountId: preview.accountId,
    items: preview.items,
    blockers: preview.blockers,
  })).digest('hex');
  if (preview.hash !== expectedPreviewHash || preview.blockers.length > 0 || preview.items.length === 0) {
    return { outcome: 'conflict', migrationId, actions: migrationActions(migrationId) };
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    const existing = migrationActions(migrationId);
    if (existing.length > 0) {
      const samePreview = existing.length === preview.items.length && existing.every(action =>
        action.payload.kind === 'task-migration' && action.payload.previewHash === preview.hash);
      db.exec('COMMIT');
      return { outcome: samePreview ? 'replayed' : 'conflict', migrationId, actions: existing };
    }

    const actions: ActionRow[] = [];
    for (const item of preview.items) {
      const actionId = randomUUID();
      const currentTask = getTask(item.localTaskId);
      const currentPlan = getTaskPlan(item.localTaskId);
      const freshDestination = typeof preview.connectionGeneration === 'string'
        ? db.prepare(`SELECT 1 FROM sync_state
            WHERE provider='google' AND resource_kind='task-list' AND account_id=? AND container_id=?
              AND connection_generation=? AND container_name=? AND state='fresh'
              AND successful_fetch_at IS NOT NULL`).get(
            item.destination.accountId,
            item.destination.listId,
            preview.connectionGeneration,
            item.destination.listName,
          )
        : undefined;
      if (item.operation === 'bind' && !freshDestination) {
        throw new Error('Migration destination is not fresh');
      }
      if (item.expectedTaskVersion !== null && currentTask?.version !== item.expectedTaskVersion) {
        throw new Error('Migration task source changed');
      }
      if (item.expectedPlanVersion !== null && currentPlan?.version !== item.expectedPlanVersion) {
        throw new Error('Migration task plan changed');
      }
      if (item.expectedTaskVersion === null && currentTask) {
        throw new Error('Migration task target already exists');
      }
      if (canonicalHash(migrationReminders(listReminders(), item.localTaskId)) !== canonicalHash(item.preservedReminders)) {
        throw new Error('Migration task reminders changed');
      }
      const resumedAction = item.replacesActionId ? getAction(item.replacesActionId) : null;
      if (item.replacesActionId && (
        !resumedAction || resumedAction.payload.kind !== 'task-migration' ||
        resumedAction.payload.operation !== 'create' || resumedAction.payload.taskId !== item.localTaskId ||
        !currentTask || currentTask.binding.kind !== 'pending' ||
        currentTask.binding.createActionId !== resumedAction.id ||
        typeof resumedAction.receipt?.providerId === 'string' ||
        (resumedAction.state !== 'conflict' &&
          !(resumedAction.state === 'failed' && resumedAction.nextAttemptAt === null)) ||
        item.resumeMode !== (resumedAction.state === 'failed' ? 'create' : 'reconcile')
      )) {
        throw new Error('Terminal migration create is no longer recoverable');
      }
      if (!item.replacesActionId && item.resumeMode !== null) {
        throw new Error('Migration resume mode has no prior action');
      }
      const outgoing = item.operation === 'create' ? item.outgoing : null;
      if (item.operation === 'create' && (!outgoing || !item.outgoing || item.existingExternalId !== null)) {
        throw new Error('Invalid migration create preview');
      }
      if (item.operation === 'bind' && (!item.targetSnapshot || !item.existingExternalId || item.outgoing !== null)) {
        throw new Error('Invalid migration bind preview');
      }
      const nonce = item.operation === 'create'
        ? item.outgoing?.notes.match(/(?:^|\n)Fox-Focus-ID: ([A-Za-z0-9_-]+)(?:\n|$)/)?.[1] ?? null
        : null;
      if (item.operation === 'create' && !nonce) throw new Error('Migration create nonce is missing');
      const payload: MigrationPayload = {
        kind: 'task-migration',
        migrationId,
        previewHash: preview.hash,
        sourceKey: item.sourceKey,
        sourceSnapshot: item.sourceSnapshot,
        operation: item.operation,
        completeAfterCreate: item.operation === 'create' && item.completeAfterCreate === true,
        taskId: item.localTaskId,
        source: item.source,
        sourceAliases: item.sourceAliases,
        destination: { accountId: item.destination.accountId, listId: item.destination.listId },
        destinationName: item.destination.listName,
        existingExternalId: item.existingExternalId,
        targetSnapshot: item.targetSnapshot,
        nonce,
        title: outgoing?.title ?? item.targetSnapshot?.title ?? item.title,
        notes: outgoing?.notes ?? '',
        doOn: outgoing?.doOn ?? item.targetSnapshot?.doOn ?? null,
        plan: item.plan,
        reminder: item.reminder,
        preservedReminders: item.preservedReminders,
        resumedFromActionId: item.replacesActionId,
      };
      const operationKey = `task-migration:${migrationId}:${createHash('sha256').update(item.sourceKey).digest('hex').slice(0, 32)}`;
      const action: ActionRow = {
        id: actionId,
        version: 1,
        payload,
        operationKey,
        requestHash: canonicalHash(payload),
        approval: { actor: 'owner', at: now, previewText: item.approvalText },
        state: item.operation === 'bind'
          ? 'succeeded'
          : item.resumeMode === 'reconcile' ? 'unknown' : 'queued',
        attemptCount: 0,
        nextAttemptAt: item.operation === 'create' ? now : null,
        claimId: null,
        leaseUntil: null,
        receipt: item.operation === 'bind' ? {
          migrationId,
          sourceKey: item.sourceKey,
          localTaskId: item.localTaskId,
          providerId: item.existingExternalId,
          verifiedAt: now,
          sourceVersion: item.targetSnapshot?.etag ?? null,
          via: 'existing-id',
        } : item.replacesActionId ? {
          resumedFromActionId: item.replacesActionId,
          ...(typeof resumedAction?.receipt?.candidateExternalId === 'string'
            ? { candidateExternalId: resumedAction.receipt.candidateExternalId }
            : {}),
        } : null,
        error: null,
        createdAt: now,
        updatedAt: now,
      };

      if (resumedAction) {
        const resumedVersion = resumedAction.version + 1;
        db.prepare(`UPDATE actions SET version=?, state='superseded', next_attempt_at=NULL,
          claim_id=NULL, lease_until=NULL, error=?, updated_at=? WHERE id=? AND version=?`).run(
          resumedVersion,
          `Superseded by migration action ${action.id}.`,
          now,
          resumedAction.id,
          resumedAction.version,
        );
        const superseded = getAction(resumedAction.id);
        if (!superseded) throw new Error('Superseded migration action disappeared');
        insertChange(db, {
          actor: 'owner', mutationKey: `owner:task-migration-supersede:${resumedAction.id}:${resumedVersion}`,
          entityKind: 'action', entityId: resumedAction.id, entityVersion: resumedVersion,
          operation: 'transition', snapshot: actionSnapshot(superseded),
          details: { before: resumedAction.state, after: 'superseded', replacementActionId: action.id }, at: now,
        });
      }

      if (item.operation === 'create') {
        const current = getTask(item.localTaskId);
        if (resumedAction) {
          if (!current || current.binding.kind !== 'pending' ||
            current.binding.createActionId !== resumedAction.id) {
            throw new Error('Terminal migration task changed');
          }
          const version = current.version + 1;
          db.prepare(`UPDATE tasks SET version=?, account_id=?, list_id=?, create_action_id=?,
            unavailable_at=NULL, updated_at=? WHERE id=? AND version=?`).run(
            version,
            item.destination.accountId,
            item.destination.listId,
            action.id,
            now,
            current.id,
            current.version,
          );
          const pending = getTask(current.id);
          if (!pending) throw new Error('Resumed migration task disappeared');
          insertChange(db, {
            actor: 'owner', mutationKey: `owner:task-migration-resume:${action.id}:${version}`,
            entityKind: 'task', entityId: current.id, entityVersion: version,
            operation: 'transition', snapshot: taskSnapshot(pending),
            details: { actionId: action.id, resumedFromActionId: resumedAction.id }, at: now,
          });
        } else if (item.source.kind === 'fox') {
          if (!current || current.version !== item.source.version || current.binding.kind !== 'legacy') {
            throw new Error('Fox Focus migration source changed');
          }
          const version = current.version + 1;
          db.prepare(`UPDATE tasks SET version=?, binding_kind='pending', account_id=?, list_id=?, external_id=NULL,
            create_action_id=?, legacy_source_json=NULL, title=NULL, notes=NULL, status=NULL, completed_at=NULL,
            do_on=NULL, parent_id=NULL, position=NULL, source_url=NULL, etag=NULL, observed_at=NULL,
            completion_writable=0, unavailable_at=NULL, updated_at=? WHERE id=? AND version=?`).run(
            version,
            item.destination.accountId,
            item.destination.listId,
            action.id,
            now,
            current.id,
            current.version,
          );
          const pending = getTask(current.id);
          if (!pending) throw new Error('Migration task disappeared');
          insertChange(db, {
            actor: 'owner', mutationKey: `owner:task-migration:${action.id}:${version}`, entityKind: 'task',
            entityId: current.id, entityVersion: version, operation: 'transition', snapshot: taskSnapshot(pending),
            details: { actionId: action.id, before: 'legacy', after: 'pending' }, at: now,
          });
        } else {
          if (current) throw new Error('Hermes migration target already exists');
          const sourceCreatedAt = typeof item.sourceSnapshot.createdAt === 'string'
            ? item.sourceSnapshot.createdAt
            : now;
          const pending: TaskRow = {
            id: item.localTaskId,
            version: 1,
            binding: {
              kind: 'pending',
              destination: { accountId: item.destination.accountId, listId: item.destination.listId },
              createActionId: action.id,
            },
            observed: null,
            unavailableAt: null,
            intentVersion: 0,
            originInboxId: null,
            createdAt: sourceCreatedAt,
            updatedAt: now,
          };
          insertTask(db, pending);
          insertPlan(db, {
            taskId: pending.id,
            version: 1,
            ...item.plan,
            createdAt: sourceCreatedAt,
            updatedAt: now,
          });
          insertChange(db, {
            actor: 'owner', mutationKey: `owner:task-migration:${action.id}:1`, entityKind: 'task',
            entityId: pending.id, entityVersion: 1, operation: 'upsert', snapshot: taskSnapshot(pending),
            details: { actionId: action.id, source: item.source }, at: now,
          });
          const plan = getTaskPlan(pending.id);
          if (!plan) throw new Error('Migration task plan disappeared');
          insertChange(db, {
            actor: 'owner', mutationKey: `owner:task-migration-plan:${action.id}:1`, entityKind: 'task-plan',
            entityId: pending.id, entityVersion: 1, operation: 'upsert', snapshot: planSnapshot(plan),
            details: { actionId: action.id, source: item.source }, at: now,
          });
        }
      } else {
        const target = getTask(item.localTaskId);
        const provider = db.prepare(`SELECT * FROM provider_records
          WHERE provider='google' AND kind='task' AND deleted_at IS NULL AND account_id=?
            AND connection_id=? AND container_id=? AND external_id=?`).get(
          item.destination.accountId,
          preview.connectionGeneration,
          item.destination.listId,
          item.existingExternalId,
        ) as Record<string, unknown> | undefined;
        const providerStatus = provider?.status === 'completed' ? 'completed' : 'open';
        if (!target || !provider || typeof provider.title !== 'string' ||
          provider.title !== item.targetSnapshot?.title || providerStatus !== item.targetSnapshot.status ||
          stringOrNull(provider.due_on) !== item.targetSnapshot.doOn ||
          stringOrNull(provider.source_version) !== item.targetSnapshot.etag ||
          stringOrNull(provider.source_updated_at) !== item.targetSnapshot.observedAt) {
          throw new Error('Google migration target changed');
        }
        if (item.source.kind === 'fox') {
          const validLegacyBinding = target.binding.kind === 'legacy';
          const validRetiredBinding = target.binding.kind === 'google' &&
            target.binding.ref.accountId !== item.destination.accountId &&
            target.binding.ref.listId === item.destination.listId &&
            target.binding.ref.externalId === item.existingExternalId;
          if (target.version !== item.source.version || (!validLegacyBinding && !validRetiredBinding)) {
            throw new Error('Fox Focus migration source changed');
          }
          const occupiedRow = db.prepare(`SELECT * FROM tasks
            WHERE binding_kind='google' AND account_id=? AND list_id=? AND external_id=? AND id<>?`).get(
            item.destination.accountId,
            item.destination.listId,
            item.existingExternalId,
            target.id,
          ) as Record<string, unknown> | undefined;
          const occupied = occupiedRow ? taskRowFromSql(occupiedRow) : null;
          if (occupied) {
            const actionReference = db.prepare('SELECT 1 FROM actions WHERE task_id=? LIMIT 1').get(occupied.id);
            if (actionReference) throw new Error('Replacement Google row already has action history');
            const inboxReference = db.prepare('SELECT 1 FROM inbox_items WHERE task_id=? LIMIT 1').get(occupied.id);
            const jobReference = db.prepare('SELECT 1 FROM jobs WHERE task_id=? LIMIT 1').get(occupied.id);
            const reminderReference = db.prepare(
              "SELECT 1 FROM reminders WHERE target_kind='task' AND target_id=? LIMIT 1",
            ).get(occupied.id);
            if (inboxReference || jobReference || reminderReference) {
              throw new Error('Replacement Google row is referenced by local records');
            }
            db.prepare('DELETE FROM tasks WHERE id=?').run(occupied.id);
            insertChange(db, {
              actor: 'owner', mutationKey: `owner:task-migration-merge:${action.id}:${occupied.id}`,
              entityKind: 'task', entityId: occupied.id, entityVersion: occupied.version + 1,
              operation: 'remove', snapshot: null,
              details: { actionId: action.id, mergedInto: target.id, duplicateImport: true }, at: now,
            });
          }
          const version = target.version + 1;
          db.prepare(`UPDATE tasks SET version=?, binding_kind='google', account_id=?, list_id=?, external_id=?,
            create_action_id=NULL, legacy_source_json=NULL, title=?, notes=?, status=?, completed_at=?, do_on=?,
            parent_id=?, position=?, source_url=?, etag=?, observed_at=?, completion_writable=?, unavailable_at=NULL,
            updated_at=? WHERE id=? AND version=?`).run(
            version,
            item.destination.accountId,
            item.destination.listId,
            item.existingExternalId,
            provider.title,
            stringOrNull(provider.notes),
            providerStatus,
            stringOrNull(provider.completed_at),
            stringOrNull(provider.due_on),
            stringOrNull(provider.parent_id),
            stringOrNull(provider.position),
            stringOrNull(provider.source_url),
            stringOrNull(provider.source_version),
            stringOrNull(provider.source_updated_at) ?? now,
            provider.completion_writable === 1 ? 1 : 0,
            now,
            target.id,
            target.version,
          );
          const bound = getTask(target.id);
          if (!bound) throw new Error('Bound migration task disappeared');
          insertChange(db, {
            actor: 'owner', mutationKey: `owner:task-migration:${action.id}:${version}`, entityKind: 'task',
            entityId: target.id, entityVersion: version, operation: 'transition', snapshot: taskSnapshot(bound),
            details: {
              actionId: action.id,
              before: target.binding.kind,
              after: 'google',
              externalId: item.existingExternalId,
              mergedTaskId: occupied?.id ?? null,
            }, at: now,
          });
        } else if (target.binding.kind !== 'google' ||
          target.binding.ref.accountId !== item.destination.accountId ||
          target.binding.ref.listId !== item.destination.listId ||
          target.binding.ref.externalId !== item.existingExternalId) {
          throw new Error('Hermes migration target changed');
        }
      }

      insertApprovedAction(action);
      if (item.operation === 'create' || item.operation === 'bind') {
        updateMigrationPlan(item.localTaskId, item.plan, now, action.id);
      }
      addMigrationReminder(item.localTaskId, item.reminder, now, action.id);
      insertChange(db, {
        actor: 'owner', mutationKey: `owner:action:${action.id}:1`, entityKind: 'action', entityId: action.id,
        entityVersion: 1, operation: 'upsert', snapshot: actionSnapshot(action),
        details: { migrationId, sourceKey: item.sourceKey, bulkApproval: true }, at: now,
      });
      actions.push(action);
    }
    db.exec('COMMIT');
    return { outcome: 'queued', migrationId, actions };
  } catch (error) {
    rollbackOpenTransaction(db, error);
    return { outcome: 'conflict', migrationId, actions: migrationActions(migrationId) };
  }
}
