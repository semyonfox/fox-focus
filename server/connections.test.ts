import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from './app.ts';
import { createConnections, secretFromEnvironment } from './connections.ts';
import { createLinearService } from './linear-sync.ts';
import { openStore } from './store.ts';
import { createTodoistService } from './todoist-sync.ts';

const password = 'test-only-password-at-least-24-characters';
const authorization = `Basic ${Buffer.from(`fox:${password}`).toString('base64')}`;
const todoistKey = 'test-only-todoist-key-0123456789';
const linearKey = 'lin_api_test_only_0123456789';

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

function issue(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id, identifier: `ENG-${id}`, title: `Issue ${id}`, description: '', priority: 2, dueDate: null,
    url: `https://linear.app/acme/issue/ENG-${id}`, updatedAt: '2026-12-10T09:00:00.000Z',
    state: { name: 'In Progress', type: 'started' }, team: { id: 't1', name: 'Engineering' },
    project: null, cycle: null, labels: { nodes: [] }, ...overrides,
  };
}

// one fake for both providers. Linear requests are recorded so the test can prove they are read-only queries
function providers(options: { linearPages?: unknown[][]; linearStatus?: number } = {}) {
  const linearBodies: Array<{ query: string; variables: Record<string, unknown> }> = [];
  const pages = [...(options.linearPages ?? [[issue('1')]])];
  const fetch: typeof globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const auth = new Headers(init.headers).get('authorization');
    if (url.hostname === 'api.linear.app') {
      const body = JSON.parse(String(init.body)) as { query: string; variables: Record<string, unknown> };
      linearBodies.push(body);
      if (auth !== linearKey) return json({ errors: [{ extensions: { code: 'AUTHENTICATION_ERROR' } }] }, 400);
      if (options.linearStatus) return json({}, options.linearStatus);
      if (body.query.startsWith('query Viewer')) return json({ data: { viewer: { id: 'viewer-1' } } });
      const nodes = pages.shift() ?? [];
      return json({ data: { viewer: { id: 'viewer-1', assignedIssues: { nodes, pageInfo: { hasNextPage: pages.length > 0, endCursor: `c${pages.length}` } } } } });
    }
    if (auth !== `Bearer ${todoistKey}`) return json({}, 401);
    const bodies: Record<string, unknown> = {
      '/api/v1/user': { id: 'user-1' },
      '/api/v1/projects': { results: [{ id: 'p1', name: 'Personal' }], next_cursor: null },
      '/api/v1/sections': { results: [], next_cursor: null },
      '/api/v1/tasks': { results: [], next_cursor: null },
      '/api/v1/tasks/completed/by_completion_date': { items: [], next_cursor: null },
    };
    return json(bodies[url.pathname] ?? {}, bodies[url.pathname] ? 200 : 404);
  };
  return { fetch, linearBodies };
}

function setup(fetch: typeof globalThis.fetch) {
  const store = openStore(':memory:');
  const keys = store.apiKeys(randomBytes(32).toString('base64url'), {});
  const todoist = createTodoistService(store.todoist, { token: () => keys.token('todoist'), fetch });
  const linear = createLinearService(store.linear, { token: () => keys.token('linear'), fetch });
  const connections = createConnections(keys, { todoist, linear }, { fetch });
  const app = createApp(store, password, undefined, undefined, { connections });
  const request = (path: string, init: RequestInit = {}) =>
    app.request(path, { ...init, headers: { authorization, ...init.headers } });
  return { store, linear, request };
}

test('a key file wins over the variable and an empty file stops startup', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fox-focus-keys-'));
  try {
    const file = join(dir, 'key');
    writeFileSync(file, `${todoistKey}\n`);
    assert.equal(secretFromEnvironment({ TODOIST_API_TOKEN_FILE: file, TODOIST_API_TOKEN: 'other' }, 'TODOIST_API_TOKEN'), todoistKey);
    assert.equal(secretFromEnvironment({ LINEAR_API_KEY: ` ${linearKey} ` }, 'LINEAR_API_KEY'), linearKey);
    assert.equal(secretFromEnvironment({}, 'LINEAR_API_KEY'), null);
    writeFileSync(file, '\n');
    assert.throws(() => secretFromEnvironment({ TODOIST_API_TOKEN_FILE: file }, 'TODOIST_API_TOKEN'), /empty/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('connecting from the UI verifies the key, stores it encrypted and never sends it back', async () => {
  const { store, request } = setup(providers().fetch);
  try {
    const providerNames = async () => ((await (await request('/api/v1/integrations')).json()) as { providers: Array<{ provider: string }> })
      .providers.map(provider => provider.provider).filter(name => name === 'todoist' || name === 'linear');
    assert.deepEqual(await providerNames(), []);

    const put = (provider: string, token: string) => request(`/api/v1/connections/${provider}`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }),
    });
    assert.equal((await put('todoist', 'wrong-key-0123456789')).status, 400);
    assert.deepEqual(await providerNames(), []);

    const connected = await put('todoist', todoistKey);
    assert.equal(connected.status, 200);
    assert.doesNotMatch(await connected.text(), new RegExp(todoistKey));
    assert.equal((await put('linear', linearKey)).status, 200);
    assert.deepEqual(await providerNames(), ['todoist', 'linear']);

    const listed = await (await request('/api/v1/connections')).text();
    assert.doesNotMatch(listed, new RegExp(`${todoistKey}|${linearKey}`));
    const overview = await (await request('/api/v1/integrations')).text();
    assert.doesNotMatch(overview, new RegExp(`${todoistKey}|${linearKey}`));

    const reopened = store.apiKeys(null, {});
    assert.equal(reopened.token('todoist'), null, 'a saved key cannot be read without the encryption key');

    assert.equal((await request('/api/v1/connections/linear/disconnect', { method: 'POST' })).status, 200);
    assert.deepEqual(await providerNames(), ['todoist']);
  } finally { store.close(); }
});

test('Linear imports assigned issues across pages with read-only queries and keeps them when a refresh fails', async () => {
  const fake = providers({ linearPages: [
    [issue('1', { priority: 1, dueDate: '2026-12-11', project: { id: 'pr1', name: 'Fox Focus' }, labels: { nodes: [{ name: 'bug' }] } })],
    [issue('2', { state: { name: 'Todo', type: 'unstarted' }, cycle: { number: 4, name: null } })],
  ] });
  const { store, linear, request } = setup(fake.fetch);
  try {
    await request('/api/v1/connections/linear', {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: linearKey }),
    });
    assert.ok(fake.linearBodies.every(body => body.query.startsWith('query ') && !/mutation/i.test(body.query)));
    assert.equal(fake.linearBodies.at(-1)?.variables.after, 'c1');
    assert.deepEqual(linear.records().map(record => [record.title, record.containerName, record.sectionName, record.priority, record.dueOn, record.labels, record.sourceUrl]), [
      ['ENG-1 Issue 1', 'Fox Focus', 'In Progress', 4, '2026-12-11', ['bug'], 'https://linear.app/acme/issue/ENG-1'],
      ['ENG-2 Issue 2', 'Engineering', 'Todo', 3, null, ['Cycle 4'], 'https://linear.app/acme/issue/ENG-2'],
    ]);

    const failing = createLinearService(store.linear, { token: () => linearKey, fetch: providers({ linearStatus: 500 }).fetch });
    assert.equal((await failing.sync()).outcome, 'failed');
    assert.equal(failing.records().length, 2);
    assert.match(failing.providerStatus().sync.lastError ?? '', /previous issues were kept/);
  } finally { store.close(); }
});
