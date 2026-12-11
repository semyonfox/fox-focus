import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { TodoistSnapshot, TodoistTask } from './todoist.ts';

export type StoredTodoistTask = TodoistTask & {
  rowId: number;
  accountId: string;
  projectName: string;
  sectionName: string | null;
  importedAt: string;
};

export type TodoistSyncStatus = {
  accountId: string | null;
  firstSeenAt: string;
  lastSuccessAt: string | null;
  lastError: string | null;
};

// own tables keep Todoist out of the Google-shaped provider and task tables,
// whose CHECK constraints would otherwise need a rebuild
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

  // a complete snapshot replaces the account's active tasks, so a task that left it was completed or deleted
  function publishSnapshot(snapshot: TodoistSnapshot, fetchedAt: string): number {
    const projects = new Map(snapshot.projects.map(project => [project.id, project.name]));
    const sections = new Map(snapshot.sections.map(section => [section.id, section.name]));
    const marker = randomUUID();
    db.exec('BEGIN IMMEDIATE');
    try {
      ensureSyncRow(fetchedAt);
      db.prepare('DELETE FROM todoist_tasks WHERE account_id<>?').run(snapshot.accountId);
      const upsert = db.prepare(`INSERT INTO todoist_tasks (
        account_id, task_id, project_id, project_name, section_id, section_name, parent_id, content, description,
        priority, labels_json, due_on, due_at, due_time, due_string, recurring, child_order, added_at, updated_at, imported_at, sync_marker
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, task_id) DO UPDATE SET
        project_id=excluded.project_id, project_name=excluded.project_name, section_id=excluded.section_id,
        section_name=excluded.section_name, parent_id=excluded.parent_id, content=excluded.content,
        description=excluded.description, priority=excluded.priority, labels_json=excluded.labels_json,
        due_on=excluded.due_on, due_at=excluded.due_at, due_time=excluded.due_time, due_string=excluded.due_string,
        recurring=excluded.recurring, child_order=excluded.child_order, added_at=excluded.added_at,
        updated_at=excluded.updated_at, imported_at=excluded.imported_at, sync_marker=excluded.sync_marker`);
      for (const task of snapshot.tasks) {
        upsert.run(
          snapshot.accountId, task.id, task.projectId, projects.get(task.projectId) ?? 'Todoist',
          task.sectionId, task.sectionId ? sections.get(task.sectionId) ?? null : null, task.parentId,
          task.content, task.description, task.priority, JSON.stringify(task.labels), task.dueOn, task.dueAt,
          task.dueTime, task.dueString, task.recurring ? 1 : 0, task.childOrder, task.addedAt, task.updatedAt, fetchedAt, marker,
        );
      }
      db.prepare('DELETE FROM todoist_tasks WHERE account_id=? AND sync_marker<>?').run(snapshot.accountId, marker);
      db.prepare(`UPDATE todoist_sync SET account_id=?, last_success_at=?, last_error=NULL WHERE id=1`)
        .run(snapshot.accountId, fetchedAt);
      db.exec('COMMIT');
      return snapshot.tasks.length;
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
