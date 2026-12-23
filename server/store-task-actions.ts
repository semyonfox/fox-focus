import type { DatabaseSync } from 'node:sqlite';
import { isPrototypeData, type Task } from '../src/model.ts';
import { rollbackOpenTransaction } from './db-perf.ts';
import {
  rowToTaskAction,
  TASK_ACTION_LEASE_MS,
  type Snapshot,
  type TaskActionRequest,
  type TaskActionStatus,
} from './store-records.ts';

export function createTaskActionRows(db: DatabaseSync, read: () => Snapshot) {
  function createTaskAction(request: Omit<TaskActionRequest, 'status' | 'approvedAt' | 'finishedAt' | 'attemptCount' | 'leaseExpiresAt' | 'result' | 'lastError'>): TaskActionRequest {
    const existingRow = db.prepare('SELECT * FROM task_action_requests WHERE idempotency_key=?')
      .get(request.idempotencyKey) as Record<string, unknown> | undefined;
    const existing = rowToTaskAction(existingRow);
    if (existing) return existing;
    db.prepare(`INSERT INTO task_action_requests (
      id, idempotency_key, task_id, provider, connection_id, container_id, external_id, desired_state,
      expected_version, workspace_revision, before_json, after_json, status, created_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'awaiting_approval', ?, ?)`).run(
      request.id,
      request.idempotencyKey,
      request.taskId,
      request.provider,
      request.connectionId,
      request.containerId,
      request.externalId,
      request.desiredState,
      request.expectedVersion,
      request.workspaceRevision,
      JSON.stringify(request.before),
      JSON.stringify(request.after),
      request.createdAt,
      request.expiresAt,
    );
    const created = getTaskAction(request.id);
    if (!created) throw new Error('Task action request was not stored');
    return created;
  }

  function getTaskAction(id: string): TaskActionRequest | null {
    return rowToTaskAction(db.prepare('SELECT * FROM task_action_requests WHERE id=?').get(id) as Record<string, unknown> | undefined);
  }

  function listTaskActions(taskId?: string, limit = 100): TaskActionRequest[] {
    const safeLimit = Math.max(1, Math.min(limit, 500));
    const rows = taskId
      ? db.prepare('SELECT * FROM task_action_requests WHERE task_id=? ORDER BY created_at DESC LIMIT ?').all(taskId, safeLimit)
      : db.prepare('SELECT * FROM task_action_requests ORDER BY created_at DESC LIMIT ?').all(safeLimit);
    return (rows as Record<string, unknown>[]).flatMap(row => {
      const action = rowToTaskAction(row);
      return action ? [action] : [];
    });
  }

  function hasRunningTaskAction(taskId: string, now: string, excludedId?: string): boolean {
    const row = excludedId
      ? db.prepare(`SELECT 1 AS active FROM task_action_requests
          WHERE task_id=? AND id<>? AND status='running' AND (lease_expires_at IS NULL OR lease_expires_at>?) LIMIT 1`)
        .get(taskId, excludedId, now) as Record<string, unknown> | undefined
      : db.prepare(`SELECT 1 AS active FROM task_action_requests
          WHERE task_id=? AND status='running' AND (lease_expires_at IS NULL OR lease_expires_at>?) LIMIT 1`)
        .get(taskId, now) as Record<string, unknown> | undefined;
    return row?.active === 1;
  }

  function beginTaskAction(id: string, now: string, retry = false): {
    outcome: 'started' | 'conflict';
    action: TaskActionRequest;
    snapshot: Snapshot;
  } | null {
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = getTaskAction(id);
      const staleRunning = current?.status === 'running' && current.leaseExpiresAt !== null && current.leaseExpiresAt <= now;
      const allowed = current?.status === 'awaiting_approval' || (retry && (current?.status === 'failed' || staleRunning));
      if (!current || !allowed) {
        db.exec('ROLLBACK');
        return null;
      }
      const snapshot = read();
      const rejectPreview = (reason: string) => {
        db.prepare(`UPDATE task_action_requests SET status='conflict', finished_at=?, lease_expires_at=NULL,
          result_json=?, last_error=? WHERE id=?`).run(now, JSON.stringify({ retryable: false }), reason, id);
        db.exec('COMMIT');
        const action = getTaskAction(id);
        if (!action) throw new Error('Task action disappeared');
        return { outcome: 'conflict' as const, action, snapshot: read() };
      };
      if (retry) {
        const actionRow = db.prepare('SELECT rowid AS ordinal FROM task_action_requests WHERE id=?')
          .get(current.id) as Record<string, unknown> | undefined;
        const newerIntent = typeof actionRow?.ordinal === 'number'
          ? db.prepare(`SELECT 1 AS present FROM task_action_requests
              WHERE task_id=? AND rowid>? AND status<>'awaiting_approval' LIMIT 1`)
            .get(current.taskId, actionRow.ordinal) as Record<string, unknown> | undefined
          : undefined;
        if (newerIntent?.present === 1) {
          return rejectPreview('A newer task status intent replaced this failed update. Use the current checkbox state.');
        }
      }
      if (current.status === 'awaiting_approval' && current.expiresAt <= now) {
        return rejectPreview('The approval preview expired. Create and review a new preview.');
      }
      if (current.status === 'awaiting_approval' && snapshot.revision !== current.workspaceRevision) {
        return rejectPreview('The Fox Focus task changed after this preview. Create and review a new preview.');
      }
      if (hasRunningTaskAction(current.taskId, now, current.id)) {
        return rejectPreview('Another approved update for this task is still running. Wait for it to finish, then review the current state.');
      }
      const task = snapshot.data.tasks.find(candidate => candidate.id === current.taskId);
      const link = task?.externalLinks?.find(candidate =>
        candidate.provider === 'google_tasks' && candidate.policy === 'completion_only' &&
        candidate.connectionId === current.connectionId && candidate.containerId === current.containerId &&
        candidate.externalId === current.externalId);
      const providerRecord = db.prepare(`SELECT id, source_version FROM provider_records
        WHERE provider='google' AND kind='task' AND deleted_at IS NULL AND account_id=? AND container_id=?
          AND external_id=? AND completion_writable=1`).get(
        current.connectionId, current.containerId, current.externalId,
      ) as Record<string, unknown> | undefined;
      const changedSincePreview = current.status === 'awaiting_approval' &&
        providerRecord?.source_version !== current.expectedVersion;
      if (!task || !link || !providerRecord || changedSincePreview) {
        return rejectPreview(changedSincePreview
          ? 'The imported Google task changed after this preview. Refresh and review a new preview.'
          : 'The exact linked Google task is no longer available. Refresh and review the link.');
      }
      const completed = current.desiredState === 'completed';
      if (retry && task.completed !== completed) {
        return rejectPreview('A newer task status intent replaced this failed update. Use the current checkbox state.');
      }
      const nextTask: Task = {
        ...task,
        completed,
        state: completed ? 'done' : task.scheduledTime ? 'scheduled' : 'up-next',
        ...(completed ? { completedAt: task.completedAt ?? now } : { completedAt: undefined }),
      };
      const data = {
        ...snapshot.data,
        tasks: snapshot.data.tasks.map(candidate => candidate.id === task.id ? nextTask : candidate),
        reminders: completed
          ? snapshot.data.reminders.filter(reminder => !(reminder.targetType === 'task' && reminder.targetId === task.id))
          : snapshot.data.reminders,
      };
      if (!isPrototypeData(data)) throw new Error('Task action produced an invalid workspace');
      if (task.completed !== completed || data.reminders.length !== snapshot.data.reminders.length) {
        db.prepare('UPDATE workspace SET revision=revision+1, data=?, updated_at=? WHERE id=1')
          .run(JSON.stringify(data), now);
      }
      const leaseExpiresAt = new Date(Date.parse(now) + TASK_ACTION_LEASE_MS).toISOString();
      db.prepare(`UPDATE task_action_requests SET status='running', approved_at=COALESCE(approved_at, ?),
        finished_at=NULL, attempt_count=attempt_count+1, lease_expires_at=?, result_json=NULL, last_error=NULL WHERE id=?`)
        .run(now, leaseExpiresAt, id);
      db.exec('COMMIT');
      const action = getTaskAction(id);
      if (!action) throw new Error('Task action disappeared');
      return { outcome: 'started', action, snapshot: read() };
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  function finishTaskAction(
    id: string,
    status: Extract<TaskActionStatus, 'succeeded' | 'failed' | 'conflict'>,
    result: Record<string, unknown> | null,
    lastError: string | null,
    now: string,
  ): TaskActionRequest | null {
    db.prepare(`UPDATE task_action_requests SET status=?, finished_at=?, lease_expires_at=NULL, result_json=?, last_error=?
      WHERE id=? AND status='running'`).run(status, now, result ? JSON.stringify(result) : null, lastError, id);
    return getTaskAction(id);
  }

  function updateTaskExternalState(input: {
    taskId: string;
    connectionId: string;
    containerId: string;
    externalId: string;
    sourceStatus: string;
    sourceVersion: string | null;
    sourceUpdatedAt: string | null;
    completedAt: string | null;
    now: string;
  }): Snapshot | null {
    db.exec('BEGIN IMMEDIATE');
    try {
      const snapshot = read();
      const task = snapshot.data.tasks.find(candidate => candidate.id === input.taskId);
      if (!task) {
        db.exec('ROLLBACK');
        return null;
      }
      const links = task.externalLinks?.map(link => link.provider === 'google_tasks' &&
        link.connectionId === input.connectionId && link.containerId === input.containerId && link.externalId === input.externalId
        ? {
            ...link,
            sourceStatus: input.sourceStatus,
            ...(input.sourceVersion ? { sourceVersion: input.sourceVersion } : { sourceVersion: undefined }),
            ...(input.sourceUpdatedAt ? { sourceUpdatedAt: input.sourceUpdatedAt } : { sourceUpdatedAt: undefined }),
          }
        : link);
      const data = {
        ...snapshot.data,
        tasks: snapshot.data.tasks.map(candidate => candidate.id === task.id ? { ...task, externalLinks: links } : candidate),
      };
      if (!isPrototypeData(data)) throw new Error('Provider result produced an invalid workspace');
      db.prepare('UPDATE workspace SET revision=revision+1, data=?, updated_at=? WHERE id=1')
        .run(JSON.stringify(data), input.now);
      db.prepare(`UPDATE provider_records SET status=?, completed_at=?, source_updated_at=?, source_version=?, imported_at=?
        WHERE provider='google' AND kind='task' AND account_id=? AND container_id=? AND external_id=?`).run(
        input.sourceStatus,
        input.completedAt,
        input.sourceUpdatedAt,
        input.sourceVersion,
        input.now,
        input.connectionId,
        input.containerId,
        input.externalId,
      );
      db.exec('COMMIT');
      return read();
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  return {
    createTaskAction,
    getTaskAction,
    listTaskActions,
    hasRunningTaskAction,
    beginTaskAction,
    finishTaskAction,
    updateTaskExternalState,
  };
}
