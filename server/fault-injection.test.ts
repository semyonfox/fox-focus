import assert from 'node:assert/strict';
import { createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ASK_USER, GET_CONTEXT, SETTLE_THREAD, createAgentWorker, type AgentModelResponse } from './agent-worker.ts';
import { createTaskStatusActionWorker, type TaskStatusExecutionResult } from './action-worker.ts';
import { createApp } from './app.ts';
import { createConnections } from './connections.ts';
import { readHermesFeed } from './hermes.ts';
import { createLinearService } from './linear-sync.ts';
import { openStore, type Store } from './store.ts';
import { createTodoistService } from './todoist-sync.ts';

const password = 'test-only-password-at-least-24-characters';
const basic = `Basic ${Buffer.from(`fox:${password}`).toString('base64')}`;
const todoistKey = 'fake-todoist-fault-fixture';
const linearKey = 'fake-linear-fault-fixture';
const at = '2026-12-11T09:00:00.000Z';

type FailureMode = 'ok' | 'todoist-429' | 'todoist-500' | 'todoist-malformed' | 'todoist-timeout' | 'linear-503' | 'linear-bad';

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

function todoistTask(content: string) {
  return {
    id: 'rent-task', project_id: 'p1', section_id: null, parent_id: null, content, description: 'leave this',
    priority: 2, labels: ['home'], due: { date: '2026-12-20', is_recurring: false, string: '20 Dec' },
    checked: false, is_deleted: false, child_order: 1,
    added_at: '2026-12-01T09:00:00Z', updated_at: '2026-12-01T09:00:00Z',
  };
}

function linearIssue(title: string) {
  return {
    id: 'issue-1', identifier: 'ENG-9', title, description: 'keep me', priority: 2, dueDate: '2026-12-18',
    url: 'https://linear.app/acme/issue/ENG-9', updatedAt: '2026-12-10T09:00:00.000Z',
    state: { name: 'Todo', type: 'unstarted' }, team: { id: 'team-1', name: 'Engineering' },
    project: null, cycle: null, labels: { nodes: [{ name: 'bug' }] },
  };
}

function providerFetch(mode: () => FailureMode): typeof fetch {
  return async (input, init = {}) => {
    const url = new URL(String(input));
    const failure = mode();
    if (url.hostname === 'api.linear.app') {
      if (failure === 'linear-503') return jsonResponse({ error: 'unavailable' }, 503);
      if (failure === 'linear-bad') return jsonResponse({ data: { viewer: { id: 'viewer-1', assignedIssues: { nodes: [{ id: 'not-an-issue' }] } } } });
      return jsonResponse({
        data: { viewer: { id: 'viewer-1', assignedIssues: { nodes: [linearIssue('File the VAT return')], pageInfo: { hasNextPage: false, endCursor: null } } } },
      });
    }
    if (failure === 'todoist-timeout') {
      return new Promise((_resolve, reject) => {
        const signal = init.signal;
        const fail = () => reject(signal?.reason ?? new Error('aborted'));
        if (!signal) { reject(new Error('missing abort signal')); return; }
        if (signal.aborted) fail();
        else signal.addEventListener('abort', fail, { once: true });
      });
    }
    if (failure === 'todoist-429') return jsonResponse({ error: 'slow down' }, 429);
    if (failure === 'todoist-malformed') return new Response('{', { status: 200, headers: { 'content-type': 'application/json' } });
    if (failure === 'todoist-500' && url.pathname.includes('completed')) return jsonResponse({ error: 'boom' }, 500);
    const pages: Record<string, unknown> = {
      '/api/v1/user': { id: 'user-1' },
      '/api/v1/projects': { results: [{ id: 'p1', name: 'Personal', inbox_project: true }], next_cursor: null },
      '/api/v1/sections': { results: [], next_cursor: null },
      '/api/v1/tasks': { results: [todoistTask('Keep the rent')], next_cursor: null },
      '/api/v1/tasks/completed/by_completion_date': { items: [], next_cursor: null },
    };
    const body = pages[url.pathname];
    return jsonResponse(body ?? {}, body ? 200 : 404);
  };
}

function googleFingerprint(store: Store) {
  return {
    tasks: store.listTasks().filter(task => task.binding.kind === 'google').map(task => ({
      id: task.id, version: task.version, title: task.observed?.title ?? null,
      etag: task.observed?.etag ?? null, status: task.observed?.status ?? null,
    })),
    records: store.listProviderRecords(20, 'task').filter(record => record.provider === 'google').map(record => ({
      externalId: record.externalId, title: record.title, sourceVersion: record.sourceVersion,
    })),
  };
}

function todoistFingerprint(store: Store) {
  return store.todoist.listTasks().map(task => [task.id, task.content, task.description, task.dueOn, task.completedAt]);
}

function seedGoogle(store: Store) {
  store.publishProviderScope({
    provider: 'google', resourceKind: 'task-list', accountId: 'google-account', connectionGeneration: 'google-account',
    containerId: 'my-tasks', containerName: 'My Tasks', fetchedAt: at, coverageFrom: null, coverageTo: null,
    records: [{
      provider: 'google', kind: 'task', containerId: 'my-tasks', containerName: 'My Tasks', externalId: 'google-task-1',
      title: 'Book dentist', status: 'needsAction', startsAt: null, endsAt: null, startsOn: null, endsOn: null,
      allDay: false, dueOn: '2026-12-21', completedAt: null, sourceUpdatedAt: at, sourceVersion: 'etag-1',
      completionWritable: true, sourceUrl: null, sourceTimeZone: null, notes: 'Call in the morning',
    }],
  });
}

function stack(mode: () => FailureMode) {
  const store = openStore(':memory:');
  seedGoogle(store);
  const fetchImpl = providerFetch(mode);
  const keys = store.apiKeys(null, { TODOIST_API_TOKEN: todoistKey, LINEAR_API_KEY: linearKey });
  const todoist = createTodoistService(store.todoist, { token: () => keys.token('todoist'), fetch: fetchImpl, now: () => new Date(at), timeoutMs: 40 });
  const linear = createLinearService(store.linear, { token: () => keys.token('linear'), fetch: fetchImpl, now: () => new Date(at), timeoutMs: 40 });
  return { store, todoist, linear };
}

test('Todoist and Linear failures leave Google tasks and the last good mirror untouched', async () => {
  let failure: FailureMode = 'ok';
  const { store, todoist, linear } = stack(() => failure);
  try {
    assert.equal((await todoist.sync()).outcome, 'synced');
    assert.equal((await linear.sync()).outcome, 'synced');
    const google = googleFingerprint(store);
    const savedTodoist = todoistFingerprint(store);
    const savedLinear = linear.issues().map(issue => [issue.id, issue.title, issue.description]);
    assert.deepEqual(savedTodoist, [['rent-task', 'Keep the rent', 'leave this', '2026-12-20', null]]);
    assert.equal(savedLinear[0]?.[1], 'File the VAT return');
    assert.equal(google.tasks[0]?.title, 'Book dentist');

    const cases: Array<[FailureMode, string]> = [
      ['todoist-429', 'rate limiting'],
      ['todoist-500', 'returned an error'],
      ['todoist-malformed', 'could not read'],
      ['todoist-timeout', 'could not be reached'],
      ['linear-503', 'returned an error'],
      ['linear-bad', 'could not read'],
    ];
    for (const [next, notice] of cases) {
      failure = next;
      const result = next.startsWith('linear') ? await linear.sync() : await todoist.sync();
      assert.equal(result.outcome, 'failed', next);
      assert.match(result.notice, new RegExp(notice));
      assert.match(result.notice, /kept/);
      assert.deepEqual(googleFingerprint(store), google);
      assert.deepEqual(todoistFingerprint(store), savedTodoist);
      assert.deepEqual(linear.issues().map(issue => [issue.id, issue.title, issue.description]), savedLinear);
    }
  } finally { store.close(); }
});

function hermesSchema(db: DatabaseSync) {
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA wal_autocheckpoint=0;
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT, result TEXT,
      workspace_path TEXT, session_id TEXT, assignee TEXT, status TEXT NOT NULL,
      priority INTEGER NOT NULL, created_at INTEGER NOT NULL, started_at INTEGER, completed_at INTEGER
    );
    CREATE TABLE task_events (id INTEGER PRIMARY KEY, task_id TEXT, created_at INTEGER);
    CREATE TABLE task_links (parent_id TEXT, child_id TEXT);
  `);
}

test('a read-only Hermes board replays the WAL snapshot and a corrupt file stays unavailable', { skip: process.getuid?.() === 0 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'fox-fault-hermes-'));
  const path = join(dir, 'kanban.db');
  const db = new DatabaseSync(path);
  let closed = false;
  try {
    hermesSchema(db);
    const insert = db.prepare('INSERT INTO tasks (id,title,status,priority,created_at) VALUES (?,?,?,?,?)');
    insert.run('t_main', 'Checkpointed', 'todo', 1, 100);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    insert.run('t_wal', 'Only in WAL', 'todo', 2, 200);
    const copyDir = mkdtempSync(join(tmpdir(), 'fox-fault-hermes-copy-'));
    const copy = join(copyDir, 'kanban.db');
    copyFileSync(path, copy);
    for (const suffix of ['-wal', '-shm']) copyFileSync(`${path}${suffix}`, `${copy}${suffix}`);
    db.close();
    closed = true;
    const before = readFileSync(copy);
    chmodSync(copyDir, 0o555);
    const feed = readHermesFeed({ dbPath: copy, now: () => new Date(at) });
    assert.equal(feed.state, 'connected');
    if (feed.state !== 'connected') return;
    assert.deepEqual(feed.board.tasks.map(task => task.title).sort(), ['Checkpointed', 'Only in WAL']);
    chmodSync(copyDir, 0o755);
    assert.deepEqual(readFileSync(copy), before);
    rmSync(copyDir, { recursive: true, force: true });

    writeFileSync(path, 'this is not a sqlite database');
    assert.equal(readHermesFeed({ dbPath: path, now: () => new Date(at) }).state, 'unavailable');
    assert.equal(readHermesFeed({ dbPath: join(dir, 'missing.db'), now: () => new Date(at) }).state, 'unavailable');
    const empty = new DatabaseSync(join(dir, 'empty.db'));
    empty.close();
    assert.equal(readHermesFeed({ dbPath: join(dir, 'empty.db'), now: () => new Date(at) }).state, 'unavailable');
  } finally {
    if (!closed) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function remote(title: string, version: string) {
  return {
    outcome: 'succeeded' as const, sourceStatus: 'completed', sourceVersion: version, sourceUpdatedAt: at, completedAt: at,
    current: {
      title, notes: 'Call in the morning', state: 'completed' as const, completedAt: at, dueOn: '2026-12-21',
      parentId: null, position: '0001', sourceUrl: null, version, updatedAt: at, completionWritable: true,
    },
  };
}

test('an expired task-status lease settles once and a replay cannot apply the stale claim', async () => {
  const store = openStore(':memory:');
  let nowMs = Date.parse('2026-09-14T10:00:00.000Z');
  const now = () => new Date(nowMs);
  try {
    seedGoogle(store);
    const task = store.listTasks()[0];
    assert.ok(task);
    const app = createApp(store, password, undefined, undefined, { now });
    const post = (version: number) => app.request(`/api/v1/tasks/${task.id}/status`, {
      method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' },
      body: JSON.stringify({ version, state: 'completed' }),
    });
    assert.equal((await post(task.version)).status, 202);
    assert.equal((await post(task.version)).status, 409);
    assert.equal(store.listActions().filter(action => action.state === 'queued').length, 1);

    let calls = 0;
    const saved = { id: '', claimId: '' };
    let worker: ReturnType<typeof createTaskStatusActionWorker> | null = null;
    const executor = async (): Promise<TaskStatusExecutionResult> => {
      calls += 1;
      if (calls === 1) {
        nowMs += 5_000;
        const settled = await worker?.runOnce();
        assert.equal(settled?.state, 'succeeded');
        return remote('Stale overwrite', 'stale-etag');
      }
      const running = store.listActions().find(action => action.state === 'running' && action.claimId);
      if (!running?.claimId) throw new Error('recovered claim is missing');
      saved.id = running.id;
      saved.claimId = running.claimId;
      return remote('Fresh readback', 'fresh-etag');
    };
    const idle = async () => ({ outcome: 'unknown' as const, notice: '' });
    const idleWrite = async () => ({ outcome: 'failed' as const, notice: '', retryable: false });
    worker = createTaskStatusActionWorker(store, {
      updateGoogleTaskCompletion: executor,
      updateTodoistTaskCompletion: idleWrite, createGoogleTask: idleWrite,
      reconcileGoogleTaskCreate: idle, createTodoistTask: idle, reconcileTodoistTaskCreate: idle,
    }, { now, leaseMilliseconds: 1_000 });
    assert.equal(await worker.runOnce(), null);
    assert.equal(calls, 2);
    const current = store.getTask(task.id);
    assert.equal(current?.observed?.title, 'Fresh readback');
    assert.equal(current?.observed?.etag, 'fresh-etag');
    assert.equal(current?.observed?.status, 'completed');
    assert.notEqual(saved.claimId, '');
    assert.equal(store.settleTaskStatusAction(saved.id, saved.claimId, remote('Poison', 'poison-etag'), now().toISOString()), null);
    assert.equal(store.getTask(task.id)?.observed?.title, 'Fresh readback');
    assert.equal((await post(task.version)).status, 409);
    assert.equal(await worker.runOnce(), null);
    assert.equal(calls, 2);
    assert.equal(store.listActions().filter(action => action.state === 'succeeded').length, 1);
  } finally { store.close(); }
});

test('saved API keys are AES-256-GCM at rest and never appear in an API response', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fox-fault-keys-'));
  const path = join(dir, 'workspace.sqlite');
  const master = randomBytes(32).toString('base64url');
  const tdVal = 'fake-saved-todoist-value';
  const linVal = 'fake-saved-linear-value';
  const store = openStore(path);
  try {
    const keys = store.apiKeys(master, {});
    keys.save('todoist', tdVal, at);
    keys.save('linear', linVal, at);
    assert.equal(keys.token('todoist'), tdVal);
    const raw = readFileSync(path);
    assert.equal(raw.includes(tdVal), false);
    assert.equal(raw.includes(linVal), false);
    const db = new DatabaseSync(path, { readOnly: true });
    const row = db.prepare('SELECT iv, ciphertext, tag FROM api_keys WHERE provider=?').get('todoist') as {
      iv: string; ciphertext: string; tag: string;
    };
    db.close();
    const iv = Buffer.from(row.iv, 'base64url');
    const tag = Buffer.from(row.tag, 'base64url');
    assert.equal(iv.length, 12);
    assert.equal(tag.length, 16);
    const decipher = createDecipheriv('aes-256-gcm', Buffer.from(master, 'base64url'), iv);
    decipher.setAAD(Buffer.from('fox-focus:api-key:v1:todoist'));
    decipher.setAuthTag(tag);
    assert.equal(Buffer.concat([decipher.update(Buffer.from(row.ciphertext, 'base64url')), decipher.final()]).toString('utf8'), tdVal);
    const swapped = createDecipheriv('aes-256-gcm', Buffer.from(master, 'base64url'), iv);
    swapped.setAAD(Buffer.from('fox-focus:api-key:v1:linear'));
    swapped.setAuthTag(tag);
    const ciphertext = Buffer.from(row.ciphertext, 'base64url');
    assert.throws(() => Buffer.concat([swapped.update(ciphertext), swapped.final()]));
    assert.equal(store.apiKeys(randomBytes(32).toString('base64url'), {}).token('todoist'), null);
    assert.equal(store.apiKeys(randomBytes(16).toString('base64url'), {}).token('todoist'), null);

    const fetchImpl: typeof fetch = async () => jsonResponse({ id: 'user-1' });
    const live = store.apiKeys(master, {});
    const connections = createConnections(live, {
      todoist: createTodoistService(store.todoist, { token: () => live.token('todoist'), fetch: fetchImpl }),
      linear: createLinearService(store.linear, { token: () => live.token('linear'), fetch: fetchImpl }),
    }, { fetch: fetchImpl });
    const app = createApp(store, password, undefined, undefined, { connections });
    for (const route of ['/api/v1/connections', '/api/v1/integrations', '/api/v1/rows', '/api/v1/workspace', '/api/v1/hermes', '/api/v1/task-actions', '/api/v1/changes']) {
      const body = await (await app.request(route, { headers: { authorization: basic } })).text();
      assert.equal(body.includes(tdVal) || body.includes(linVal), false, route);
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP and Fox never receive a provider write or approval tool', async () => {
  const store = openStore(':memory:');
  const mcpToken = 'mcp-fault-token-at-least-24-characters';
  try {
    const app = createApp(store, password, undefined, undefined, {
      now: () => new Date(at), mcpToken, taskStatusToken: 'hermes-fault-token-at-least-24-chars',
      agentWorker: { kick: () => {} },
    });
    const listed = await app.request('/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${mcpToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    const tools = await listed.json() as { result: { tools: Array<{ name: string }> } };
    const names = tools.result.tools.map(tool => tool.name);
    assert.deepEqual(names, ['today', 'list_tasks', 'list_boards', 'search_tasks', 'list_threads', 'read_thread', 'start_thread', 'reply', 'settle', 'dismiss', 'snooze']);
    for (const name of names) assert.doesNotMatch(name, /approve|gmail|calendar|todoist|linear|google|delete|send|complete/);
    for (const name of ['approve', 'approve_action', 'complete_task', 'send_email', 'create_task', 'delete_task', 'update_calendar']) {
      const called = await app.request('/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${mcpToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: {} } }),
      });
      const body = await called.json() as { result: { isError?: boolean } };
      assert.equal(body.result.isError, true, name);
    }
    assert.equal(store.listActions().length, 0);

    const usage = { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
    const model = 'claude-opus-5-5';
    const responses: AgentModelResponse[] = [
      { content: [{ type: 'tool_use', id: 'toolu_approve', name: 'approve_task_completion', input: {} }], stop_reason: 'tool_use', model, usage },
      { content: [{ type: 'tool_use', id: 'toolu_send', name: 'send_email', input: {} }], stop_reason: 'tool_use', model, usage },
      { content: [{ type: 'text', text: 'I cannot change that.' }], stop_reason: 'end_turn', model, usage },
    ];
    type ModelParams = Parameters<Parameters<typeof createAgentWorker>[1]['create']>[0];
    const calls: ModelParams[] = [];
    const created = store.createJob({ title: 'Book the NCT', instruction: 'Book my NCT', taskId: null, inboxId: null, assistant: 'fox' }, at);
    assert.equal(created.outcome, 'created');
    await createAgentWorker(store, {
      create: async params => {
        calls.push(params);
        const next = responses.shift();
        if (!next) throw new Error('no scripted response');
        return next;
      },
    }, { now: () => new Date(at) }).runUntilIdle();
    assert.deepEqual(calls[0]?.tools?.map(tool => 'name' in tool ? tool.name : null), [GET_CONTEXT, ASK_USER, SETTLE_THREAD]);
    assert.equal(calls.length, 3);
    const system = JSON.stringify(calls[0]?.system);
    assert.match(system, /cannot create or complete tasks/);
    assert.equal(store.listActions().length, 0);
    assert.equal(store.listJobs()[0]?.resultKind, 'complete');
  } finally { store.close(); }
});
