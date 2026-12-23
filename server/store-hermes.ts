import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  hermesStatuses,
  type HermesFeed,
  type HermesMirrorSnapshot,
  type HermesStatus,
  type HermesTask,
  type HermesTaskAnnotationInput,
} from '../src/hermes-model.ts';
import { areas } from '../src/model.ts';
import { prepareCached, rollbackOpenTransaction } from './db-perf.ts';
import { createHermesMirrorCache, effectiveHermesCheckedAt, replaceHermesTasksFast } from './row-readers.ts';
import type { RowStore } from './row-store.ts';
import { stringOrNull } from './sql-values.ts';

type HermesActionRecord = {
  id: string;
  taskId: string;
  idempotencyKey: string;
  expectedVersion: number;
  approvalSummary: string;
  beforeStatus: HermesStatus;
  afterStatus: 'done';
  approvedAt: string;
  state: 'pending' | 'succeeded' | 'failed' | 'readback_failed';
};

type BeginHermesCompletionResult =
  | { outcome: 'ready'; value: { task: HermesTask; action: HermesActionRecord } }
  | { outcome: 'not_found' }
  | { outcome: 'already_done'; task: HermesTask }
  | { outcome: 'conflict'; task: HermesTask };

function rowToHermesTask(row: Record<string, unknown>): HermesTask | null {
  if (
    typeof row.task_id !== 'string' || typeof row.title !== 'string' ||
    typeof row.remote_status !== 'string' || !hermesStatuses.includes(row.remote_status as HermesStatus) ||
    typeof row.priority !== 'number' || typeof row.owner !== 'string' ||
    !['human', 'agent', 'unassigned'].includes(row.owner) ||
    typeof row.source_label !== 'string' || typeof row.remote_created_at !== 'string' ||
    typeof row.remote_updated_at !== 'string' ||
    typeof row.remote_version !== 'number' || typeof row.area !== 'string' ||
    !areas.includes(row.area as (typeof areas)[number]) || typeof row.local_state !== 'string' ||
    !['up-next', 'scheduled', 'waiting'].includes(row.local_state) ||
    typeof row.duration !== 'string' || typeof row.due !== 'string' ||
    typeof row.reminder_mode !== 'string' || !['none', 'one-hour', 'morning'].includes(row.reminder_mode)
  ) return null;

  const sourceProvider = row.source_provider === 'google' ? 'google' : null;
  return {
    id: row.task_id,
    title: row.title,
    status: row.remote_status as HermesStatus,
    priority: row.priority,
    createdAt: row.remote_created_at,
    updatedAt: row.remote_updated_at,
    version: row.remote_version,
    owner: row.owner as HermesTask['owner'],
    source: row.source_label,
    parentTitle: stringOrNull(row.parent_title),
    sourceProvider,
    sourceExternalId: sourceProvider ? stringOrNull(row.source_external_id) : null,
    sourceDueOn: stringOrNull(row.source_due_on),
    sourceStatus: stringOrNull(row.source_status),
    sourceContainerId: stringOrNull(row.source_container_id),
    sourceContainerName: stringOrNull(row.source_container_name),
    sourceMatchUnique: row.source_match_unique === 1,
    area: row.area as HermesTask['area'],
    localState: row.local_state as HermesTask['localState'],
    duration: row.duration,
    due: row.due,
    scheduledAt: stringOrNull(row.scheduled_at),
    reminderMode: row.reminder_mode as HermesTask['reminderMode'],
    reminderFireAt: stringOrNull(row.reminder_fire_at),
    annotationUpdatedAt: stringOrNull(row.annotation_updated_at),
  };
}

export function createHermesRows(db: DatabaseSync, rows: Pick<RowStore, 'migratedHermesTaskIds'>) {
  const hermesTaskSelect = `SELECT
      mirror.task_id, mirror.title, mirror.remote_status, mirror.priority, mirror.owner,
      mirror.source_label, mirror.parent_title, mirror.remote_created_at,
      mirror.remote_updated_at, mirror.remote_version,
      mirror.source_provider, mirror.source_external_id,
      COALESCE(annotation.area, 'Personal') AS area,
      COALESCE(annotation.local_state,
        CASE mirror.remote_status WHEN 'blocked' THEN 'waiting' ELSE 'up-next' END) AS local_state,
      COALESCE(annotation.duration, '30 min') AS duration,
      COALESCE(annotation.due, 'No deadline') AS due,
      annotation.scheduled_at, COALESCE(annotation.reminder_mode, 'none') AS reminder_mode,
      annotation.reminder_fire_at, annotation.updated_at AS annotation_updated_at,
      provider.due_on AS source_due_on, provider.status AS source_status,
      provider.container_id AS source_container_id,
      provider.container_name AS source_container_name,
      CASE WHEN provider.id IS NULL THEN 0 ELSE 1 END AS source_match_unique
    FROM hermes_task_mirrors mirror
    LEFT JOIN hermes_task_annotations annotation ON annotation.task_id=mirror.task_id
    LEFT JOIN provider_records provider ON provider.id=(
      SELECT CASE
        WHEN COUNT(*)=1 THEN MIN(candidate.id)
        WHEN SUM(CASE WHEN candidate.container_name=mirror.source_label COLLATE NOCASE THEN 1 ELSE 0 END)=1
          THEN MIN(CASE WHEN candidate.container_name=mirror.source_label COLLATE NOCASE THEN candidate.id END)
        ELSE NULL
      END
      FROM provider_records candidate
      WHERE candidate.deleted_at IS NULL AND candidate.kind='task'
        AND candidate.provider=mirror.source_provider
        AND candidate.external_id=mirror.source_external_id
    )`;

  const hermesCache = createHermesMirrorCache();

  function replaceHermesTasks(snapshot: HermesMirrorSnapshot): number {
    return replaceHermesTasksFast(db, snapshot, hermesCache, randomUUID());
  }

  function markHermesUnavailable(checkedAt: string): void {
    hermesCache.fingerprint = null;
    hermesCache.checkedAt = null;
    prepareCached(db, `INSERT INTO hermes_sync_state
      (id, state, checked_at, last_successful_at, board_slug, board_name, total)
      VALUES (1, 'unavailable', ?, NULL, NULL, NULL, 0)
      ON CONFLICT(id) DO UPDATE SET
        state=CASE WHEN hermes_sync_state.board_slug IS NULL THEN 'unavailable' ELSE 'stale' END,
        checked_at=excluded.checked_at`)
      .run(checkedAt);
  }

  function getHermesTask(taskId: string): HermesTask | null {
    const row = db.prepare(`${hermesTaskSelect} WHERE mirror.task_id=?`).get(taskId) as Record<string, unknown> | undefined;
    return row ? rowToHermesTask(row) : null;
  }

  function readHermesFeed(): HermesFeed {
    const state = prepareCached(db, 'SELECT * FROM hermes_sync_state WHERE id=1').get() as Record<string, unknown> | undefined;
    const storedCheckedAt = typeof state?.checked_at === 'string' ? state.checked_at : new Date(0).toISOString();
    const checkedAt = effectiveHermesCheckedAt(db, hermesCache, storedCheckedAt);
    if (!state || (state.state !== 'connected' && state.state !== 'stale') || typeof state.board_slug !== 'string' ||
      typeof state.board_name !== 'string' || typeof state.total !== 'number') {
      return { state: 'unavailable', checkedAt, board: null };
    }
    const rows = prepareCached(db, `${hermesTaskSelect}
      WHERE mirror.board_slug=?
      ORDER BY CASE mirror.remote_status
        WHEN 'running' THEN 0 WHEN 'blocked' THEN 1 WHEN 'review' THEN 2
        WHEN 'ready' THEN 3 WHEN 'todo' THEN 4 WHEN 'triage' THEN 5
        WHEN 'scheduled' THEN 6 ELSE 7 END,
        mirror.priority DESC, mirror.remote_updated_at DESC, mirror.task_id`)
      .all(state.board_slug) as Record<string, unknown>[];
    const tasks = rows.flatMap(row => {
      const task = rowToHermesTask(row);
      return task ? [task] : [];
    });
    const board = {
      slug: state.board_slug,
      name: state.board_name,
      total: state.total,
      tasks,
      sources: [...new Set(tasks.map(task => task.source))].sort((first, second) => first.localeCompare(second)),
    };
    if (state.state === 'stale') return {
      state: 'stale',
      checkedAt,
      lastSuccessfulAt: typeof state.last_successful_at === 'string' ? state.last_successful_at : checkedAt,
      board,
    };
    return { state: 'connected', checkedAt, board };
  }

  // hide Hermes cards an approved migration already covers, their Google copy is the live one
  function withoutMigratedHermesTasks(feed: HermesFeed): HermesFeed {
    if (!feed.board || feed.board.tasks.length === 0) return feed;
    const covered = rows.migratedHermesTaskIds(feed.board.slug);
    if (covered.size === 0) return feed;
    return { ...feed, board: { ...feed.board, tasks: feed.board.tasks.filter(task => !covered.has(task.id)) } };
  }

  function updateHermesTaskAnnotation(taskId: string, annotation: HermesTaskAnnotationInput): HermesTask | null {
    if (!getHermesTask(taskId)) return null;
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO hermes_task_annotations (
      task_id, area, local_state, duration, due, scheduled_at,
      reminder_mode, reminder_fire_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(task_id) DO UPDATE SET area=excluded.area, local_state=excluded.local_state,
      duration=excluded.duration, due=excluded.due, scheduled_at=excluded.scheduled_at,
      reminder_mode=excluded.reminder_mode, reminder_fire_at=excluded.reminder_fire_at,
      updated_at=excluded.updated_at`).run(
      taskId, annotation.area, annotation.scheduledAt ? 'scheduled' : annotation.localState,
      annotation.duration, annotation.due, annotation.scheduledAt,
      annotation.reminderMode, annotation.reminderFireAt, now,
    );
    return getHermesTask(taskId);
  }

  function listHermesReminders(includeStale = false) {
    const feed = withoutMigratedHermesTasks(readHermesFeed());
    if (feed.state === 'unavailable' || (feed.state === 'stale' && !includeStale)) return [];
    return feed.board.tasks.flatMap(task => task.status !== 'done' && task.reminderMode !== 'none'
      ? [{
          id: `reminder-hermes-${task.id}`,
          targetId: `hermes:${task.id}`,
          targetType: 'task' as const,
          title: task.title,
          mode: task.reminderMode as Exclude<typeof task.reminderMode, 'none'>,
          when: task.reminderMode === 'one-hour' ? '1 hour before' : '09:00 on the day',
          state: 'scheduled' as const,
          ...(task.reminderFireAt ? { fireAt: task.reminderFireAt } : {}),
        }]
      : []);
  }

  function beginHermesCompletion(
    taskId: string,
    expectedVersion: number,
    beforeStatus: HermesStatus,
    confirmedAt: string,
  ): BeginHermesCompletionResult {
    db.exec('BEGIN IMMEDIATE');
    try {
      const task = getHermesTask(taskId);
      if (!task) { db.exec('ROLLBACK'); return { outcome: 'not_found' }; }
      if (task.status === 'done') { db.exec('ROLLBACK'); return { outcome: 'already_done', task }; }
      if (task.version !== expectedVersion || task.status !== beforeStatus) {
        db.exec('ROLLBACK');
        return { outcome: 'conflict', task };
      }
      const idempotencyKey = `fox-focus:personal-tasks:${taskId}:complete:${expectedVersion}`;
      const existing = db.prepare('SELECT * FROM hermes_actions WHERE idempotency_key=?')
        .get(idempotencyKey) as Record<string, unknown> | undefined;
      const id = typeof existing?.id === 'string' ? existing.id : randomUUID();
      const approvedAt = typeof existing?.approved_at === 'string' ? existing.approved_at : confirmedAt;
      const summary = `Complete "${task.title}" in Hermes personal-tasks: status ${task.status} -> done.`;
      const before = JSON.stringify({ taskId, title: task.title, status: task.status, version: task.version });
      const after = JSON.stringify({ taskId, title: task.title, status: 'done' });
      db.prepare(`INSERT INTO hermes_actions (
        id, task_id, idempotency_key, expected_version, approval_summary,
        before_json, after_json, approved_at, state, response_json, error_code, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?)
      ON CONFLICT(idempotency_key) DO UPDATE SET
        state=CASE WHEN hermes_actions.state='succeeded' THEN 'succeeded' ELSE 'pending' END,
        error_code=NULL, updated_at=excluded.updated_at`)
        .run(id, taskId, idempotencyKey, expectedVersion, summary, before, after, approvedAt, new Date().toISOString());
      db.exec('COMMIT');
      return {
        outcome: 'ready',
        value: {
          task,
          action: {
            id, taskId, idempotencyKey, expectedVersion, approvalSummary: summary,
            beforeStatus: task.status, afterStatus: 'done', approvedAt,
            state: existing?.state === 'succeeded' ? 'succeeded' : 'pending',
          },
        },
      };
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  function finishHermesAction(
    id: string,
    state: HermesActionRecord['state'],
    response: unknown = null,
    errorCode: string | null = null,
  ): void {
    db.prepare(`UPDATE hermes_actions
      SET state=?, response_json=?, error_code=?, updated_at=?
      WHERE id=? AND (hermes_actions.state != 'succeeded' OR ?='succeeded')`)
      .run(state, response === null ? null : JSON.stringify(response), errorCode, new Date().toISOString(), id, state);
  }

  function listHermesActions(): HermesActionRecord[] {
    const rows = db.prepare('SELECT * FROM hermes_actions ORDER BY approved_at, id').all() as Record<string, unknown>[];
    return rows.flatMap(row => {
      if (typeof row.id !== 'string' || typeof row.task_id !== 'string' ||
        typeof row.idempotency_key !== 'string' || typeof row.expected_version !== 'number' ||
        typeof row.approval_summary !== 'string' || typeof row.before_json !== 'string' ||
        typeof row.after_json !== 'string' || typeof row.approved_at !== 'string' ||
        !['pending', 'succeeded', 'failed', 'readback_failed'].includes(String(row.state))) return [];
      const before: unknown = JSON.parse(row.before_json);
      if (typeof before !== 'object' || before === null || !('status' in before) ||
        typeof before.status !== 'string' || !hermesStatuses.includes(before.status as HermesStatus)) return [];
      return [{
        id: row.id,
        taskId: row.task_id,
        idempotencyKey: row.idempotency_key,
        expectedVersion: row.expected_version,
        approvalSummary: row.approval_summary,
        beforeStatus: before.status as HermesStatus,
        afterStatus: 'done',
        approvedAt: row.approved_at,
        state: row.state as HermesActionRecord['state'],
      }];
    });
  }

  return {
    hermesCheckedAt: () => hermesCache.checkedAt ?? '',
    replaceHermesTasks,
    markHermesUnavailable,
    getHermesTask,
    readHermesFeed,
    withoutMigratedHermesTasks,
    updateHermesTaskAnnotation,
    listHermesReminders,
    beginHermesCompletion,
    finishHermesAction,
    listHermesActions,
  };
}
