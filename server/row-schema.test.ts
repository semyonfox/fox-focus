import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openStore } from './store.ts';

function googleTask(externalId: string) {
  return {
    provider: 'google' as const, kind: 'task' as const, connectionId: 'account', containerId: 'list',
    containerName: 'My Tasks', externalId, title: `Task ${externalId}`, status: 'needsAction', startsAt: null,
    endsAt: null, startsOn: null, endsOn: null, allDay: false, dueOn: '2026-12-11', completedAt: null,
    sourceUpdatedAt: '2026-12-01T09:00:00.000Z', sourceVersion: `etag-${externalId}`, completionWritable: true,
    notes: null, parentId: null, position: '0001', sourceUrl: null, sourceTimeZone: null,
  };
}

// rebuilds tasks with the pre-Todoist CHECK so the test starts from a database written by the previous release
function restorePreviousTasksSchema(path: string): void {
  const db = new DatabaseSync(path);
  const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='tasks'").get() as { sql: string }).sql;
  const previous = sql
    .replace('CREATE TABLE tasks (', 'CREATE TABLE tasks_previous (')
    .replace("binding_kind IN ('legacy', 'pending', 'google', 'todoist')", "binding_kind IN ('legacy', 'pending', 'google')")
    .replace("(binding_kind IN ('google', 'todoist') AND", "(binding_kind='google' AND");
  db.exec(`PRAGMA foreign_keys=OFF; BEGIN; ${previous}; INSERT INTO tasks_previous SELECT * FROM tasks; DROP TABLE tasks;
    ALTER TABLE tasks_previous RENAME TO tasks;
    CREATE UNIQUE INDEX tasks_google_identity ON tasks(account_id, list_id, external_id) WHERE binding_kind='google';
    COMMIT;`);
  db.close();
}

test('the Todoist binding migration keeps every task, plan and index from the previous schema', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fox-focus-schema-'));
  const path = join(dir, 'focus.sqlite');
  try {
    let store = openStore(path);
    store.publishProviderScope({
      provider: 'google', resourceKind: 'task-list', accountId: 'account', connectionGeneration: 'account',
      containerId: 'list', containerName: 'My Tasks', records: [googleTask('1'), googleTask('2')],
      coverageFrom: null, coverageTo: null, fetchedAt: '2026-12-11T09:00:00.000Z',
    });
    const tasks = store.listTasks();
    const plans = store.listTaskPlans();
    assert.equal(plans.length, 2);
    store.close();

    restorePreviousTasksSchema(path);
    const before = new DatabaseSync(path);
    assert.throws(() => before.exec(`INSERT INTO tasks (id, version, binding_kind, account_id, list_id, external_id, title,
      status, observed_at, created_at, updated_at) VALUES ('t', 1, 'todoist', 'a', 'p', 'x', 'T', 'open', 'n', 'n', 'n')`), /CHECK/);
    before.close();

    store = openStore(path);
    assert.deepEqual(store.listTasks(), tasks);
    assert.deepEqual(store.listTaskPlans(), plans);
    store.close();

    const after = new DatabaseSync(path);
    const indexes = (after.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='tasks' ORDER BY name").all() as Array<{ name: string }>)
      .map(index => index.name).filter(name => !name.startsWith('sqlite_autoindex'));
    assert.deepEqual(indexes, ['tasks_google_identity', 'tasks_todoist_identity']);
    assert.deepEqual(after.prepare('PRAGMA foreign_key_check').all(), []);
    after.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
