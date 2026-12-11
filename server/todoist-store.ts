import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { TaskRow } from '../src/row-model.ts';
import { canonicalJson, insertChange, insertPlan, insertTask, planSnapshot, taskRowFromSql, taskSnapshot } from './row-store.ts';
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

function todoistTaskId(accountId: string, taskId: string): string {
  return `task-todoist-${createHash('sha256').update(`${accountId}\0${taskId}`).digest('hex').slice(0, 32)}`;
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
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function taskFromSql(row: Record<string, unknown>): StoredTodoistTask | null {
  const priority = row.priority;
  let labels: unknown;
  try { labels = JSON.parse(String(row.labels_json)); } catch { return null; }
  if (
    typeof row.id !== 'number' || typeof row.account_id !== 'string' || typeof row.task_id !== 'string' ||
    typeof row.project_id !== 'string' || typeof row.project_name !== 'string' || typeof row.content !== 'string' ||
    typeof row.description !== 'string' || typeof row.imported_at !== 'string' || typeof row.child_order !== 'number' ||
    (priority !== 1 && priority !== 2 && priority !== 3 && priority !== 4) ||
    !Array.isArray(labels) || !labels.every(label => typeof label === 'string')
  ) return null;
  return {
    rowId: row.id,
    accountId: row.account_id,
    id: row.task_id,
    projectId: row.project_id,
    projectName: row.project_name,
    sectionId: text(row.section_id),
    sectionName: text(row.section_name),
    parentId: text(row.parent_id),
    content: row.content,
    description: row.description,
    priority,
    labels,
    dueOn: text(row.due_on),
    dueAt: text(row.due_at),
    dueTime: text(row.due_time),
    dueString: text(row.due_string),
    recurring: row.recurring === 1,
    childOrder: row.child_order,
    addedAt: text(row.added_at),
    updatedAt: text(row.updated_at),
    completedAt: text(row.completed_at),
    importedAt: row.imported_at,
  };
}

export function createTodoistStore(db: DatabaseSync) {
  ensureSchema(db);

  function ensureSyncRow(now: string): void {
    db.prepare('INSERT OR IGNORE INTO todoist_sync (id, first_seen_at) VALUES (1, ?)').run(now);
  }

  function status(now: string): TodoistSyncStatus {
    ensureSyncRow(now);
    const row = db.prepare('SELECT * FROM todoist_sync WHERE id=1').get() as Record<string, unknown>;
    return {
      accountId: text(row.account_id),
      firstSeenAt: String(row.first_seen_at),
      lastSuccessAt: text(row.last_success_at),
      lastError: text(row.last_error),
    };
  }

  function upsertRow(accountId: string, task: TodoistTask, completedAt: string | null, fetchedAt: string): void {
    const observed = todoistObserved(task, completedAt, fetchedAt);
    const row = db.prepare("SELECT * FROM tasks WHERE binding_kind='todoist' AND account_id=? AND external_id=?")
      .get(accountId, task.id) as Record<string, unknown> | undefined;
    const existing = row ? taskRowFromSql(row) : null;
    const ref = { accountId, listId: task.projectId, externalId: task.id };
    if (existing && existing.binding.kind === 'todoist') {
      const same = (value: Observed | null) => value && canonicalJson({ ...value, observedAt: null });
      if (same(existing.observed) === same(observed) && existing.binding.ref.listId === ref.listId && !existing.unavailableAt) return;
      const version = existing.version + 1;
      db.prepare(`UPDATE tasks SET version=?, list_id=?, title=?, notes=?, status=?, completed_at=?, do_on=?, parent_id=?,
        position=?, source_url=?, etag=?, observed_at=?, completion_writable=1, unavailable_at=NULL, updated_at=? WHERE id=?`).run(
        version, ref.listId, observed.title, observed.notes, observed.status, observed.completedAt, observed.doOn,
        observed.parentId, observed.position, observed.sourceUrl, observed.etag, observed.observedAt, fetchedAt, existing.id,
      );
      const next = taskRowFromSql(db.prepare('SELECT * FROM tasks WHERE id=?').get(existing.id) as Record<string, unknown>);
      insertChange(db, {
        actor: 'provider', mutationKey: `provider:todoist:${accountId}:${task.id}:${version}`, entityKind: 'task',
        entityId: existing.id, entityVersion: version, operation: 'upsert', snapshot: next ? taskSnapshot(next) : null,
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

  // a task in neither the active nor the recent completed snapshot was deleted, moved to another
  // account or finished long ago. Its row and local plan stay, marked unavailable
  function retireAbsentRows(accountId: string, seen: ReadonlySet<string>, fetchedAt: string): void {
    const rows = db.prepare("SELECT * FROM tasks WHERE binding_kind='todoist' AND unavailable_at IS NULL").all() as Record<string, unknown>[];
    for (const row of rows) {
      const task = taskRowFromSql(row);
      if (!task || task.binding.kind !== 'todoist') continue;
      if (task.binding.ref.accountId === accountId && seen.has(task.binding.ref.externalId)) continue;
      const version = task.version + 1;
      db.prepare('UPDATE tasks SET version=?, unavailable_at=?, updated_at=? WHERE id=?').run(version, fetchedAt, fetchedAt, task.id);
      const next = taskRowFromSql(db.prepare('SELECT * FROM tasks WHERE id=?').get(task.id) as Record<string, unknown>);
      insertChange(db, {
        actor: 'provider', mutationKey: `provider:todoist:${task.binding.ref.accountId}:${task.binding.ref.externalId}:unavailable:${version}`,
        entityKind: 'task', entityId: task.id, entityVersion: version, operation: 'transition',
        snapshot: next ? taskSnapshot(next) : null, details: { provider: 'todoist', unavailable: true }, at: fetchedAt,
      });
    }
  }

  // one transaction publishes the mirror and the task rows, so a failed read never half-applies
  function publishSnapshot(snapshot: TodoistSnapshot, fetchedAt: string): number {
    const projects = new Map(snapshot.projects.map(project => [project.id, project.name]));
    const sections = new Map(snapshot.sections.map(section => [section.id, section.name]));
    const marker = randomUUID();
    const entries = [
      ...snapshot.tasks.map(task => ({ task, completedAt: null })),
      ...snapshot.completed.filter(({ task }) => !snapshot.tasks.some(active => active.id === task.id)),
    ];
    db.exec('BEGIN IMMEDIATE');
    try {
      ensureSyncRow(fetchedAt);
      db.prepare('DELETE FROM todoist_tasks WHERE account_id<>?').run(snapshot.accountId);
      const upsert = db.prepare(`INSERT INTO todoist_tasks (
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
        upsertRow(snapshot.accountId, task, completedAt, fetchedAt);
      }
      db.prepare('DELETE FROM todoist_tasks WHERE account_id=? AND sync_marker<>?').run(snapshot.accountId, marker);
      retireAbsentRows(snapshot.accountId, new Set(entries.map(({ task }) => task.id)), fetchedAt);
      db.prepare('UPDATE todoist_sync SET account_id=?, last_success_at=?, last_error=NULL WHERE id=1')
        .run(snapshot.accountId, fetchedAt);
      db.exec('COMMIT');
      return entries.length;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  function markFailed(error: string, now: string): void {
    ensureSyncRow(now);
    db.prepare('UPDATE todoist_sync SET last_error=? WHERE id=1').run(error);
  }

  function listTasks(): StoredTodoistTask[] {
    const accountId = text((db.prepare('SELECT account_id FROM todoist_sync WHERE id=1').get() as Record<string, unknown> | undefined)?.account_id);
    if (!accountId) return [];
    return (db.prepare('SELECT * FROM todoist_tasks WHERE account_id=? ORDER BY project_name, child_order, id').all(accountId) as Record<string, unknown>[])
      .flatMap(row => {
        const task = taskFromSql(row);
        return task ? [task] : [];
      });
  }

  return { status, publishSnapshot, markFailed, listTasks };
}

export type TodoistStore = ReturnType<typeof createTodoistStore>;
