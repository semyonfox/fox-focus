import type { DatabaseSync } from 'node:sqlite';
import type { ReminderRow, TaskPlanRow, TaskRow } from '../src/row-model.ts';
import { prepareArrayCached, prepareCached, rollbackOpenTransaction } from './db-perf.ts';
import { listRemindersFast } from './row-readers.ts';
import { planSnapshot, reminderFromSql, taskPlanFromSql, taskRowFromSql } from './row-records.ts';
import { insertChange } from './row-writes.ts';
import { jsonRecord, numberOrNull, stringOrNull } from './sql-values.ts';

export function createTaskRows(db: DatabaseSync) {
  function taskRows(todoist?: { accountId: string; seen: ReadonlySet<string> }): TaskRow[] {
    const select = `SELECT id, version, binding_kind, account_id, list_id, external_id, create_action_id, legacy_source_json,
        title, notes, status, completed_at, do_on, parent_id, position, source_url, etag, observed_at,
        completion_writable, unavailable_at, intent_version, origin_inbox_id, created_at, updated_at
      FROM tasks`;
    const rows = todoist
      ? prepareArrayCached(db, `${select} WHERE binding_kind='todoist'
          AND (unavailable_at IS NULL OR (account_id=? AND external_id IN (SELECT value FROM json_each(?))))`)
          .all(todoist.accountId, JSON.stringify([...todoist.seen]))
      : prepareArrayCached(db, `${select} ORDER BY created_at DESC, id`).all();
    const out: TaskRow[] = [];
    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i]!;
      const id = r[0], version = r[1], kind = r[2], intentVersion = r[20], createdAt = r[22], updatedAt = r[23];
      if (typeof id !== 'string' || typeof version !== 'number' || typeof kind !== 'string' ||
        typeof intentVersion !== 'number' || typeof createdAt !== 'string' || typeof updatedAt !== 'string') continue;
      const binding = (kind === 'google' || kind === 'todoist') && typeof r[3] === 'string' &&
          typeof r[4] === 'string' && typeof r[5] === 'string'
        ? { kind: kind === 'google' ? 'google' as const : 'todoist' as const, ref: { accountId: r[3], listId: r[4], externalId: r[5] } }
        : kind === 'pending' && typeof r[3] === 'string' && typeof r[4] === 'string' && typeof r[6] === 'string'
          ? { kind: 'pending' as const, destination: { accountId: r[3], listId: r[4] }, createActionId: r[6] }
          : kind === 'legacy'
            ? { kind: 'legacy' as const, source: jsonRecord(r[7]) ?? {} }
            : null;
      if (!binding) continue;
      const observedAt = r[17];
      const observed: TaskRow['observed'] = observedAt === null
        ? null
        : typeof r[8] === 'string' && (r[10] === 'open' || r[10] === 'completed') && typeof observedAt === 'string'
          ? {
              title: r[8],
              notes: stringOrNull(r[9]),
              status: r[10],
              completedAt: stringOrNull(r[11]),
              doOn: stringOrNull(r[12]),
              parentId: stringOrNull(r[13]),
              position: stringOrNull(r[14]),
              sourceUrl: stringOrNull(r[15]),
              etag: stringOrNull(r[16]),
              observedAt,
              completionWritable: r[18] === 1,
            }
          : null;
      if (observedAt !== null && !observed) continue;
      out.push({
        id,
        version,
        binding,
        observed,
        unavailableAt: stringOrNull(r[19]),
        intentVersion,
        originInboxId: stringOrNull(r[21]),
        createdAt,
        updatedAt,
      });
    }
    return out;
  }

  function listTasks(): TaskRow[] {
    return taskRows();
  }

  function listTodoistRowsForSnapshot(accountId: string, seen: ReadonlySet<string>): TaskRow[] {
    return taskRows({ accountId, seen });
  }

  function getTask(id: string): TaskRow | null {
    const row = prepareCached(db, 'SELECT * FROM tasks WHERE id=?').get(id) as Record<string, unknown> | undefined;
    return row ? taskRowFromSql(row) : null;
  }

  function listTaskPlans(): TaskPlanRow[] {
    const rows = prepareArrayCached(
      db,
      'SELECT task_id, version, priority, waiting, deadline_on, planned_on, planned_at, estimate_minutes, created_at, updated_at FROM task_plans ORDER BY task_id',
    ).all();
    const out: TaskPlanRow[] = [];
    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i]!;
      if (typeof r[0] !== 'string' || typeof r[1] !== 'number' ||
        (r[2] !== 'low' && r[2] !== 'medium' && r[2] !== 'high') ||
        (r[3] !== 0 && r[3] !== 1) || typeof r[8] !== 'string' || typeof r[9] !== 'string') continue;
      out.push({
        taskId: r[0],
        version: r[1],
        priority: r[2],
        waiting: r[3] === 1,
        deadlineOn: stringOrNull(r[4]),
        plannedOn: stringOrNull(r[5]),
        plannedAt: stringOrNull(r[6]),
        estimateMinutes: numberOrNull(r[7]),
        createdAt: r[8],
        updatedAt: r[9],
      });
    }
    return out;
  }

  function getTaskPlan(taskId: string): TaskPlanRow | null {
    const row = prepareCached(db, 'SELECT * FROM task_plans WHERE task_id=?').get(taskId) as Record<string, unknown> | undefined;
    return row ? taskPlanFromSql(row) : null;
  }

  function listReminders(): ReminderRow[] {
    return listRemindersFast(db);
  }

  function getReminder(id: string): ReminderRow | null {
    const row = prepareCached(db, 'SELECT * FROM reminders WHERE id=? AND fire_at IS NOT NULL')
      .get(id) as Record<string, unknown> | undefined;
    return row ? reminderFromSql(row) : null;
  }

  function updateTaskPlan(taskId: string, expectedVersion: number, input: Omit<TaskPlanRow, 'taskId' | 'version' | 'createdAt' | 'updatedAt'>, now: string): TaskPlanRow | null {
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = getTaskPlan(taskId);
      if (!current || current.version !== expectedVersion) {
        db.exec('ROLLBACK');
        return null;
      }
      const next: TaskPlanRow = { ...current, ...input, version: current.version + 1, updatedAt: now };
      const result = db.prepare(`UPDATE task_plans SET version=?, priority=?, waiting=?, deadline_on=?, planned_on=?,
        planned_at=?, estimate_minutes=?, updated_at=? WHERE task_id=? AND version=?`).run(
        next.version, next.priority, next.waiting ? 1 : 0, next.deadlineOn, next.plannedOn,
        next.plannedAt, next.estimateMinutes, next.updatedAt, taskId, expectedVersion,
      );
      if (result.changes !== 1) {
        db.exec('ROLLBACK');
        return null;
      }
      insertChange(db, {
        actor: 'owner', mutationKey: `owner:task-plan:${taskId}:${next.version}`, entityKind: 'task-plan', entityId: taskId,
        entityVersion: next.version, operation: 'upsert', snapshot: planSnapshot(next),
        details: { expectedVersion }, at: now,
      });
      db.exec('COMMIT');
      return getTaskPlan(taskId);
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  return { listTasks, listTodoistRowsForSnapshot, getTask, listTaskPlans, getTaskPlan, listReminders, getReminder, updateTaskPlan };
}
