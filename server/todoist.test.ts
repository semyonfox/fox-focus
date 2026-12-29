import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTaskStatusActionWorker } from './action-worker.ts';
import { openStore } from './store.ts';
import { parseTodoistDue, readTodoistSnapshot } from './todoist.ts';
import { createTodoistService } from './todoist-sync.ts';

const token = 'test-only-todoist-token-0123456789';

type Captured = { url: URL; init: RequestInit };

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

function task(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id, project_id: 'p1', section_id: null, parent_id: null, content: `Task ${id}`, description: '',
    priority: 1, labels: [], due: null, checked: false, is_deleted: false, child_order: 1,
    added_at: '2026-12-01T09:00:00Z', updated_at: '2026-12-01T09:00:00Z', ...overrides,
  };
}

function todoist(pages: Record<string, Array<Response | (() => Response)>>) {
  const requests: Captured[] = [];
  const fetch: typeof globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    requests.push({ url, init });
    const next = pages[url.pathname]?.shift();
    assert.ok(next, `unexpected request to ${url.pathname}`);
    return typeof next === 'function' ? next() : next;
  };
  return { fetch, requests };
}

function snapshotPages(tasks: unknown[], user = 'user-1', completed: unknown[] = []) {
  return {
    '/api/v1/tasks/completed/by_completion_date': [json({ items: completed, next_cursor: null })],
    '/api/v1/user': [json({ id: user })],
    '/api/v1/projects': [json({ results: [{ id: 'p1', name: 'Personal' }], next_cursor: null })],
    '/api/v1/sections': [json({ results: [{ id: 's1', project_id: 'p1', name: 'Errands' }], next_cursor: null })],
    '/api/v1/tasks': [json({ results: tasks, next_cursor: null })],
  };
}

test('Todoist due values keep date-only, floating and fixed times apart across the Dublin DST change', () => {
  assert.deepEqual(parseTodoistDue({ date: '2026-12-11', string: 'today', is_recurring: false }), {
    dueOn: '2026-12-11', dueAt: null, dueTime: null, dueString: 'today', recurring: false,
  });
  assert.deepEqual(parseTodoistDue({ date: '2026-12-11T09:30:00', timezone: null, string: 'at 9:30', is_recurring: true }), {
    dueOn: '2026-12-11', dueAt: null, dueTime: '09:30', dueString: 'at 9:30', recurring: true,
  });
  // 23:30 UTC is 00:30 Irish summer time on the night the clocks go back
  assert.deepEqual(parseTodoistDue({ date: '2026-10-24T23:30:00.000000Z', timezone: 'Europe/Dublin', string: 'x', is_recurring: false }), {
    dueOn: '2026-10-25', dueAt: '2026-10-24T23:30:00.000Z', dueTime: null, dueString: 'x', recurring: false,
  });
  assert.equal(parseTodoistDue({ date: '2026-10-25T00:30:00.000000Z', is_recurring: false })?.dueOn, '2026-10-25');
  assert.equal(parseTodoistDue({ date: 'tomorrow', is_recurring: false }), null);
  assert.equal(parseTodoistDue({ date: '2026-12-11' }), null);
  assert.equal(parseTodoistDue({ date: '2026-02-30T09:00:00Z', is_recurring: false }), null);
  assert.equal(parseTodoistDue({ date: '2028-02-29T23:59:59.999999', is_recurring: false })?.dueTime, '23:59');
  for (const time of ['24:00', '09:60', '09:30:60']) {
    assert.equal(parseTodoistDue({ date: `2026-12-11T${time}`, is_recurring: false }), null);
  }
});

test('a Todoist snapshot reads every page with the bearer token and only sends GET requests', async () => {
  const transport = todoist({
    ...snapshotPages([]),
    '/api/v1/tasks': [
      json({ results: [task('1'), task('2', { checked: true })], next_cursor: 'page-2' }),
      json({ results: [task('3', { section_id: 's1', labels: ['uni'], priority: 4 })], next_cursor: null }),
    ],
  });
  const result = await readTodoistSnapshot({ token, fetch: transport.fetch });
  assert.ok(result.ok);
  assert.deepEqual(result.value.tasks.map(item => item.id), ['1', '3']);
  assert.equal(result.value.accountId, 'user-1');
  const taskPages = transport.requests.filter(request => request.url.pathname === '/api/v1/tasks');
  assert.equal(taskPages[1].url.searchParams.get('cursor'), 'page-2');
  for (const request of transport.requests) {
    assert.equal(request.url.origin, 'https://api.todoist.com');
    assert.equal(request.init.method, 'GET');
    assert.equal(new Headers(request.init.headers).get('authorization'), `Bearer ${token}`);
  }
});

test('one malformed Todoist task or a repeated cursor fails the snapshot instead of dropping tasks', async () => {
  const malformed = todoist(snapshotPages([task('1'), task('2', { priority: 9 })]));
  assert.deepEqual(await readTodoistSnapshot({ token, fetch: malformed.fetch }), { ok: false, failure: 'invalid-response' });
  const looping = todoist({
    ...snapshotPages([]),
    '/api/v1/tasks': [json({ results: [], next_cursor: 'same' }), json({ results: [], next_cursor: 'same' })],
  });
  assert.deepEqual(await readTodoistSnapshot({ token, fetch: looping.fetch }), { ok: false, failure: 'invalid-response' });
});

const NOW = new Date('2026-12-11T10:00:00Z');

function todoistRows(store: ReturnType<typeof openStore>) {
  return store.listTasks().flatMap(row => row.binding.kind === 'todoist'
    ? [[row.binding.ref.accountId, row.binding.ref.externalId, row.observed?.status, row.observed?.doOn, row.unavailableAt !== null]]
    : []).sort((first, second) => String(first[1]).localeCompare(String(second[1])));
}

test('Todoist tasks become native rows with a plan, a failed refresh keeps them and absent tasks turn unavailable', async () => {
  const store = openStore(':memory:');
  try {
    let pages = snapshotPages([
      task('1', { due: { date: '2026-12-10', string: 'yesterday', is_recurring: false } }),
      task('2', { section_id: 's1', labels: ['home'], priority: 4 }),
    ], 'user-1', [{ ...task('3', { checked: true }), completed_at: '2026-12-09T18:00:00.000000Z' }]);
    const fetch: typeof globalThis.fetch = (input, init) => todoist(pages).fetch(input, init);
    const service = createTodoistService(store.todoist, { token: () => token, fetch, now: () => NOW });
    assert.deepEqual(await service.sync(), { outcome: 'synced', recordCount: 3 });
    assert.deepEqual(todoistRows(store), [
      ['user-1', '1', 'open', '2026-12-10', false],
      ['user-1', '2', 'open', null, false],
      ['user-1', '3', 'completed', null, false],
    ]);
    const urgent = store.listTasks().find(row => row.binding.kind === 'todoist' && row.binding.ref.externalId === '2');
    assert.equal(urgent && store.getTaskPlan(urgent.id)?.priority, 'high');
    assert.deepEqual(service.records().map(record => [record.externalId, record.sectionName, record.status]), [
      ['1', null, 'open'], ['2', 'Errands', 'open'], ['3', null, 'completed'],
    ]);

    pages = { ...snapshotPages([]), '/api/v1/tasks': [json({}, 503)] };
    assert.equal((await service.sync()).outcome, 'failed');
    assert.equal(todoistRows(store).length, 3);
    assert.match(service.providerStatus().sync.lastError ?? '', /previous tasks were kept/);

    pages = snapshotPages([task('2')]);
    assert.equal((await service.sync()).outcome, 'synced');
    assert.deepEqual(todoistRows(store).map(row => [row[1], row[4]]), [['1', true], ['2', false], ['3', true]]);
    assert.deepEqual(service.records().map(record => record.externalId), ['2']);

    pages = snapshotPages([task('1'), task('2')]);
    assert.equal((await service.sync()).outcome, 'synced');
    assert.deepEqual(todoistRows(store).map(row => [row[1], row[4]]), [['1', false], ['2', false], ['3', true]]);

    pages = snapshotPages([task('9')], 'user-2');
    await service.sync();
    assert.deepEqual(todoistRows(store).filter(row => !row[4]).map(row => [row[0], row[1]]), [['user-2', '9']]);
  } finally { store.close(); }
});

async function approveAndRun(
  store: ReturnType<typeof openStore>,
  externalId: string,
  state: 'open' | 'completed',
  pages: Record<string, Array<Response | (() => Response)>>,
  pause?: (ms: number) => Promise<void>,
) {
  const row = store.listTasks().find(candidate => candidate.binding.kind === 'todoist' && candidate.binding.ref.externalId === externalId);
  assert.ok(row);
  assert.equal(store.queueTaskStatusAction(row.id, row.version, state, NOW.toISOString()).outcome, 'queued');
  const transport = todoist(pages);
  const service = createTodoistService(store.todoist, { token: () => token, fetch: transport.fetch, now: () => NOW, ...(pause ? { pause } : {}) });
  const unused = async () => ({ outcome: 'failed' as const, notice: 'unused', retryable: false });
  const worker = createTaskStatusActionWorker(store, {
    updateTodoistTaskCompletion: service.updateTodoistTaskCompletion,
    updateGoogleTaskCompletion: unused,
    createGoogleTask: unused,
    reconcileGoogleTaskCreate: async () => ({ outcome: 'unknown', notice: 'unused' }),
    createTodoistTask: service.createTodoistTask,
    reconcileTodoistTaskCreate: service.reconcileTodoistTaskCreate,
  }, { now: () => NOW });
  const action = await worker.runOnce();
  const writes = transport.requests.filter(request => request.init.method === 'POST').map(request => request.url.pathname);
  return { action, row: store.getTask(row.id), writes };
}

async function seeded(tasks: unknown[], completed: unknown[] = []) {
  const store = openStore(':memory:');
  const service = createTodoistService(store.todoist, { token: () => token, fetch: todoist(snapshotPages(tasks, 'user-1', completed)).fetch, now: () => NOW });
  await service.sync();
  return store;
}

const done = (id: string, overrides: Record<string, unknown> = {}) =>
  ({ ...task(id, { checked: true, ...overrides }), completed_at: '2026-12-11T10:00:00.000000Z' });

test('an approved Todoist completion closes the task and settles only after the completed readback', async () => {
  const store = await seeded([task('1')]);
  try {
    const { action, row, writes } = await approveAndRun(store, '1', 'completed', {
      '/api/v1/tasks/1': [json(task('1')), json({}, 404)],
      '/api/v1/tasks/1/close': [new Response(null, { status: 204 })],
      '/api/v1/tasks/completed/by_completion_date': [json({ items: [done('1')] })],
    });
    assert.deepEqual(writes, ['/api/v1/tasks/1/close']);
    assert.equal(action?.state, 'succeeded');
    assert.equal(action?.payload.kind === 'task-status' && action.payload.provider, 'todoist');
    assert.equal(row?.observed?.status, 'completed');
  } finally { store.close(); }
});

test('completing a recurring Todoist task settles on the next occurrence and keeps the row open', async () => {
  const recurring = (date: string) => task('1', { due: { date, string: 'every day', is_recurring: true } });
  const store = await seeded([recurring('2026-12-11')]);
  try {
    const { action, row } = await approveAndRun(store, '1', 'completed', {
      '/api/v1/tasks/1': [json(recurring('2026-12-11')), json(recurring('2026-12-12'))],
      '/api/v1/tasks/1/close': [new Response(null, { status: 204 })],
    });
    assert.equal(action?.state, 'succeeded');
    assert.deepEqual([row?.observed?.status, row?.observed?.doOn], ['open', '2026-12-12']);
  } finally { store.close(); }
});

test('a Todoist task that changed or vanished after approval is never written', async () => {
  const store = await seeded([task('1'), task('2')]);
  try {
    const changed = await approveAndRun(store, '1', 'completed', {
      '/api/v1/tasks/1': [json(task('1', { content: 'Renamed in Todoist' }))],
    });
    assert.equal(changed.action?.state, 'conflict');
    assert.deepEqual(changed.writes, []);

    const gone = await approveAndRun(store, '2', 'completed', {
      '/api/v1/tasks/2': [json({}, 404)],
      '/api/v1/tasks/completed/by_completion_date': [json({ items: [] })],
    });
    assert.deepEqual([gone.action?.state, gone.action?.nextAttemptAt], ['failed', null]);
    assert.deepEqual(gone.writes, []);
  } finally { store.close(); }
});

test('an approved Todoist reopen finds the completed task, reopens it and reads it back as active', async () => {
  const store = await seeded([], [done('3')]);
  try {
    const { action, row, writes } = await approveAndRun(store, '3', 'open', {
      '/api/v1/tasks/3': [json({}, 404), json(task('3'))],
      '/api/v1/tasks/completed/by_completion_date': [json({ items: [done('3')] })],
      '/api/v1/tasks/3/reopen': [new Response(null, { status: 204 })],
    });
    assert.deepEqual(writes, ['/api/v1/tasks/3/reopen']);
    assert.equal(action?.state, 'succeeded');
    assert.equal(row?.observed?.status, 'open');
  } finally { store.close(); }
});

test('a Todoist close that is still open on the first read settles when the next read matches', async () => {
  const store = await seeded([task('1')]);
  try {
    const { action, row } = await approveAndRun(store, '1', 'completed', {
      '/api/v1/tasks/1': [json(task('1')), json(task('1')), json({}, 404)],
      '/api/v1/tasks/1/close': [new Response(null, { status: 204 })],
      '/api/v1/tasks/completed/by_completion_date': [json({ items: [done('1')] })],
    }, async () => {});
    assert.equal(action?.state, 'succeeded');
    assert.equal(row?.observed?.status, 'completed');
  } finally { store.close(); }
});

test('a checked Todoist readback counts as completed without the history list', async () => {
  const store = await seeded([task('1')]);
  try {
    const { action, row, writes } = await approveAndRun(store, '1', 'completed', {
      '/api/v1/tasks/1': [json(task('1')), json(done('1'))],
      '/api/v1/tasks/1/close': [new Response(null, { status: 204 })],
    });
    assert.deepEqual(writes, ['/api/v1/tasks/1/close']);
    assert.equal(action?.state, 'succeeded');
    assert.equal(row?.observed?.status, 'completed');
  } finally { store.close(); }
});

test('closing a recurring Todoist task on the same day settles when the due time moves', async () => {
  const recurring = (time: string) => task('1', {
    due: { date: `2026-12-11T${time}:00`, string: 'every day', is_recurring: true },
  });
  const store = await seeded([recurring('09:00')]);
  try {
    const { action, row } = await approveAndRun(store, '1', 'completed', {
      '/api/v1/tasks/1': [json(recurring('09:00')), json(recurring('18:00'))],
      '/api/v1/tasks/1/close': [new Response(null, { status: 204 })],
    });
    assert.equal(action?.state, 'succeeded');
    assert.equal(row?.observed?.status, 'open');
    assert.equal(row?.observed?.doOn, '2026-12-11');
  } finally { store.close(); }
});

test('one tick closes a recurring Todoist task at most once when its result is lost', async () => {
  const recurring = (time: string) => task('1', {
    due: { date: `2026-12-11T${time}:00`, string: 'every 4 hours', is_recurring: true },
  });
  const offline = () => { throw new TypeError('network down'); };
  const cases = [
    { close: () => new Response(null, { status: 204 }), reads: [offline, json(recurring('13:00'))], state: 'succeeded' },
    { close: offline, reads: [json(recurring('13:00'))], state: 'succeeded' },
    { close: () => new Response(null, { status: 204 }), reads: [offline, offline, offline], state: 'failed' },
    { close: offline, reads: [json(recurring('09:00')), json(recurring('09:00')), json(recurring('09:00'))], state: 'failed' },
  ];
  for (const { close, reads, state } of cases) {
    const store = await seeded([recurring('09:00')]);
    try {
      const { action, writes } = await approveAndRun(store, '1', 'completed', {
        '/api/v1/tasks/1': [json(recurring('09:00')), ...reads],
        '/api/v1/tasks/1/close': [close],
      }, async () => {});
      assert.deepEqual([action?.state, action?.nextAttemptAt], [state, null]);
      assert.deepEqual(writes, ['/api/v1/tasks/1/close']);
    } finally { store.close(); }
  }

  const store = await seeded([recurring('09:00'), task('2')]);
  try {
    for (const row of store.listTasks()) store.queueTaskStatusAction(row.id, row.version, 'completed', NOW.toISOString());
    assert.ok(store.claimNextTaskStatusAction(NOW.toISOString(), 1_000));
    assert.ok(store.claimNextTaskStatusAction(NOW.toISOString(), 1_000));
    const rerun = store.claimNextTaskStatusAction(new Date(NOW.getTime() + 2_000).toISOString(), 1_000);
    assert.equal(rerun?.payload.kind === 'task-status' && rerun.payload.target.externalId, '2');
    assert.deepEqual(store.listActions(['failed']).map(action => action.nextAttemptAt), [null]);
  } finally { store.close(); }
});

test('a rejected Todoist token is reported without exposing the token', async () => {
  const store = openStore(':memory:');
  try {
    const service = createTodoistService(store.todoist, { token: () => token, fetch: todoist({ '/api/v1/user': [json({}, 401)] }).fetch });
    const result = await service.sync();
    assert.equal(result.outcome, 'failed');
    assert.doesNotMatch(JSON.stringify([result, service.providerStatus(), service.records()]), new RegExp(token));
  } finally { store.close(); }
});
