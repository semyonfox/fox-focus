import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { TaskRow } from '../src/row-model.ts';
import { prepareArrayCached, prepareCached, rollbackOpenTransaction } from './db-perf.ts';
import { createTaskRows } from './row-tasks.ts';
import { actionFromSql } from './row-action-records.ts';
import { insertChange, insertPlan, insertTask, planSnapshot, taskSnapshot } from './row-store.ts';
import {
  asTaskCreateAction, createProvider, createTaskBindingRows, hasTaskCreateMarker, taskCreateReadback,
  type TaskCreateRemoteSnapshot,
} from './row-task-bindings.ts';
import type { TodoistSnapshot, TodoistTask } from './todoist.ts';

export type StoredTodoistTask = TodoistTask & {
  rowId: number;
  accountId: string;
  projectName: string;
  sectionName: string | null;
  completedAt: string | null;
  importedAt: string;
};

type Observed = NonNullable<TaskRow['observed']>;

// the queued fingerprint and the executor's readback must map Todoist fields the same way
export function todoistObserved(task: TodoistTask, completedAt: string | null, observedAt: string): Observed {
  return {
    title: task.content,
    notes: task.description || null,
    status: completedAt ? 'completed' : 'open',
    completedAt,
    doOn: task.dueOn,
    parentId: task.parentId,
    position: String(task.childOrder).padStart(10, '0'),
    sourceUrl: null,
    etag: task.updatedAt,
    observedAt,
    completionWritable: true,
  };
}

export function todoistCreateSnapshot(task: TodoistTask, completedAt: string | null, at: string): TaskCreateRemoteSnapshot {
  const { status, observedAt: _observedAt, doOn, etag, ...observed } = todoistObserved(task, completedAt, at);
  return { ...observed, state: status, dueOn: doOn, version: etag ?? task.addedAt ?? at, updatedAt: task.updatedAt };
}

function todoistTaskId(accountId: string, taskId: string): string {
  return `task-todoist-${createHash('sha256').update(`${accountId}\0${taskId}`).digest('hex').slice(0, 32)}`;
}

export function todoistCandidate({ task, completedAt }: { task: TodoistTask; completedAt: string | null }) {
  return {
    externalId: task.id, title: task.content, state: completedAt ? 'completed' as const : 'open' as const,
    dueDate: task.dueOn, updatedAt: task.updatedAt, version: task.updatedAt,
  };
}

export type TodoistSyncStatus = {
  accountId: string | null;
  firstSeenAt: string;
  lastSuccessAt: string | null;
  lastError: string | null;
};

// tasks rows hold what every view needs. This mirror keeps the Todoist-only detail
// such as section, labels and due time, much as provider_records does for Google
function ensureSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS todoist_tasks (
      id INTEGER PRIMARY KEY,
      account_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      project_name TEXT NOT NULL,
      section_id TEXT,
      section_name TEXT,
      parent_id TEXT,
      content TEXT NOT NULL,
      description TEXT NOT NULL,
      priority INTEGER NOT NULL CHECK(priority BETWEEN 1 AND 4),
      labels_json TEXT NOT NULL CHECK(json_valid(labels_json)),
      due_on TEXT CHECK(due_on IS NULL OR (length(due_on)=10 AND substr(due_on,5,1)='-' AND substr(due_on,8,1)='-')),
      due_at TEXT,
      due_time TEXT,
      due_string TEXT,
      recurring INTEGER NOT NULL CHECK(recurring IN (0, 1)),
      child_order INTEGER NOT NULL,
      added_at TEXT,
      updated_at TEXT,
      completed_at TEXT,
      imported_at TEXT NOT NULL,
      sync_marker TEXT NOT NULL,
      UNIQUE(account_id, task_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS todoist_sync (
      id INTEGER PRIMARY KEY CHECK(id=1),
      account_id TEXT,
      first_seen_at TEXT NOT NULL,
      last_success_at TEXT,
      last_error TEXT
    ) STRICT;
  `);
  const columns = db.prepare('PRAGMA table_info(todoist_sync)').all() as Record<string, unknown>[];
  if (!columns.some(column => column.name === 'inbox_project_id')) db.exec('ALTER TABLE todoist_sync ADD COLUMN inbox_project_id TEXT');
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function taskFromSql(row: unknown[]): StoredTodoistTask | null {
  const [rowId, accountId, id, projectId, projectName, sectionId, sectionName, parentId, content, description,
    priority, labelsJson, dueOn, dueAt, dueTime, dueString, recurring, childOrder, addedAt, updatedAt, completedAt, importedAt] = row;
  let labels: unknown;
  try { labels = JSON.parse(String(labelsJson)); } catch { return null; }
  if (
    typeof rowId !== 'number' || typeof accountId !== 'string' || typeof id !== 'string' ||
    typeof projectId !== 'string' || typeof projectName !== 'string' || typeof content !== 'string' ||
    typeof description !== 'string' || typeof importedAt !== 'string' || typeof childOrder !== 'number' ||
    (priority !== 1 && priority !== 2 && priority !== 3 && priority !== 4) ||
    !Array.isArray(labels) || !labels.every(label => typeof label === 'string')
  ) return null;
  return {
    rowId, accountId, id, projectId, projectName,
    sectionId: text(sectionId),
    sectionName: text(sectionName),
    parentId: text(parentId),
    content, description, priority, labels,
    dueOn: text(dueOn),
    dueAt: text(dueAt),
    dueTime: text(dueTime),
    dueString: text(dueString),
    recurring: recurring === 1,
    childOrder,
    addedAt: text(addedAt),
    updatedAt: text(updatedAt),
    completedAt: text(completedAt),
    importedAt,
  };
}

export function createTodoistStore(db: DatabaseSync) {
  ensureSchema(db);
  const { listTodoistRowsForSnapshot } = createTaskRows(db);
  const { bindCreatedTask, transitionTaskCreateAction } = createTaskBindingRows(db);

  function ensureSyncRow(now: string): void {
    prepareCached(db, 'INSERT OR IGNORE INTO todoist_sync (id, first_seen_at) VALUES (1, ?)').run(now);
  }

  function status(now: string): TodoistSyncStatus {
    const row = prepareCached(db, 'SELECT * FROM todoist_sync WHERE id=1').get() as Record<string, unknown> | undefined;
    if (!row) return { accountId: null, firstSeenAt: now, lastSuccessAt: null, lastError: null };
    return {
      accountId: text(row.account_id),
      firstSeenAt: String(row.first_seen_at),
      lastSuccessAt: text(row.last_success_at),
      lastError: text(row.last_error),
    };
  }

  function inbox(): { accountId: string; projectId: string } | null {
    const row = prepareCached(db, 'SELECT account_id, inbox_project_id FROM todoist_sync WHERE id=1').get() as Record<string, unknown> | undefined;
    const accountId = text(row?.account_id), projectId = text(row?.inbox_project_id);
    return accountId && projectId ? { accountId, projectId } : null;
  }

  // a create whose answer was lost may already be in this snapshot. Its marker joins it to the waiting row
  function bindWaitingCreates(accountId: string, entries: readonly { task: TodoistTask; completedAt: string | null }[], at: string): void {
    const rows = prepareCached(db, `SELECT actions.* FROM actions
      JOIN tasks ON tasks.id=actions.task_id AND tasks.binding_kind='pending'
      WHERE actions.kind='task-create' AND actions.state IN ('running', 'unknown') AND tasks.account_id=?`).all(accountId) as Record<string, unknown>[];
    for (const row of rows) {
      const action = asTaskCreateAction(actionFromSql(row));
      if (!action || createProvider(action) !== 'todoist') continue;
      const matches = entries.filter(({ task }) => hasTaskCreateMarker(task.description, action.payload.nonce));
      if (matches.length > 1) {
        transitionTaskCreateAction(action, 'conflict', at, { candidates: matches.map(todoistCandidate), verifiedAt: at, via: 'snapshot' },
          'More than one Todoist task matches this create. Review the candidates.', null, 'provider');
      } else if (matches[0]) {
        const current = todoistCreateSnapshot(matches[0].task, matches[0].completedAt, at);
        bindCreatedTask(action, matches[0].task.id, current, at, 'snapshot', taskCreateReadback(action, current) === 'approved'
          ? null : 'The Todoist task changed before its creation was confirmed. Review it.');
      }
    }
  }

  function observedMatches(a: Observed | null, b: Observed): boolean {
    return a !== null && a.title === b.title && a.notes === b.notes && a.status === b.status &&
      a.completedAt === b.completedAt && a.doOn === b.doOn && a.parentId === b.parentId &&
      a.position === b.position && a.sourceUrl === b.sourceUrl && a.etag === b.etag &&
      a.completionWritable === b.completionWritable;
  }

  function upsertRow(
    accountId: string,
    task: TodoistTask,
    completedAt: string | null,
    fetchedAt: string,
    existingByExternalId: Map<string, TaskRow>,
  ): void {
    const observed = todoistObserved(task, completedAt, fetchedAt);
    const existing = existingByExternalId.get(task.id) ?? null;
    const ref = { accountId, listId: task.projectId, externalId: task.id };
    if (existing && existing.binding.kind === 'todoist') {
      if (observedMatches(existing.observed, observed) && existing.binding.ref.listId === ref.listId && !existing.unavailableAt) return;
      const version = existing.version + 1;
      prepareCached(db, `UPDATE tasks SET version=?, list_id=?, title=?, notes=?, status=?, completed_at=?, do_on=?, parent_id=?,
        position=?, source_url=?, etag=?, observed_at=?, completion_writable=1, unavailable_at=NULL, updated_at=? WHERE id=?`).run(
        version, ref.listId, observed.title, observed.notes, observed.status, observed.completedAt, observed.doOn,
        observed.parentId, observed.position, observed.sourceUrl, observed.etag, observed.observedAt, fetchedAt, existing.id,
      );
      const next: TaskRow = {
        ...existing,
        version,
        binding: { kind: 'todoist', ref },
        observed,
        unavailableAt: null,
        updatedAt: fetchedAt,
      };
      existingByExternalId.set(task.id, next);
      insertChange(db, {
        actor: 'provider', mutationKey: `provider:todoist:${accountId}:${task.id}:${version}`, entityKind: 'task',
        entityId: existing.id, entityVersion: version, operation: 'upsert', snapshot: taskSnapshot(next),
        details: { provider: 'todoist' }, at: fetchedAt,
      });
      return;
    }
    const created: TaskRow = {
      id: todoistTaskId(accountId, task.id), version: 1, binding: { kind: 'todoist', ref }, observed,
      unavailableAt: null, intentVersion: 0, originInboxId: null,
      createdAt: task.addedAt ?? fetchedAt, updatedAt: fetchedAt,
    };
    insertTask(db, created);
    existingByExternalId.set(task.id, created);
    const plan = {
      taskId: created.id, version: 1, priority: task.priority === 4 ? 'high' as const : 'medium' as const, waiting: false,
      deadlineOn: null, plannedOn: null, plannedAt: null, estimateMinutes: null, createdAt: created.createdAt, updatedAt: fetchedAt,
    };
    insertPlan(db, plan);
    insertChange(db, {
      actor: 'provider', mutationKey: `provider:todoist:${accountId}:${task.id}:1`, entityKind: 'task', entityId: created.id,
      entityVersion: 1, operation: 'upsert', snapshot: taskSnapshot(created), details: { provider: 'todoist' }, at: fetchedAt,
    });
    insertChange(db, {
      actor: 'provider', mutationKey: `provider:todoist:${accountId}:${task.id}:plan:1`, entityKind: 'task-plan',
      entityId: created.id, entityVersion: 1, operation: 'upsert', snapshot: planSnapshot(plan), details: { default: true }, at: fetchedAt,
    });
  }

  // tasks absent from both snapshots keep their row and plan even when the account changes
  function retireAbsentRows(accountId: string, seen: ReadonlySet<string>, fetchedAt: string, allTodoistRows: readonly TaskRow[]): void {
    const updateStmt = prepareCached(db, 'UPDATE tasks SET version=?, unavailable_at=?, updated_at=? WHERE id=?');
    for (const task of allTodoistRows) {
      if (task.unavailableAt !== null || task.binding.kind !== 'todoist') continue;
      if (task.binding.ref.accountId === accountId && seen.has(task.binding.ref.externalId)) continue;
      const version = task.version + 1;
      updateStmt.run(version, fetchedAt, fetchedAt, task.id);
      const next: TaskRow = { ...task, version, unavailableAt: fetchedAt, updatedAt: fetchedAt };
      insertChange(db, {
        actor: 'provider', mutationKey: `provider:todoist:${task.binding.ref.accountId}:${task.binding.ref.externalId}:unavailable:${version}`,
        entityKind: 'task', entityId: task.id, entityVersion: version, operation: 'transition',
        snapshot: taskSnapshot(next), details: { provider: 'todoist', unavailable: true }, at: fetchedAt,
      });
    }
  }

  // one transaction publishes the mirror and the task rows, so a failed read never half-applies
  function publishSnapshot(snapshot: TodoistSnapshot, fetchedAt: string): number {
    const projects = new Map(snapshot.projects.map(project => [project.id, project.name]));
    const sections = new Map(snapshot.sections.map(section => [section.id, section.name]));
    const marker = randomUUID();
    const activeIds = new Set(snapshot.tasks.map(task => task.id));
    const entries = [
      ...snapshot.tasks.map(task => ({ task, completedAt: null as string | null })),
      ...snapshot.completed.filter(({ task }) => !activeIds.has(task.id)),
    ];
    const seen = new Set(entries.map(({ task }) => task.id));
    db.exec('BEGIN IMMEDIATE');
    try {
      ensureSyncRow(fetchedAt);
      prepareCached(db, 'DELETE FROM todoist_tasks WHERE account_id<>?').run(snapshot.accountId);
      bindWaitingCreates(snapshot.accountId, entries, fetchedAt);
      // keep active rows from every account for retirement and reload unavailable tasks that reappear
      const allTodoistRows = listTodoistRowsForSnapshot(snapshot.accountId, seen);
      const existingByExternalId = new Map<string, TaskRow>();
      for (const row of allTodoistRows) {
        if (row.binding.kind === 'todoist' && row.binding.ref.accountId === snapshot.accountId) {
          existingByExternalId.set(row.binding.ref.externalId, row);
        }
      }
      const upsert = prepareCached(db, `INSERT INTO todoist_tasks (
        account_id, task_id, project_id, project_name, section_id, section_name, parent_id, content, description,
        priority, labels_json, due_on, due_at, due_time, due_string, recurring, child_order, added_at, updated_at,
        completed_at, imported_at, sync_marker
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, task_id) DO UPDATE SET
        project_id=excluded.project_id, project_name=excluded.project_name, section_id=excluded.section_id,
        section_name=excluded.section_name, parent_id=excluded.parent_id, content=excluded.content,
        description=excluded.description, priority=excluded.priority, labels_json=excluded.labels_json,
        due_on=excluded.due_on, due_at=excluded.due_at, due_time=excluded.due_time, due_string=excluded.due_string,
        recurring=excluded.recurring, child_order=excluded.child_order, added_at=excluded.added_at,
        updated_at=excluded.updated_at, completed_at=excluded.completed_at, imported_at=excluded.imported_at,
        sync_marker=excluded.sync_marker`);
      for (const { task, completedAt } of entries) {
        upsert.run(
          snapshot.accountId, task.id, task.projectId, projects.get(task.projectId) ?? 'Todoist',
          task.sectionId, task.sectionId ? sections.get(task.sectionId) ?? null : null, task.parentId,
          task.content, task.description, task.priority, JSON.stringify(task.labels), task.dueOn, task.dueAt,
          task.dueTime, task.dueString, task.recurring ? 1 : 0, task.childOrder, task.addedAt, task.updatedAt,
          completedAt, fetchedAt, marker,
        );
        upsertRow(snapshot.accountId, task, completedAt, fetchedAt, existingByExternalId);
      }
      prepareCached(db, 'DELETE FROM todoist_tasks WHERE account_id=? AND sync_marker<>?').run(snapshot.accountId, marker);
      retireAbsentRows(snapshot.accountId, seen, fetchedAt, allTodoistRows);
      prepareCached(db, 'UPDATE todoist_sync SET account_id=?, inbox_project_id=?, last_success_at=?, last_error=NULL WHERE id=1')
        .run(snapshot.accountId, snapshot.inboxProjectId, fetchedAt);
      db.exec('COMMIT');
      return entries.length;
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  function markFailed(error: string, now: string): void {
    ensureSyncRow(now);
    prepareCached(db, 'UPDATE todoist_sync SET last_error=? WHERE id=1').run(error);
  }

  function listTasks(): StoredTodoistTask[] {
    const accountRow = prepareArrayCached(db, 'SELECT account_id FROM todoist_sync WHERE id=1').get() as unknown[] | undefined;
    const accountId = text(accountRow?.[0]);
    if (!accountId) return [];
    const rows = prepareArrayCached(db, `SELECT id, account_id, task_id, project_id, project_name, section_id,
      section_name, parent_id, content, description, priority, labels_json, due_on, due_at, due_time, due_string,
      recurring, child_order, added_at, updated_at, completed_at, imported_at
      FROM todoist_tasks WHERE account_id=? ORDER BY project_name, child_order, id`).all(accountId);
    const out: StoredTodoistTask[] = [];
    for (let i = 0; i < rows.length; i += 1) {
      const task = taskFromSql(rows[i]!);
      if (task) out.push(task);
    }
    return out;
  }

  return { status, inbox, publishSnapshot, markFailed, listTasks };
}

export type TodoistStore = ReturnType<typeof createTodoistStore>;
