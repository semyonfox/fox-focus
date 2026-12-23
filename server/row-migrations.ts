import type { DatabaseSync } from 'node:sqlite';
import type { ActionRow, ReminderRow, TaskMigrationPreviewItem } from '../src/row-model.ts';
import { prepareArrayCached } from './db-perf.ts';
import { actionFromSql } from './row-action-records.ts';
import { jsonRecordValue, planSnapshot, reminderSnapshot } from './row-records.ts';
import { createTaskRows } from './row-tasks.ts';
import { insertChange } from './row-writes.ts';
import { jsonRecord } from './sql-values.ts';

export type TaskMigrationApprovalResult =
  | { outcome: 'queued' | 'replayed'; migrationId: string; actions: ActionRow[] }
  | { outcome: 'conflict'; migrationId: string; actions: ActionRow[] };

// the preview and its approval must build this the same way, since approval compares their hashes
export function migrationReminders(reminders: readonly ReminderRow[], taskId: string): TaskMigrationPreviewItem['preservedReminders'] {
  return reminders
    .filter(reminder => reminder.target.kind === 'task' && reminder.target.id === taskId)
    .map(reminder => ({
      id: reminder.id,
      version: reminder.version,
      fireAt: reminder.fireAt,
      state: reminder.state,
    }))
    .sort((first, second) => first.id.localeCompare(second.id));
}

export function createMigrationRows(db: DatabaseSync) {
  const { getTaskPlan } = createTaskRows(db);

  function migrationActions(migrationId: string): ActionRow[] {
    const rows = db.prepare(`SELECT * FROM actions
      WHERE kind='task-migration' AND json_extract(payload_json, '$.migrationId')=?
      ORDER BY created_at, id`).all(migrationId) as Record<string, unknown>[];
    return rows.flatMap(row => {
      const action = actionFromSql(row);
      return action?.payload.kind === 'task-migration' ? [action] : [];
    });
  }

  function listTaskMigrationRuns(limit = 20): Array<{ migrationId: string; updatedAt: string }> {
    const safeLimit = Math.max(1, Math.min(limit, 100));
    const rows = db.prepare(`SELECT json_extract(payload_json, '$.migrationId') AS migration_id,
        MAX(updated_at) AS updated_at
      FROM actions WHERE kind='task-migration'
      GROUP BY json_extract(payload_json, '$.migrationId')
      ORDER BY updated_at DESC, migration_id DESC LIMIT ?`).all(safeLimit) as Record<string, unknown>[];
    return rows.flatMap(row =>
      typeof row.migration_id === 'string' && /^migration-[a-f0-9]{32}$/.test(row.migration_id) &&
      typeof row.updated_at === 'string'
        ? [{ migrationId: row.migration_id, updatedAt: row.updated_at }]
        : []);
  }

  function migratedHermesTaskIds(boardSlug: string): Set<string> {
    const ids = new Set<string>();
    if (!boardSlug || boardSlug.length > 200) return ids;
    const rows = prepareArrayCached(
      db,
      `SELECT payload_json FROM actions
       WHERE kind='task-migration' AND state IN ('queued', 'running', 'unknown', 'succeeded', 'failed', 'conflict')`,
    ).all();
    for (let i = 0; i < rows.length; i += 1) {
      const payload = jsonRecord(rows[i]![0]);
      if (!payload) continue;
      const src = jsonRecordValue(payload.source);
      if (src?.kind === 'hermes' && src.boardSlug === boardSlug && typeof src.taskId === 'string') ids.add(src.taskId);
      if (boardSlug === 'personal-tasks') {
        const snap = jsonRecordValue(payload.sourceSnapshot);
        const rel = jsonRecordValue(snap?.relatedHermes);
        if (typeof rel?.id === 'string') ids.add(rel.id);
      }
      if (Array.isArray(payload.sourceAliases)) {
        for (const alias of payload.sourceAliases) {
          const item = jsonRecordValue(alias);
          if (item?.kind === 'hermes' && item.boardSlug === boardSlug && typeof item.taskId === 'string') ids.add(item.taskId);
        }
      }
    }
    return ids;
  }

  function isHermesTaskCoveredByMigration(boardSlug: string, taskId: string): boolean {
    if (!boardSlug || !taskId || boardSlug.length > 200 || taskId.length > 200) return false;
    return migratedHermesTaskIds(boardSlug).has(taskId);
  }

  function updateMigrationPlan(taskId: string, desired: TaskMigrationPreviewItem['plan'], now: string, actionId: string): void {
    const current = getTaskPlan(taskId);
    if (!current) throw new Error('Migration task plan is missing');
    const same = current.priority === desired.priority && current.waiting === desired.waiting &&
      current.deadlineOn === desired.deadlineOn && current.plannedOn === desired.plannedOn &&
      current.plannedAt === desired.plannedAt && current.estimateMinutes === desired.estimateMinutes;
    if (same) return;
    const version = current.version + 1;
    db.prepare(`UPDATE task_plans SET version=?, priority=?, waiting=?, deadline_on=?, planned_on=?, planned_at=?,
      estimate_minutes=?, updated_at=? WHERE task_id=? AND version=?`).run(
      version,
      desired.priority,
      desired.waiting ? 1 : 0,
      desired.deadlineOn,
      desired.plannedOn,
      desired.plannedAt,
      desired.estimateMinutes,
      now,
      taskId,
      current.version,
    );
    const next = getTaskPlan(taskId);
    if (!next) throw new Error('Migration task plan disappeared');
    insertChange(db, {
      actor: 'owner', mutationKey: `owner:task-migration-plan:${actionId}:${version}`, entityKind: 'task-plan',
      entityId: taskId, entityVersion: version, operation: 'upsert', snapshot: planSnapshot(next),
      details: { actionId, migration: true }, at: now,
    });
  }

  function addMigrationReminder(
    taskId: string,
    reminder: TaskMigrationPreviewItem['reminder'],
    now: string,
    actionId: string,
  ): void {
    if (!reminder) return;
    const existing = db.prepare('SELECT * FROM reminders WHERE id=?').get(reminder.id) as Record<string, unknown> | undefined;
    if (existing) {
      if (existing.target_kind !== 'task' || existing.target_id !== taskId || existing.fire_at !== reminder.fireAt) {
        throw new Error('Migration reminder identity is already in use');
      }
      return;
    }
    const row: ReminderRow = {
      id: reminder.id,
      version: 1,
      target: { kind: 'task', id: taskId },
      fireAt: reminder.fireAt,
      state: 'scheduled',
      createdAt: now,
      updatedAt: now,
    };
    db.prepare(`INSERT INTO reminders (
      id, version, target_kind, target_id, fire_at, state, legacy_json, created_at, updated_at
    ) VALUES (?, 1, 'task', ?, ?, 'scheduled', NULL, ?, ?)`).run(
      row.id,
      taskId,
      row.fireAt,
      now,
      now,
    );
    insertChange(db, {
      actor: 'owner', mutationKey: `owner:task-migration-reminder:${actionId}`, entityKind: 'reminder',
      entityId: row.id, entityVersion: 1, operation: 'upsert', snapshot: reminderSnapshot(row),
      details: { actionId, migration: true }, at: now,
    });
  }

  return {
    migrationActions,
    listTaskMigrationRuns,
    migratedHermesTaskIds,
    isHermesTaskCoveredByMigration,
    updateMigrationPlan,
    addMigrationReminder,
  };
}
