import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ActionRow, MigrationPayload, TaskRow } from '../src/row-model.ts';
import { canonicalJson } from './canonical-json.ts';
import { createActionRows } from './row-actions.ts';
import { actionSnapshot } from './row-action-records.ts';
import { taskRowFromSql, taskSnapshot } from './row-records.ts';
import type { TaskStatusRemoteSnapshot } from './row-task-status.ts';
import { createTaskRows } from './row-tasks.ts';
import { insertChange } from './row-writes.ts';

export type TaskCreateRemoteSnapshot = Omit<TaskStatusRemoteSnapshot, 'version'> & { version: string };

type TaskCreateActionPayload =
  | Extract<ActionRow['payload'], { kind: 'task-create' }>
  | (MigrationPayload & { operation: 'create'; nonce: string });

export type TaskCreateAction = ActionRow & { payload: TaskCreateActionPayload };

export type TaskCreateReadback = 'approved' | 'awaiting-completion' | 'changed' | 'unsafe';

export function taskCreateReadback(
  action: TaskCreateAction,
  current: Pick<TaskStatusRemoteSnapshot, 'title' | 'notes' | 'state' | 'completedAt' | 'dueOn' | 'version' | 'completionWritable'>,
): TaskCreateReadback {
  const desiredState = action.payload.kind === 'task-migration' && action.payload.completeAfterCreate ? 'completed' : 'open';
  if (!current.version || !current.completionWritable || (current.state === 'open' && current.completedAt !== null)) {
    return 'unsafe';
  }
  if (desiredState === 'completed' && current.state === 'open') return 'awaiting-completion';
  if (current.state !== desiredState || current.title !== action.payload.title ||
    current.notes !== action.payload.notes || current.dueOn !== action.payload.doOn) {
    return 'changed';
  }
  return 'approved';
}

export function asTaskCreateAction(action: ActionRow | null): TaskCreateAction | null {
  if (!action) return null;
  if (action.payload.kind === 'task-create') return action as TaskCreateAction;
  if (action.payload.kind === 'task-migration' && action.payload.operation === 'create' &&
    typeof action.payload.nonce === 'string') return action as TaskCreateAction;
  return null;
}

export function hasTaskCreateMarker(notes: string | null | undefined, nonce: string): boolean {
  if (typeof notes !== 'string') return false;
  const marker = `Fox-Focus-ID: ${nonce}`;
  return notes.split(/\r\n|\r|\n/).some(line => line === marker);
}

// creates approved before new tasks moved to Todoist carry no provider and still settle in Google
export function createProvider(action: TaskCreateAction): 'google' | 'todoist' {
  return action.payload.kind === 'task-create' && action.payload.provider === 'todoist' ? 'todoist' : 'google';
}

export const createOwner = (action: TaskCreateAction) => createProvider(action) === 'todoist' ? 'Todoist' : 'Google';

export function createTaskBindingRows(db: DatabaseSync) {
  const { getAction } = createActionRows(db);
  const { getTask } = createTaskRows(db);

  function transitionTaskCreateAction(
    action: TaskCreateAction,
    state: 'succeeded' | 'failed' | 'conflict' | 'unknown',
    now: string,
    receipt: Record<string, unknown> | null,
    error: string | null,
    nextAttemptAt: string | null = null,
    actor: 'provider' | 'system' = 'system',
  ): ActionRow {
    const version = action.version + 1;
    db.prepare(`UPDATE actions SET version=?, state=?, next_attempt_at=?, claim_id=NULL, lease_until=NULL,
      receipt_json=?, error=?, updated_at=? WHERE id=? AND version=?`).run(
      version, state, nextAttemptAt, receipt ? canonicalJson(receipt) : null, error, now, action.id, action.version,
    );
    const next = getAction(action.id);
    if (!next) throw new Error('Task create action disappeared');
    insertChange(db, {
      actor, mutationKey: `${actor}:task-create-action:${action.id}:${version}`, entityKind: 'action',
      entityId: action.id, entityVersion: version, operation: 'transition', snapshot: actionSnapshot(next),
      details: { before: action.state, after: state }, at: now,
    });
    return next;
  }

  function bindCreatedTask(
    action: TaskCreateAction,
    externalId: string,
    current: TaskStatusRemoteSnapshot,
    now: string,
    via: 'worker' | 'snapshot',
    forceConflict: string | null = null,
  ): ActionRow {
    const provider = createProvider(action);
    const owner = createOwner(action);
    const task = getTask(action.payload.taskId);
    if (!task) {
      return transitionTaskCreateAction(action, 'conflict', now, null, 'The pending task no longer exists.', null, 'provider');
    }
    const occupiedRow = db.prepare(`SELECT * FROM tasks WHERE binding_kind=? AND account_id=? AND list_id=? AND external_id=?`)
      .get(provider, action.payload.destination.accountId, action.payload.destination.listId, externalId) as Record<string, unknown> | undefined;
    const occupied = occupiedRow ? taskRowFromSql(occupiedRow) : null;
    if (occupied && occupied.id !== task.id) {
      return transitionTaskCreateAction(action, 'conflict', now, {
        providerId: externalId, matchingTaskId: occupied.id, verifiedAt: now, via,
      }, `The created ${owner} task is already bound to another Fox Focus row.`, null, 'provider');
    }
    if (task.binding.kind !== 'pending' && !(
      task.binding.kind === provider && task.binding.ref.accountId === action.payload.destination.accountId &&
      task.binding.ref.listId === action.payload.destination.listId && task.binding.ref.externalId === externalId
    )) {
      return transitionTaskCreateAction(action, 'conflict', now, { providerId: externalId, verifiedAt: now, via },
        'The pending task binding changed before creation was confirmed.', null, 'provider');
    }

    const syncRow = provider === 'todoist' ? undefined : db.prepare(`SELECT container_name, connection_generation FROM sync_state
      WHERE provider='google' AND resource_kind='task-list' AND account_id=?
        AND container_id=? AND state='fresh' AND successful_fetch_at IS NOT NULL`).get(
      action.payload.destination.accountId,
      action.payload.destination.listId,
    ) as Record<string, unknown> | undefined;
    const destinationUnavailable = provider === 'google' && via === 'worker' && !syncRow;
    const observed: NonNullable<TaskRow['observed']> = {
      title: current.title,
      notes: current.notes,
      status: current.state,
      completedAt: current.completedAt,
      doOn: current.dueOn,
      parentId: current.parentId,
      position: current.position,
      sourceUrl: current.sourceUrl,
      etag: current.version,
      observedAt: current.updatedAt ?? now,
      completionWritable: current.completionWritable,
    };
    const taskVersion = task.version + 1;
    db.prepare(`UPDATE tasks SET version=?, binding_kind=?, account_id=?, list_id=?, external_id=?,
      create_action_id=NULL, legacy_source_json=NULL, title=?, notes=?, status=?, completed_at=?, do_on=?,
      parent_id=?, position=?, source_url=?, etag=?, observed_at=?, completion_writable=?, unavailable_at=?,
      updated_at=? WHERE id=? AND version=?`).run(
      taskVersion,
      provider,
      action.payload.destination.accountId,
      action.payload.destination.listId,
      externalId,
      observed.title,
      observed.notes,
      observed.status,
      observed.completedAt,
      observed.doOn,
      observed.parentId,
      observed.position,
      observed.sourceUrl,
      observed.etag,
      observed.observedAt,
      observed.completionWritable ? 1 : 0,
      destinationUnavailable ? now : null,
      now,
      task.id,
      task.version,
    );
    const bound = getTask(task.id);
    if (!bound) throw new Error('Bound task disappeared');

    if (typeof syncRow?.connection_generation === 'string') {
      db.prepare(`INSERT INTO provider_records (
        provider, account_id, connection_id, kind, container_id, container_name, external_id, title, status,
        starts_at, ends_at, starts_on, ends_on, all_day, due_on, completed_at, source_updated_at,
        source_version, completion_writable, source_url, source_time_zone, notes, parent_id, position,
        imported_at, sync_marker, deleted_at
      ) VALUES ('google', ?, ?, 'task', ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, 0, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(provider, kind, account_id, container_id, external_id) DO UPDATE SET
        connection_id=excluded.connection_id, container_name=excluded.container_name, title=excluded.title,
        status=excluded.status, due_on=excluded.due_on, completed_at=excluded.completed_at,
        source_updated_at=excluded.source_updated_at, source_version=excluded.source_version,
        completion_writable=excluded.completion_writable, source_url=excluded.source_url, notes=excluded.notes,
        parent_id=excluded.parent_id, position=excluded.position, imported_at=excluded.imported_at,
        deleted_at=excluded.deleted_at`).run(
        action.payload.destination.accountId,
        syncRow.connection_generation,
        action.payload.destination.listId,
        typeof syncRow.container_name === 'string' ? syncRow.container_name : action.payload.destination.listId,
        externalId,
        observed.title,
        observed.status === 'completed' ? 'completed' : 'needsAction',
        observed.doOn,
        observed.completedAt,
        observed.observedAt,
        observed.etag,
        observed.completionWritable ? 1 : 0,
        observed.sourceUrl,
        observed.notes,
        observed.parentId,
        observed.position,
        now,
        randomUUID(),
      );
    }
    insertChange(db, {
      actor: 'provider', mutationKey: `provider:task-create-bind:${task.id}:${taskVersion}`, entityKind: 'task',
      entityId: task.id, entityVersion: taskVersion, operation: 'transition', snapshot: taskSnapshot(bound),
      details: { actionId: action.id, externalId, via, destinationUnavailable }, at: now,
    });

    const conflict = forceConflict ?? (destinationUnavailable
      ? 'The destination list disappeared while Google task creation was being confirmed.'
      : null);
    const migrationMapping = action.payload.kind === 'task-migration' ? {
      migrationId: action.payload.migrationId,
      sourceKey: action.payload.sourceKey,
      localTaskId: task.id,
    } : {};
    return transitionTaskCreateAction(
      action,
      conflict ? 'conflict' : 'succeeded',
      now,
      {
        ...migrationMapping,
        providerId: externalId,
        verifiedAt: now,
        sourceVersion: current.version,
        via,
        destinationUnavailable,
      },
      conflict,
      null,
      'provider',
    );
  }

  return { transitionTaskCreateAction, bindCreatedTask };
}
