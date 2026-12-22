import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createInitialData, type Task } from '../src/model.ts';
import { openStore } from './store.ts';
import { buildTaskMigrationPreview } from './task-migration.ts';
import { createTodoistMigration, planMigration } from './todoist-migration.ts';

const NOW = new Date('2026-12-11T10:00:00Z');

function local(id: string, title: string, overrides: Partial<Task> = {}): Task {
  return { id, title, area: 'University', state: 'up-next', duration: '30 min', due: 'No deadline', priority: 'medium',
    completed: false, scheduledTime: null, origin: 'manual', ...overrides };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

// an in-memory Todoist can refuse a create or lose its response after saving it
function fakeTodoist(options: { failCreates?: number; projectFaults?: Array<'dropped' | 'garbled' | 400 | 403 | 429>; rejectTask?: boolean } = {}) {
  const projects = [{ id: 'inbox', name: 'Inbox', inbox_project: true }, { id: 'uni', name: 'university' }];
  const tasks: Array<Record<string, unknown>> = [{ id: 'old', project_id: 'inbox', content: 'Already there', description: '', priority: 1, labels: [], due: null, child_order: 1 }];
  let failCreates = options.failCreates ?? 0;
  const projectFaults = [...(options.projectFaults ?? [])];
  let next = 1;
  const writes: string[] = [];
  const fetch: typeof globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    if (init.method === 'POST' && url.pathname === '/api/v1/projects') {
      const fault = projectFaults.shift();
      if (typeof fault === 'number') return json({}, fault);
      writes.push(`project ${String(body.name)}`);
      const project = { id: `p${next++}`, name: String(body.name) };
      projects.push(project);
      if (fault === 'dropped') return json({}, 500);
      if (fault === 'garbled') return json({});
      return json(project);
    }
    if (init.method === 'POST' && url.pathname === '/api/v1/tasks') {
      if (options.rejectTask) return json({}, 400);
      writes.push(`task ${String(body.content)}`);
      const task = { id: `t${next++}`, project_id: body.project_id, content: body.content, description: body.description, priority: 1,
        labels: [], due: body.due_date ? { date: body.due_date, string: String(body.due_date), is_recurring: false } : null, child_order: 1 };
      tasks.push(task);
      if (failCreates > 0) { failCreates -= 1; return json({}, 500); }
      return json(task);
    }
    if (url.pathname === '/api/v1/projects') return json({ results: projects, next_cursor: null });
    if (url.pathname === '/api/v1/tasks') {
      const project = url.searchParams.get('project_id');
      return json({ results: tasks.filter(task => !project || task.project_id === project), next_cursor: null });
    }
    const one = tasks.find(task => url.pathname === `/api/v1/tasks/${String(task.id)}`);
    return one ? json(one) : json({}, 404);
  };
  return { fetch, tasks, writes };
}

function seeded() {
  return openStore(':memory:', { ...createInitialData(), tasks: [
    local('a', 'Revise CT331', { deadlineDate: '2026-12-14' }),
    local('b', 'Call the bank', { area: 'Personal' }),
    local('c', 'already there '),
    local('d', 'Done thing', { completed: true }),
  ] });
}

test('the preview maps lists to projects by name, creates missing ones and skips work Todoist already has', () => {
  const preview = planMigration([
    { sourceKey: 'google:a:1', source: 'google', title: 'Revise', notes: 'n', dueOn: '2026-12-14', listName: 'University' },
    { sourceKey: 'hermes:2', source: 'hermes', title: 'Gym', notes: '', dueOn: null, listName: 'Health' },
    { sourceKey: 'fox-focus:3', source: 'fox-focus', title: '  revise ', notes: '', dueOn: null, listName: 'University' },
    { sourceKey: 'google:a:4', source: 'google', title: 'Old', notes: '', dueOn: null, listName: 'Inbox' },
  ], [{ id: 'u', name: 'university', inbox: false }], new Set(['old']), NOW.toISOString());
  assert.deepEqual(preview.items.map(item => [item.sourceKey, item.projectName, item.createProject]), [
    ['google:a:1', 'university', false],
    ['hermes:2', 'Health', true],
  ]);
  assert.deepEqual(preview.skipped.map(entry => [entry.sourceKey, entry.reason]), [
    ['fox-focus:3', 'Same title as a google task in this batch'],
    ['google:a:4', 'Already in Todoist'],
  ]);
});

test('an approved migration creates exactly the previewed tasks, reads them back and leaves the originals alone', async () => {
  const store = seeded();
  const todoist = fakeTodoist();
  try {
    const migration = createTodoistMigration(store, { token: () => 'key', fetch: todoist.fetch, now: () => NOW });
    const preview = await migration.preview();
    assert.ok(typeof preview !== 'string');
    assert.deepEqual(preview.items.map(item => [item.title, item.projectName, item.dueOn]), [
      ['Revise CT331', 'university', '2026-12-14'],
      ['Call the bank', 'Personal', null],
    ]);
    assert.deepEqual(preview.skipped.map(entry => entry.title), ['already there ']);

    assert.equal((await migration.approve('stale-hash')).ok, false);
    assert.deepEqual(todoist.writes, []);

    assert.equal((await migration.approve(preview.hash)).ok, true);
    await migration.run();
    assert.deepEqual(todoist.writes, ['task Revise CT331', 'project Personal', 'task Call the bank']);
    assert.deepEqual(migration.status()?.counts, { total: 2, queued: 0, succeeded: 2, failed: 0, unknown: 0 });
    assert.ok(migration.status()?.finishedAt);
    assert.equal(store.read().data.tasks.filter(task => !task.completed).length, 3, 'originals are not completed or removed');
  } finally { store.close(); }
});

test('a create with no confirmed answer is found by its nonce on the next run instead of being sent twice', async () => {
  const store = seeded();
  const todoist = fakeTodoist({ failCreates: 1 });
  try {
    const migration = createTodoistMigration(store, { token: () => 'key', fetch: todoist.fetch, now: () => NOW });
    const preview = await migration.preview();
    assert.ok(typeof preview !== 'string');
    await migration.approve(preview.hash);
    await migration.run();
    assert.equal(migration.status()?.counts.unknown, 1);
    assert.equal(migration.status()?.finishedAt, null);

    await migration.run();
    assert.deepEqual(migration.status()?.counts, { total: 2, queued: 0, succeeded: 2, failed: 0, unknown: 0 });
    assert.equal(todoist.writes.filter(write => write === 'task Revise CT331').length, 1);
  } finally { store.close(); }
});

test('a project create that lands but is not confirmed is reused on the next run', async () => {
  for (const fault of ['dropped', 'garbled'] as const) {
    const store = openStore(':memory:', { ...createInitialData(), tasks: [
      local('b', 'Call the bank', { area: 'Personal' }),
      local('e', 'Renew passport', { area: 'Personal' }),
      local('a', 'Revise CT331'),
    ] });
    const todoist = fakeTodoist({ projectFaults: [fault] });
    try {
      const migration = createTodoistMigration(store, { token: () => 'key', fetch: todoist.fetch, now: () => NOW });
      const preview = await migration.preview();
      assert.ok(typeof preview !== 'string');
      await migration.approve(preview.hash);
      await migration.run();
      assert.deepEqual(migration.status()?.counts, { total: 3, queued: 2, succeeded: 1, failed: 0, unknown: 0 });
      await migration.run();
      assert.deepEqual(migration.status()?.counts, { total: 3, queued: 0, succeeded: 3, failed: 0, unknown: 0 });
      assert.deepEqual(todoist.writes.filter(write => write.startsWith('project')), ['project Personal']);
      assert.equal(todoist.writes.filter(write => write === 'task Call the bank').length, 1);
      assert.equal(todoist.writes.filter(write => write === 'task Renew passport').length, 1);
    } finally { store.close(); }
  }
});

test('a rate-limited project create stays queued and is sent once the limit lifts', async () => {
  const store = seeded();
  const todoist = fakeTodoist({ projectFaults: [429] });
  try {
    const migration = createTodoistMigration(store, { token: () => 'key', fetch: todoist.fetch, now: () => NOW });
    const preview = await migration.preview();
    assert.ok(typeof preview !== 'string');
    await migration.approve(preview.hash);
    await migration.run();
    assert.equal(migration.status()?.counts.failed, 0);
    assert.equal(migration.status()?.counts.queued, 1);
    await migration.run();
    assert.deepEqual(migration.status()?.counts, { total: 2, queued: 0, succeeded: 2, failed: 0, unknown: 0 });
    assert.deepEqual(todoist.writes.filter(write => write.startsWith('project')), ['project Personal']);
  } finally { store.close(); }
});

for (const [target, status] of [['project', 400], ['project', 403], ['task', 400]] as const) {
  test(`a ${target} refusal (${status}) fails the affected items and lets the migration finish`, async () => {
    const store = seeded();
    const todoist = fakeTodoist(target === 'project' ? { projectFaults: [status] } : { rejectTask: true });
    try {
      const migration = createTodoistMigration(store, { token: () => 'key', fetch: todoist.fetch, now: () => NOW });
      const preview = await migration.preview();
      assert.ok(typeof preview !== 'string');
      await migration.approve(preview.hash);
      await migration.run();
      const failed = target === 'project' ? 1 : 2;
      assert.deepEqual(migration.status()?.counts, { total: 2, queued: 0, succeeded: 2 - failed, failed, unknown: 0 });
      assert.ok(migration.status()?.finishedAt);
    } finally { store.close(); }
  });
}

test('a Hermes task already moved to Google is not offered again or reminded twice', async () => {
  const at = NOW.toISOString();
  const store = openStore(':memory:', createInitialData());
  try {
    store.replaceHermesTasks({ state: 'connected', checkedAt: at, complete: true, board: {
      slug: 'personal-tasks', name: 'Personal tasks', total: 1, sources: [], tasks: [{
        id: 'h1', title: 'Renew passport', status: 'todo', priority: 2, createdAt: at, updatedAt: at, version: 1, owner: 'human',
        source: 'Unsorted', parentTitle: null, sourceProvider: null, sourceExternalId: null, sourceDueOn: null, sourceStatus: null,
        sourceContainerId: null, sourceContainerName: null, sourceMatchUnique: false,
      }],
    } });
    store.updateHermesTaskAnnotation('h1', { area: 'Personal', localState: 'scheduled', duration: '30 min', due: 'No deadline',
      scheduledAt: '2026-12-15T09:00:00.000Z', reminderMode: 'one-hour', reminderFireAt: '2026-12-15T08:00:00.000Z' });
    const migration = createTodoistMigration(store, { token: () => 'key', fetch: fakeTodoist().fetch, now: () => NOW });
    const offered = async () => {
      const preview = await migration.preview();
      assert.ok(typeof preview !== 'string');
      return preview.items.map(item => item.title);
    };
    assert.deepEqual(await offered(), ['Renew passport']);
    assert.equal(store.listHermesReminders().length, 1);

    const destination = { accountId: 'acc', listId: 'list', name: 'Personal', area: 'Personal' as const, fallback: true, fresh: true, explicitMapping: true };
    const google = { accountId: 'acc', connectionGeneration: 'gen', fallbackListId: 'list', destinations: [destination] };
    store.publishProviderScope({ provider: 'google', resourceKind: 'task-list', accountId: 'acc', connectionGeneration: 'gen',
      containerId: 'list', containerName: 'Personal', records: [], coverageFrom: null, coverageTo: null, fetchedAt: at });
    const toGoogle = buildTaskMigrationPreview(store, google, store.readHermesFeed(), at);
    assert.equal(store.approveTaskMigration(toGoogle, 'migration-approval-1', at).outcome, 'queued');

    assert.deepEqual(await offered(), []);
    assert.deepEqual(store.listHermesReminders(), []);
    assert.equal(store.listReminders().length, 1);
  } finally { store.close(); }
});
