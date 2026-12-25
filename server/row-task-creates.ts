import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  isUtcInstant,
  taskCreateNotes,
  type ActionRow,
  type InboxItemRow,
  type ReminderRow,
  type TaskCreateInput,
  type TaskPlanRow,
  type TaskRow,
} from '../src/row-model.ts';
import { canonicalHash } from './canonical-json.ts';
import { rollbackOpenTransaction } from './db-perf.ts';
import { createActionRows } from './row-actions.ts';
import { createInboxRows } from './row-inbox.ts';
import { actionFromSql, actionSnapshot } from './row-action-records.ts';
import { inboxSnapshot, planSnapshot, reminderSnapshot, taskSnapshot } from './row-records.ts';
import {
  asTaskCreateAction,
  createOwner,
  createProvider,
  createTaskBindingRows,
  taskCreateReadback,
  type TaskCreateAction,
  type TaskCreateReadback,
  type TaskCreateRemoteSnapshot,
} from './row-task-bindings.ts';
import { createTaskRows } from './row-tasks.ts';
import { insertChange, insertPlan, insertReminder, insertTask } from './row-writes.ts';

type TaskCreateCandidate = {
  externalId: string;
  title: string;
  state: 'open' | 'completed';
  dueDate: string | null;
  updatedAt: string | null;
  version: string | null;
};

export type TaskCreateSettlement =
  | { outcome: 'succeeded'; externalId: string; current: TaskCreateRemoteSnapshot }
  | { outcome: 'failed'; notice: string; retryable: boolean }
  | { outcome: 'unknown'; notice: string; candidateExternalId?: string }
  | { outcome: 'conflict'; notice: string; candidates: readonly TaskCreateCandidate[] };

const TASK_CREATE_WORKER_EFFECT = {
  approved: 'bind',
  'awaiting-completion': 'unknown',
  changed: 'conflict',
  unsafe: 'unknown',
} as const satisfies Record<TaskCreateReadback, 'bind' | 'unknown' | 'conflict'>;

export type TaskCreateClaim = {
  action: TaskCreateAction;
  mode: 'create' | 'reconcile';
};

type TaskCreateQueueInput = TaskCreateInput & { provider?: 'todoist'; destinationName: string; finalNotes: string };

// a Todoist outage can last hours and the task keeps waiting for it, so its retries slow down instead of stopping
const TODOIST_RETRY_CAP_MS = 5 * 60_000;

type TaskCreateQueueResult =
  | {
      outcome: 'queued' | 'replayed';
      task: TaskRow;
      plan: TaskPlanRow;
      action: ActionRow;
      inbox: InboxItemRow | null;
      reminder: ReminderRow | null;
    }
  | { outcome: 'idempotency_conflict'; action: ActionRow }
  | { outcome: 'inbox_not_found'; inbox: null }
  | { outcome: 'inbox_conflict'; inbox: InboxItemRow }
  | { outcome: 'invalid_reminder'; reminder: null };

export function createTaskCreateRows(db: DatabaseSync) {
  const { getAction, insertApprovedAction, unsettledEmailSend } = createActionRows(db);
  const { getInboxItem } = createInboxRows(db);
  const { bindCreatedTask, transitionTaskCreateAction } = createTaskBindingRows(db);
  const { getReminder, getTask, getTaskPlan } = createTaskRows(db);

  function queueTaskCreateAction(input: TaskCreateQueueInput, now: string): TaskCreateQueueResult {
    if (!isUtcInstant(now)) throw new Error('Task creation requires a UTC instant');
    if (input.finalNotes !== taskCreateNotes(input.notes, input.nonce) || input.finalNotes.length > 8_192) {
      throw new Error('Invalid task create notes');
    }
    if (input.reminder && !isUtcInstant(input.reminder.fireAt)) throw new Error('Task reminder must be a UTC instant');
    const operationKey = `task-create:${input.nonce}`;
    const taskId = `task-create-${createHash('sha256').update(input.nonce).digest('hex').slice(0, 32)}`;
    const reminderId = `reminder-task-create-${createHash('sha256').update(input.nonce).digest('hex').slice(0, 32)}`;
    const actionId = randomUUID();
    const payload: Extract<ActionRow['payload'], { kind: 'task-create' }> = {
      kind: 'task-create',
      taskId,
      ...(input.provider ? { provider: input.provider } : {}),
      destination: input.destination,
      nonce: input.nonce,
      title: input.title.trim(),
      notes: input.finalNotes,
      doOn: input.doOn,
    };
    const requestHash = canonicalHash({
      payload,
      plan: input.plan,
      inbox: input.inbox ?? null,
      reminder: input.reminder ?? null,
    });
    const legacyRequestHash = input.reminder
      ? null
      : canonicalHash({ payload, plan: input.plan, inbox: input.inbox ?? null });

    db.exec('BEGIN IMMEDIATE');
    try {
      const existingRow = db.prepare('SELECT * FROM actions WHERE operation_key=?').get(operationKey) as Record<string, unknown> | undefined;
      const existing = existingRow ? actionFromSql(existingRow) : null;
      if (existing) {
        if ((existing.requestHash !== requestHash && existing.requestHash !== legacyRequestHash) ||
          existing.payload.kind !== 'task-create') {
          db.exec('COMMIT');
          return { outcome: 'idempotency_conflict', action: existing };
        }
        const task = getTask(existing.payload.taskId);
        const plan = task ? getTaskPlan(task.id) : null;
        if (!task || !plan) throw new Error('Task create replay points to missing rows');
        const inbox = task.originInboxId ? getInboxItem(task.originInboxId) : null;
        const reminder = input.reminder ? getReminder(reminderId) : null;
        if (input.reminder && !reminder) throw new Error('Task create replay points to a missing reminder');
        db.exec('COMMIT');
        return { outcome: 'replayed', task, plan, action: existing, inbox, reminder };
      }

      if (input.reminder && Date.parse(input.reminder.fireAt) <= Date.parse(now)) {
        db.exec('COMMIT');
        return { outcome: 'invalid_reminder', reminder: null };
      }

      let inbox: InboxItemRow | null = null;
      if (input.inbox) {
        inbox = getInboxItem(input.inbox.id);
        if (!inbox) {
          db.exec('COMMIT');
          return { outcome: 'inbox_not_found', inbox: null };
        }
        if (inbox.version !== input.inbox.version || inbox.state === 'resolved' || unsettledEmailSend(inbox.id)) {
          db.exec('COMMIT');
          return { outcome: 'inbox_conflict', inbox };
        }
      }

      const task: TaskRow = {
        id: taskId,
        version: 1,
        binding: { kind: 'pending', destination: input.destination, createActionId: actionId },
        observed: null,
        unavailableAt: null,
        intentVersion: 0,
        originInboxId: inbox?.id ?? null,
        createdAt: now,
        updatedAt: now,
      };
      const plan: TaskPlanRow = {
        taskId,
        version: 1,
        ...input.plan,
        createdAt: now,
        updatedAt: now,
      };
      const reminder: ReminderRow | null = input.reminder ? {
        id: reminderId,
        version: 1,
        target: { kind: 'task', id: taskId },
        fireAt: input.reminder.fireAt,
        state: 'scheduled',
        createdAt: now,
        updatedAt: now,
      } : null;
      const previewLines = [
        `Create ${input.provider === 'todoist' ? 'Todoist' : 'Google'} task in account ${input.destination.accountId}, list "${input.destinationName}" (${input.destination.listId}).`,
        `Title: ${payload.title}`,
        `Notes: ${payload.notes}`,
        `Due: ${payload.doOn ?? 'none'}`,
        `Reminder: ${reminder?.fireAt ?? 'none'}`,
      ];
      const action: ActionRow = {
        id: actionId,
        version: 1,
        payload,
        operationKey,
        requestHash,
        approval: { actor: 'owner', at: now, previewText: previewLines.join('\n') },
        state: 'queued',
        attemptCount: 0,
        nextAttemptAt: now,
        claimId: null,
        leaseUntil: null,
        receipt: null,
        error: null,
        createdAt: now,
        updatedAt: now,
      };
      insertTask(db, task);
      insertPlan(db, plan);
      if (reminder) insertReminder(db, reminder);
      insertApprovedAction(action);
      insertChange(db, {
        actor: 'owner', mutationKey: `owner:task-create:${task.id}:1`, entityKind: 'task', entityId: task.id,
        entityVersion: 1, operation: 'upsert', snapshot: taskSnapshot(task),
        details: { actionId: action.id, destination: input.destination }, at: now,
      });
      insertChange(db, {
        actor: 'owner', mutationKey: `owner:task-create-plan:${task.id}:1`, entityKind: 'task-plan', entityId: task.id,
        entityVersion: 1, operation: 'upsert', snapshot: planSnapshot(plan),
        details: { actionId: action.id }, at: now,
      });
      insertChange(db, {
        actor: 'owner', mutationKey: `owner:action:${action.id}:1`, entityKind: 'action', entityId: action.id,
        entityVersion: 1, operation: 'upsert', snapshot: actionSnapshot(action),
        details: { destinationName: input.destinationName, clickApproval: true }, at: now,
      });
      if (reminder) {
        insertChange(db, {
          actor: 'owner', mutationKey: `owner:task-create-reminder:${reminder.id}:1`, entityKind: 'reminder',
          entityId: reminder.id, entityVersion: 1, operation: 'upsert', snapshot: reminderSnapshot(reminder),
          details: { actionId: action.id, taskId: task.id }, at: now,
        });
      }

      if (inbox) {
        const version = inbox.version + 1;
        db.prepare(`UPDATE inbox_items SET version=?, state='resolved', outcome='task', task_id=?,
          snoozed_until=NULL, updated_at=? WHERE id=? AND version=?`).run(version, task.id, now, inbox.id, inbox.version);
        const resolved = getInboxItem(inbox.id);
        if (!resolved) throw new Error('Resolved Inbox item disappeared');
        insertChange(db, {
          actor: 'owner', mutationKey: `owner:inbox-task:${inbox.id}:${version}`, entityKind: 'inbox', entityId: inbox.id,
          entityVersion: version, operation: 'transition', snapshot: inboxSnapshot(resolved),
          details: { before: inbox.state, after: 'resolved', outcome: 'task', taskId: task.id }, at: now,
        });
        inbox = resolved;
      }

      db.exec('COMMIT');
      return { outcome: 'queued', task, plan, action, inbox, reminder };
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  function recoverExpiredTaskCreateActions(now: string): number {
    const rows = db.prepare(`SELECT * FROM actions
      WHERE kind IN ('task-create', 'task-migration') AND state='running'
        AND lease_until IS NOT NULL AND lease_until<=?`).all(now) as Record<string, unknown>[];
    let recovered = 0;
    for (const row of rows) {
      const parsed = actionFromSql(row);
      const action = asTaskCreateAction(parsed);
      if (!action) continue;
      transitionTaskCreateAction(
        action,
        'unknown',
        now,
        action.receipt,
        'The create worker stopped after dispatch may have begun. Reconciliation is required before any new insert.',
        now,
      );
      recovered += 1;
    }
    return recovered;
  }

  function migrationHermesSourcesAreCurrent(action: TaskCreateAction): boolean {
    if (action.payload.kind !== 'task-migration') return true;
    const sources = [action.payload.source, ...(action.payload.sourceAliases ?? [])]
      .filter(source => source.kind === 'hermes');
    if (sources.length === 0) return true;
    const sync = db.prepare("SELECT state, board_slug FROM hermes_sync_state WHERE id=1").get() as
      Record<string, unknown> | undefined;
    if (sync?.state !== 'connected' || sync.board_slug !== 'personal-tasks') return false;
    return sources.every(source => {
      if (source.kind !== 'hermes' || source.boardSlug !== 'personal-tasks') return false;
      const mirror = db.prepare(`SELECT remote_version FROM hermes_task_mirrors
        WHERE board_slug=? AND task_id=?`).get(source.boardSlug, source.taskId) as Record<string, unknown> | undefined;
      return mirror?.remote_version === source.version;
    });
  }

  function claimNextTaskCreateAction(now: string, leaseMilliseconds: number): TaskCreateClaim | null {
    db.exec('BEGIN IMMEDIATE');
    try {
      recoverExpiredTaskCreateActions(now);
      const row = db.prepare(`SELECT candidate.* FROM actions AS candidate
        WHERE candidate.kind IN ('task-create', 'task-migration')
          AND (
            candidate.state='queued' OR candidate.state='unknown' OR
            (candidate.state='failed' AND candidate.next_attempt_at IS NOT NULL)
          )
          AND candidate.next_attempt_at IS NOT NULL AND candidate.next_attempt_at<=?
          AND NOT EXISTS (
            SELECT 1 FROM actions AS active
            WHERE active.task_id=candidate.task_id AND active.id<>candidate.id AND active.state='running'
              AND active.lease_until>?
          )
        ORDER BY candidate.created_at, candidate.id LIMIT 1`).get(now, now) as Record<string, unknown> | undefined;
      const parsed = row ? actionFromSql(row) : null;
      const action = asTaskCreateAction(parsed);
      if (!action) {
        db.exec('COMMIT');
        return null;
      }
      const task = getTask(action.payload.taskId);
      if (!task || task.binding.kind !== 'pending' || task.binding.createActionId !== action.id) {
        transitionTaskCreateAction(action, 'conflict', now, action.receipt,
          'The pending task changed before its create action could run.');
        db.exec('COMMIT');
        return null;
      }
      if (action.state !== 'unknown' && !migrationHermesSourcesAreCurrent(action)) {
        transitionTaskCreateAction(action, 'conflict', now, action.receipt,
          'The approved Hermes migration source changed before Google creation. Review a new preview.');
        db.exec('COMMIT');
        return null;
      }
      const mode = action.state === 'unknown' ? 'reconcile' as const : 'create' as const;
      const claimId = randomUUID();
      const leaseUntil = new Date(Date.parse(now) + leaseMilliseconds).toISOString();
      const version = action.version + 1;
      db.prepare(`UPDATE actions SET version=?, state='running', attempt_count=attempt_count+1,
        next_attempt_at=NULL, claim_id=?, lease_until=?, error=NULL, updated_at=? WHERE id=? AND version=?`).run(
        version, claimId, leaseUntil, now, action.id, action.version,
      );
      const claimed = getAction(action.id);
      const claimedCreate = asTaskCreateAction(claimed);
      if (!claimedCreate) throw new Error('Claimed task create disappeared');
      insertChange(db, {
        actor: 'system', mutationKey: `system:task-create-claim:${action.id}:${version}`, entityKind: 'action',
        entityId: action.id, entityVersion: version, operation: 'transition', snapshot: actionSnapshot(claimedCreate),
        details: { before: action.state, after: 'running', mode, attempt: claimedCreate.attemptCount }, at: now,
      });
      db.exec('COMMIT');
      return {
        action: claimedCreate,
        mode,
      };
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  function settleTaskCreateAction(
    id: string,
    claimId: string,
    result: TaskCreateSettlement,
    now: string,
  ): ActionRow | null {
    db.exec('BEGIN IMMEDIATE');
    try {
      const parsed = getAction(id);
      const action = asTaskCreateAction(parsed);
      if (!action) {
        db.exec('ROLLBACK');
        return null;
      }
      if (action.state !== 'running' || action.claimId !== claimId) {
        const task = getTask(action.payload.taskId);
        const sameSettledCreate = result.outcome === 'succeeded' && task?.binding.kind === createProvider(action) &&
          task.binding.ref.externalId === result.externalId &&
          (action.state === 'succeeded' || action.state === 'conflict');
        if (sameSettledCreate) {
          db.exec('COMMIT');
          return action;
        }
        db.exec('ROLLBACK');
        return null;
      }

      let settled: ActionRow;
      const todoist = createProvider(action) === 'todoist';
      const retryCap = todoist ? TODOIST_RETRY_CAP_MS : 60_000;
      if (result.outcome === 'succeeded') {
        const readback = taskCreateReadback(action, result.current);
        const effect = !result.externalId ? 'unknown' as const : TASK_CREATE_WORKER_EFFECT[readback];
        switch (effect) {
          case 'unknown':
            settled = transitionTaskCreateAction(action, 'unknown', now, {
              ...action.receipt,
              providerId: result.externalId || null,
              candidateExternalId: result.externalId || null,
              verifiedAt: now,
            }, `${createOwner(action)} returned an incomplete create readback. Reconciliation is required.`, now);
            break;
          case 'conflict':
            settled = bindCreatedTask(
              action,
              result.externalId,
              result.current,
              now,
              'worker',
              `The created ${createOwner(action)} task changed before reconciliation completed. Review its current values.`,
            );
            break;
          case 'bind':
            settled = bindCreatedTask(action, result.externalId, result.current, now, 'worker', null);
            break;
          default: {
            const unreachable: never = effect;
            throw new Error(`Unhandled worker readback effect ${String(unreachable)}`);
          }
        }
      } else if (result.outcome === 'unknown') {
        const nextAttemptAt = new Date(Date.parse(now) + Math.min(retryCap, 2_000 * 2 ** Math.min(todoist ? 10 : 5, action.attemptCount))).toISOString();
        settled = transitionTaskCreateAction(action, 'unknown', now, {
          ...action.receipt,
          ...(result.candidateExternalId ? { candidateExternalId: result.candidateExternalId } : {}),
          lastCheckedAt: now,
        }, result.notice, nextAttemptAt);
      } else if (result.outcome === 'conflict') {
        settled = transitionTaskCreateAction(action, 'conflict', now, {
          candidates: result.candidates,
          verifiedAt: now,
        }, result.notice);
      } else {
        const nextAttemptAt = result.retryable && (todoist || action.attemptCount < 5)
          ? new Date(Date.parse(now) + Math.min(retryCap, 1_000 * 2 ** Math.max(0, action.attemptCount - 1))).toISOString()
          : null;
        settled = transitionTaskCreateAction(action, 'failed', now, null, result.notice, nextAttemptAt);
      }
      db.exec('COMMIT');
      return settled;
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  return { queueTaskCreateAction, claimNextTaskCreateAction, settleTaskCreateAction };
}
