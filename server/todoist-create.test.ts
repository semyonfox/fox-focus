import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TaskCreateInput } from '../src/row-model.ts';
import { taskCreateNotes } from '../src/row-model.ts';
import { createTaskStatusActionWorker } from './action-worker.ts';
import { openStore } from './store.ts';
import { createTodoistService } from './todoist-sync.ts';

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

type Answer = 'ok' | 'unreachable' | 'lost' | 'refused' | 'unauthorized';

// keeps command IDs the way Todoist documents them: a repeat returns the first task and adds nothing
function fakeTodoist() {
  const state = { user: 'user-1', answer: 'ok' as Answer, hideTasks: false, sends: 0 };
  const tasks: Record<string, unknown>[] = [];
  const commands = new Map<string, string>();
  const fetch: typeof globalThis.fetch = async (input, init = {}) => {
    if (state.answer === 'unreachable') throw new TypeError('fetch failed');
    if (state.answer === 'unauthorized') return json({}, 401);
    const { pathname } = new URL(String(input));
    if (pathname === '/api/v1/user') return json({ id: state.user });
    if (pathname === '/api/v1/sync') {
      assert.ok(init.body instanceof URLSearchParams);
      const [command] = JSON.parse(String(init.body.get('commands'))) as [{ type: string; uuid: string; temp_id: string; args: Record<string, unknown> }];
      assert.equal(command.type, 'item_add');
      state.sends += 1;
      if (state.answer === 'refused') return json({ sync_status: { [command.uuid]: { error: 'Invalid argument value', http_code: 400 } } });
      let id = commands.get(command.uuid);
      if (!id) {
        id = `t${tasks.length + 1}`;
        commands.set(command.uuid, id);
        const due = command.args.due as { date: string } | undefined;
        tasks.push({
          id, project_id: command.args.project_id, content: command.args.content, description: command.args.description, priority: 1,
          labels: [], due: due ? { date: due.date, string: due.date, is_recurring: false } : null, child_order: 1,
          added_at: '2026-12-11T10:00:00Z', updated_at: '2026-12-11T10:00:00Z',
        });
      }
      return state.answer === 'lost' ? json({}, 502) : json({ sync_status: { [command.uuid]: 'ok' }, temp_id_mapping: { [command.temp_id]: id } });
    }
    if (pathname === '/api/v1/projects') return json({ results: [{ id: 'inbox', name: 'Inbox', inbox_project: true }], next_cursor: null });
    if (pathname === '/api/v1/sections') return json({ results: [], next_cursor: null });
    if (pathname === '/api/v1/tasks') return json({ results: state.hideTasks ? [] : tasks, next_cursor: null });
    if (pathname.startsWith('/api/v1/tasks/completed/')) return json({ items: [], next_cursor: null });
    const one = tasks.find(task => pathname === `/api/v1/tasks/${String(task.id)}`);
    return one ? json(one) : json({}, 404);
  };
  return { state, tasks, fetch };
}

async function setup() {
  const remote = fakeTodoist();
  const store = openStore(':memory:');
  let time = Date.parse('2026-12-11T10:00:00.000Z');
  const now = () => new Date(time);
  const service = createTodoistService(store.todoist, { token: () => 'test-only-token', fetch: remote.fetch, now });
  await service.sync();
  const inbox = service.inbox();
  assert.deepEqual(inbox, { accountId: 'user-1', projectId: 'inbox' });
  const google = async (): Promise<never> => { throw new Error('a new task must not go to Google'); };
  const worker = createTaskStatusActionWorker(store, {
    ...service, updateGoogleTaskCompletion: google, createGoogleTask: google, reconcileGoogleTaskCreate: google,
  }, { now });
  const input: TaskCreateInput = {
    destination: { accountId: inbox.accountId, listId: inbox.projectId }, nonce: 'nonce-1', title: 'Buy oat milk', notes: 'Two litres', doOn: '2026-12-20',
    plan: { priority: 'high', waiting: false, deadlineOn: null, plannedOn: null, plannedAt: null, estimateMinutes: 30 },
  };
  const queued = store.queueTaskCreateAction({
    ...input, provider: 'todoist', destinationName: 'Todoist Inbox', finalNotes: taskCreateNotes(input.notes, input.nonce),
  }, now().toISOString());
  assert.equal(queued.outcome, 'queued');
  if (queued.outcome !== 'queued') throw new Error('unreachable');
  return {
    remote, store, service,
    // each run moves past the longest retry delay
    run: async () => { time += 6 * 60_000; await worker.runOnce(); return store.getAction(queued.action.id); },
    wait: (ms: number) => { time += ms; },
    row: () => store.getTask(queued.task.id),
    plan: () => store.getTaskPlan(queued.task.id),
  };
}

test('a new task lands in the Todoist inbox with its text, due date and local plan', async () => {
  const { remote, store, run, row, plan } = await setup();
  try {
    assert.equal((await run())?.state, 'succeeded');
    assert.deepEqual(remote.tasks.map(task => [task.project_id, task.content, task.description]), [['inbox', 'Buy oat milk', 'Two litres\n\nFox-Focus-ID: nonce-1']]);
    assert.deepEqual(row()?.binding, { kind: 'todoist', ref: { accountId: 'user-1', listId: 'inbox', externalId: 't1' } });
    assert.equal(row()?.observed?.doOn, '2026-12-20');
    assert.equal(plan()?.priority, 'high');
  } finally { store.close(); }
});

test('a task keeps its text through a long Todoist outage and is added once when Todoist answers', async () => {
  const { remote, store, run, row } = await setup();
  try {
    for (const answer of ['unreachable', 'unauthorized'] as const) {
      remote.state.answer = answer;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const action = await run();
        assert.equal(action?.state, 'failed');
        assert.ok(action.nextAttemptAt, 'an outage never ends the retries');
        assert.match(action.error ?? '', /saved in Fox Focus/);
        assert.equal(action.payload.kind === 'task-create' && action.payload.title, 'Buy oat milk');
      }
    }
    assert.equal(remote.state.sends, 0);
    remote.state.answer = 'ok';
    assert.equal((await run())?.state, 'succeeded');
    assert.equal(row()?.binding.kind, 'todoist');
    assert.equal(remote.tasks.length, 1);
  } finally { store.close(); }
});

test('a lost answer never adds the task twice, even while Todoist does not list it yet', async () => {
  const { remote, store, run } = await setup();
  try {
    remote.state.answer = 'lost';
    remote.state.hideTasks = true;
    assert.equal((await run())?.state, 'unknown');
    assert.equal((await run())?.state, 'unknown');
    assert.equal(remote.state.sends, 2);
    remote.state.answer = 'unreachable';
    assert.equal((await run())?.state, 'unknown', 'a create that may have landed is never treated as unsent');
    remote.state.answer = 'ok';
    remote.state.hideTasks = false;
    assert.equal((await run())?.state, 'succeeded');
    assert.equal(remote.state.sends, 2, 'the task was found by its marker, not sent again');
    assert.equal(remote.tasks.length, 1);
  } finally { store.close(); }
});

test('an unconfirmed task is not sent again once Todoist may have forgotten the command', async () => {
  const { remote, store, run, wait } = await setup();
  try {
    remote.state.answer = 'lost';
    remote.state.hideTasks = true;
    await run();
    remote.state.answer = 'ok';
    wait(14 * 86_400_000);
    const action = await run();
    assert.deepEqual([action?.state, action?.nextAttemptAt, remote.state.sends], ['failed', null, 1]);
  } finally { store.close(); }
});

test('a sync that sees the task first joins it to the waiting row instead of listing it twice', async () => {
  const { remote, store, service, run, row } = await setup();
  try {
    remote.state.answer = 'lost';
    await run();
    remote.state.answer = 'ok';
    await service.sync();
    assert.equal(row()?.binding.kind, 'todoist');
    assert.equal(store.listTasks().length, 1);
    assert.equal((await run())?.state, 'succeeded');
    assert.equal(remote.state.sends, 1);
  } finally { store.close(); }
});

test('a refused task or a changed account stops without a retry and keeps the text', async () => {
  for (const change of [{ answer: 'refused' as const }, { user: 'user-2' }]) {
    const { remote, store, run, row } = await setup();
    try {
      Object.assign(remote.state, change);
      const action = await run();
      assert.equal(action?.state, 'answer' in change ? 'failed' : 'conflict');
      assert.equal(action?.nextAttemptAt, null);
      assert.equal(row()?.binding.kind, 'pending');
      assert.equal(action?.payload.kind === 'task-create' && action.payload.title, 'Buy oat milk');
      assert.equal(remote.tasks.length, 0);
    } finally { store.close(); }
  }
});
