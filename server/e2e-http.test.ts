import assert from 'node:assert/strict';
import { test } from 'node:test';
import { brotliDecompressSync, gunzipSync, zstdDecompressSync } from 'node:zlib';
import { createApp } from './app.ts';
import { canonicalHash } from './row-store.ts';
import { createConnections } from './connections.ts';
import type { IntegrationService } from './integrations.ts';
import { createLinearService } from './linear-sync.ts';
import { openStore, type Store } from './store.ts';
import { createTodoistService } from './todoist-sync.ts';

const password = 'test-only-password-at-least-24-characters';
const basic = `Basic ${Buffer.from(`fox:${password}`).toString('base64')}`;
const todoistKey = 'fake-todoist-e2e-fixture';
const linearKey = 'fake-linear-e2e-fixture';
const mcpToken = 'mcp-e2e-token-at-least-24-characters';
const hermesToken = 'hermes-e2e-token-at-least-24-chars';
const at = '2026-12-11T09:00:00.000Z';

const methodOf: Record<string, string> = { G: 'GET', P: 'POST', U: 'PUT', D: 'DELETE' };
const protectedRoutes = `
G /
G /app
G /sw.js
G /manifest.webmanifest
G /api/v1/workspace
G /api/v1/rows
G /api/v1/context?from=2026-12-01&to=2026-12-07
G /api/v1/changes
U /api/v1/briefings/2026-12-11
U /api/v1/inbox/proposal-key
P /api/v1/requests/req-1/claim
P /api/v1/requests/req-1/result
G /api/v1/task-destinations
P /api/v1/tasks
G /api/v1/task-migrations
G /api/v1/task-migrations/preview
P /api/v1/task-migrations/approve
G /api/v1/task-migrations/migration-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
U /api/v1/tasks/task-1/plan
P /api/v1/tasks/task-1/status
P /api/v1/jobs
G /api/v1/jobs/job-1/thread
P /api/v1/jobs/job-1/answer
P /api/v1/jobs/job-1/send-back
P /api/v1/jobs/job-1/settle
P /api/v1/jobs/job-1/snooze
U /api/v1/inbox-items/inbox-1
P /api/v1/inbox-items/inbox-1/drafts
P /api/v1/inbox-items/inbox-1/send
G /api/v1/push/public-key
P /api/v1/push/subscriptions
D /api/v1/push/subscriptions
G /api/v1/hermes
P /api/v1/hermes/sync
U /api/v1/hermes/tasks/task-1/annotation
P /api/v1/hermes/tasks/task-1/complete
G /api/v1/task-status
P /api/v1/task-proposals
G /api/v1/integrations
G /api/v1/integrations/google/connect
G /api/v1/integrations/google/callback
P /api/v1/integrations/google/sync
P /api/v1/integrations/todoist/sync
P /api/v1/integrations/linear/sync
P /api/v1/task-adoptions/preview
P /api/v1/task-adoptions/adopt-1/approve
G /api/v1/task-actions
P /api/v1/task-actions/preview
P /api/v1/task-actions/action-1/approve
P /api/v1/task-actions/action-1/retry
U /api/v1/workspace
P /api/v1/session/logout
G /api/v1/connections
U /api/v1/connections/todoist
P /api/v1/connections/todoist/disconnect
G /mcp
P /mcp
`.trim().split('\n').map(line => `${methodOf[line[0] ?? ''] ?? 'GET'} ${line.slice(2)}`);

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

function todoistTask(content: string) {
  return {
    id: 'rent-task', project_id: 'p1', section_id: null, parent_id: null, content, description: '',
    priority: 1, labels: [], due: null, checked: false, is_deleted: false, child_order: 1,
    added_at: '2026-12-01T09:00:00Z', updated_at: '2026-12-01T09:00:00Z',
  };
}

function linearIssue(title: string) {
  return {
    id: 'issue-1', identifier: 'ENG-1', title, description: '', priority: 2, dueDate: '2026-12-20',
    url: 'https://linear.app/acme/issue/ENG-1', updatedAt: '2026-12-10T09:00:00.000Z',
    state: { name: 'Todo', type: 'unstarted' }, team: { id: 'team-1', name: 'Engineering' },
    project: null, cycle: null, labels: { nodes: [] },
  };
}

function providerFetch(titles: { todoist: string; linear: string }): typeof fetch {
  return async (input, init = {}) => {
    const url = new URL(String(input));
    const auth = new Headers(init.headers).get('authorization') ?? '';
    if (url.hostname === 'api.linear.app') {
      assert.equal(auth, linearKey);
      const nodes = [linearIssue(titles.linear)];
      return jsonResponse({
        data: { viewer: { id: 'viewer-1', assignedIssues: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } },
      });
    }
    assert.equal(auth, `Bearer ${todoistKey}`);
    const pages: Record<string, unknown> = {
      '/api/v1/user': { id: 'user-1' },
      '/api/v1/projects': { results: [{ id: 'p1', name: 'Personal', inbox_project: true }], next_cursor: null },
      '/api/v1/sections': { results: [], next_cursor: null },
      '/api/v1/tasks': { results: [todoistTask(titles.todoist)], next_cursor: null },
      '/api/v1/tasks/completed/by_completion_date': { items: [], next_cursor: null },
    };
    const body = pages[url.pathname];
    return jsonResponse(body ?? {}, body ? 200 : 404);
  };
}

function integrationsFor(store: Store): IntegrationService {
  return {
    overview: () => ({ providers: [], records: store.listProviderRecords(2_000) }),
    listGoogleTaskDestinations: () => ({
      accountId: 'acct-1', connectionGeneration: 'gen-1', fallbackListId: 'list-1',
      destinations: [{
        accountId: 'acct-1', listId: 'list-1', name: 'My Tasks', area: 'Personal',
        fallback: true, fresh: true, explicitMapping: false,
      }],
    }),
    startAuthorization: () => null,
    completeAuthorization: async () => ({ outcome: 'failed', notice: 'unused' }),
    sync: async () => ({ outcome: 'failed', notice: 'unused' }),
    syncConnected: async () => {},
    updateGoogleTaskCompletion: async () => ({ outcome: 'failed', notice: 'unused', retryable: false }),
    createGoogleTask: async () => ({ outcome: 'failed', notice: 'unused', retryable: false }),
    reconcileGoogleTaskCreate: async () => ({ outcome: 'unknown', notice: 'unused' }),
  };
}

function seedBulk(store: Store) {
  store.publishProviderScope({
    provider: 'google', resourceKind: 'task-list', accountId: 'acct-1', connectionGeneration: 'gen-1',
    containerId: 'list-1', containerName: 'My Tasks',
    records: [{
      provider: 'google', kind: 'task', containerId: 'list-1', containerName: 'My Tasks',
      externalId: 'dentist-1', title: 'Dentist appointment stays', status: 'needsAction',
      startsAt: null, endsAt: null, startsOn: null, endsOn: null, allDay: false, dueOn: '2026-12-20',
      completedAt: null, sourceUpdatedAt: at, sourceVersion: 'etag-dentist', completionWritable: true,
      sourceUrl: null, sourceTimeZone: null, notes: 'padding '.repeat(80),
    }],
    coverageFrom: null, coverageTo: null, fetchedAt: at,
  });
  for (let i = 0; i < 4; i += 1) {
    store.createJob({
      title: `Padding job ${i}`, instruction: `Bulk instruction ${i} ${'work '.repeat(40)}`,
      taskId: null, inboxId: null,
    }, at);
  }
}

function workspace(titles: { todoist: string; linear: string }) {
  const store = openStore(':memory:');
  seedBulk(store);
  const fetchImpl = providerFetch(titles);
  const keys = store.apiKeys(null, { TODOIST_API_TOKEN: todoistKey, LINEAR_API_KEY: linearKey });
  const todoist = createTodoistService(store.todoist, { token: () => keys.token('todoist'), fetch: fetchImpl, now: () => new Date(at) });
  const linear = createLinearService(store.linear, { token: () => keys.token('linear'), fetch: fetchImpl, now: () => new Date(at) });
  const connections = createConnections(keys, { todoist, linear }, { fetch: fetchImpl, now: () => new Date(at) });
  const app = createApp(store, password, undefined, integrationsFor(store), {
    connections, todoistInbox: () => ({ accountId: 'user-1', projectId: 'p1' }), now: () => new Date(at), mcpToken, taskStatusToken: hermesToken,
  });
  return { store, app, titles };
}

async function textOf(response: Response): Promise<string> {
  const raw = Buffer.from(await response.arrayBuffer());
  const encoding = response.headers.get('content-encoding');
  if (encoding === 'zstd') return zstdDecompressSync(raw).toString('utf8');
  if (encoding === 'br') return brotliDecompressSync(raw).toString('utf8');
  if (encoding === 'gzip') return gunzipSync(raw).toString('utf8');
  return raw.toString('utf8');
}

function request(app: ReturnType<typeof createApp>, path: string, headers: Record<string, string> = {}) {
  return app.request(path, { headers: { authorization: basic, ...headers } });
}

function own(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || !Object.hasOwn(value, key)) return undefined;
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

test('a remembered cookie signs in, rejects cross-origin writes, and dies on logout', async () => {
  const { store, app } = workspace({ todoist: 'Keep the rent payment', linear: 'Ship the cache test' });
  try {
    assert.equal((await app.request('/api/v1/rows')).status, 401);
    const scripted = await request(app, '/api/v1/rows');
    assert.equal(scripted.status, 200);
    assert.equal(scripted.headers.get('set-cookie'), null);

    const signIn = await app.request('/', { headers: { authorization: basic, 'sec-fetch-dest': 'document' } });
    const setCookie = signIn.headers.get('set-cookie') ?? '';
    assert.match(setCookie, /^__Host-fox_session=[\w-]{43};/);
    for (const flag of [/HttpOnly/, /Secure/, /SameSite=Strict/, /Path=\//, /Max-Age=15552000/]) assert.match(setCookie, flag);
    const cookie = setCookie.split(';')[0] ?? '';
    assert.equal((await app.request('/api/v1/rows', { headers: { cookie } })).status, 200);
    assert.equal((await app.request('/api/v1/workspace', { headers: { cookie } })).status, 200);

    const jobBody = JSON.stringify({ idempotencyKey: 'cookie-job-1', title: 'Cookie write', instruction: 'Only same-origin.' });
    const write = (headers: Record<string, string>) => app.request('/api/v1/jobs', {
      method: 'POST', headers: { cookie, host: 'focus.example', 'content-type': 'application/json', ...headers }, body: jobBody,
    });
    assert.equal((await write({})).status, 403);
    assert.equal((await write({ origin: 'https://evil.example' })).status, 403);
    assert.equal(store.listJobs().filter(job => job.title === 'Cookie write').length, 0);
    assert.equal((await write({ origin: 'https://focus.example' })).status, 201);
    assert.equal(store.listJobs().filter(job => job.title === 'Cookie write').length, 1);

    const basicWrite = await app.request('/api/v1/jobs', {
      method: 'POST',
      headers: { authorization: basic, 'content-type': 'application/json' },
      body: JSON.stringify({ idempotencyKey: 'basic-job-1', title: 'Basic write', instruction: 'No cookie required.' }),
    });
    assert.equal(basicWrite.status, 201);
    const logout = await app.request('/api/v1/session/logout', {
      method: 'POST', headers: { cookie, host: 'focus.example', origin: 'https://focus.example' },
    });
    assert.equal(logout.status, 204);
    assert.match(logout.headers.get('set-cookie') ?? '', /__Host-fox_session=/);
    assert.equal((await app.request('/api/v1/rows', { headers: { cookie } })).status, 401);
    assert.equal((await request(app, '/api/v1/rows')).status, 200);
  } finally { store.close(); }
});

test('rows and integrations negotiate zstd, brotli and gzip, and 304 on If-None-Match', async () => {
  const { store, app } = workspace({ todoist: 'Keep the rent payment', linear: 'Ship the cache test' });
  try {
    for (const path of ['/api/v1/rows', '/api/v1/integrations']) {
      const zstd = await request(app, path, { 'accept-encoding': 'gzip, deflate, br, zstd' });
      assert.equal(zstd.status, 200);
      assert.equal(zstd.headers.get('content-encoding'), 'zstd');
      assert.match(zstd.headers.get('vary') ?? '', /Accept-Encoding/);
      const etag = zstd.headers.get('etag');
      assert.ok(etag);
      assert.ok((await textOf(zstd)).length >= 512);
      for (const validator of [etag, `W/${etag}`, '*', `"other", ${etag}`]) {
        const cached = await request(app, path, { 'if-none-match': validator });
        assert.equal(cached.status, 304, `${path} ${validator}`);
        assert.equal(cached.headers.get('etag'), etag);
      }
      const miss = await request(app, path, { 'if-none-match': '"missing"' });
      assert.equal(miss.status, 200);

      assert.equal((await request(app, path, { 'accept-encoding': 'br, gzip' })).headers.get('content-encoding'), 'br');
      assert.equal((await request(app, path, { 'accept-encoding': 'gzip' })).headers.get('content-encoding'), 'gzip');
      const refused = await request(app, path, { 'accept-encoding': 'zstd;q=0, br;q=0, gzip' });
      assert.equal(refused.headers.get('content-encoding'), 'gzip');
      const identity = await request(app, path, { 'accept-encoding': 'gzip;q=0, identity' });
      assert.equal(identity.headers.get('content-encoding'), null);
      JSON.parse(await textOf(identity));
    }
  } finally { store.close(); }
});

test('each write drops only the ETags whose payload it changes', async () => {
  const titles = { todoist: 'Keep the rent payment', linear: 'Ship the cache test' };
  const { store, app } = workspace(titles);
  try {
    const rows = await request(app, '/api/v1/rows');
    const integrations = await request(app, '/api/v1/integrations');
    const rowsEtag = rows.headers.get('etag');
    const integrationsEtag = integrations.headers.get('etag');
    assert.ok(rowsEtag && integrationsEtag);

    async function fresh(path: string, previous: string, needle: string) {
      const response = await request(app, path, { 'if-none-match': previous });
      assert.equal(response.status, 200, path);
      const etag = response.headers.get('etag');
      assert.ok(etag && etag !== previous);
      assert.match(await textOf(response), new RegExp(needle));
      const cached = await request(app, path, { 'if-none-match': etag });
      assert.equal(cached.status, 304);
      return etag;
    }

    const task = await app.request('/api/v1/tasks', {
      method: 'POST',
      headers: { authorization: basic, 'content-type': 'application/json' },
      body: JSON.stringify({
        destination: { accountId: 'user-1', listId: 'p1' },
        nonce: 'nonce-e2e-1', title: 'Buy oat milk', notes: 'Two litres', doOn: '2026-12-20',
        plan: { priority: 'medium', waiting: false, deadlineOn: null, plannedOn: '2026-12-20', plannedAt: null, estimateMinutes: 30 },
      }),
    });
    assert.equal(task.status, 202);
    const taskBody: unknown = await task.json();
    const taskId = own(own(taskBody, 'task'), 'id');
    const planVersion = own(own(taskBody, 'plan'), 'version');
    assert.equal(typeof taskId, 'string');
    assert.equal(planVersion, 1);
    if (typeof taskId !== 'string') return;
    let rowsToken = await fresh('/api/v1/rows', rowsEtag, 'Buy oat milk');
    assert.equal((await request(app, '/api/v1/integrations', { 'if-none-match': integrationsEtag })).status, 304);
    let integrationsToken = integrationsEtag;

    const plan = await app.request(`/api/v1/tasks/${taskId}/plan`, {
      method: 'PUT',
      headers: { authorization: basic, 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 1, priority: 'high', waiting: false, deadlineOn: null, plannedOn: null, plannedAt: null, estimateMinutes: 47,
      }),
    });
    assert.equal(plan.status, 200);
    rowsToken = await fresh('/api/v1/rows', rowsToken, '"estimateMinutes":47');

    const email = {
      expectedVersion: null,
      source: { kind: 'email' as const, accountId: 'personal', messageId: 'msg-e2e', threadId: 'thread-e2e' },
      title: 'Review the lease renewal', summary: 'The landlord wrote about next year.', likelyNoise: false,
    };
    const upsert = store.upsertHermesInbox('email:personal:msg-e2e', canonicalHash(email), email, at);
    assert.equal(upsert.outcome, 'created');
    const decision = await app.request(`/api/v1/inbox-items/${upsert.item.id}`, {
      method: 'PUT',
      headers: { authorization: basic, 'content-type': 'application/json' },
      body: JSON.stringify({ version: upsert.item.version, state: 'resolved', outcome: 'dismissed', snoozedUntil: null }),
    });
    assert.equal(decision.status, 200);
    rowsToken = await fresh('/api/v1/rows', rowsToken, 'Review the lease renewal');
    assert.match(await textOf(await request(app, '/api/v1/rows', { 'if-none-match': '"stale"' })), /"outcome":"dismissed"/);

    const job = await app.request('/api/v1/jobs', {
      method: 'POST',
      headers: { authorization: basic, 'content-type': 'application/json' },
      body: JSON.stringify({ idempotencyKey: 'agenda-job-1', title: 'Draft the Monday agenda', instruction: 'Three bullets.' }),
    });
    assert.equal(job.status, 201);
    rowsToken = await fresh('/api/v1/rows', rowsToken, 'Draft the Monday agenda');

    const todoistSync = await app.request('/api/v1/integrations/todoist/sync', { method: 'POST', headers: { authorization: basic } });
    assert.equal(todoistSync.status, 200);
    rowsToken = await fresh('/api/v1/rows', rowsToken, 'Keep the rent payment');
    integrationsToken = await fresh('/api/v1/integrations', integrationsToken, 'Keep the rent payment');
    titles.todoist = 'Keep the rent payment updated';
    assert.equal((await app.request('/api/v1/integrations/todoist/sync', { method: 'POST', headers: { authorization: basic } })).status, 200);
    rowsToken = await fresh('/api/v1/rows', rowsToken, 'Keep the rent payment updated');
    integrationsToken = await fresh('/api/v1/integrations', integrationsToken, 'Keep the rent payment updated');
    const afterTodoist = await textOf(await request(app, '/api/v1/integrations'));
    assert.equal(afterTodoist.includes('Keep the rent payment"'), false);
    assert.match(afterTodoist, /Dentist appointment stays/);

    assert.equal((await app.request('/api/v1/integrations/linear/sync', { method: 'POST', headers: { authorization: basic } })).status, 200);
    integrationsToken = await fresh('/api/v1/integrations', integrationsToken, 'Ship the cache test');
    titles.linear = 'Ship the cache test again';
    assert.equal((await app.request('/api/v1/integrations/linear/sync', { method: 'POST', headers: { authorization: basic } })).status, 200);
    await fresh('/api/v1/integrations', integrationsToken, 'Ship the cache test again');
    assert.equal((await request(app, '/api/v1/rows', { 'if-none-match': rowsToken })).status, 304);
  } finally { store.close(); }
});

test('anonymous callers get 401 on every protected route and Basic auth is the fallback', async () => {
  const { store, app } = workspace({ todoist: 'Keep the rent payment', linear: 'Ship the cache test' });
  try {
    assert.equal((await app.request('/healthz')).status, 200);
    for (const route of protectedRoutes) {
      const space = route.indexOf(' ');
      const method = route.slice(0, space);
      const path = route.slice(space + 1);
      const anonymous = await app.request(path, { method });
      assert.equal(anonymous.status, 401, route);
      if (path === '/mcp') {
        assert.equal((await app.request(path, { method, headers: { authorization: basic } })).status, 401, route);
        continue;
      }
      const signed = await app.request(path, { method, headers: { authorization: basic } });
      assert.notEqual(signed.status, 401, route);
    }
    const context = await app.request('/api/v1/context?from=2026-12-01&to=2026-12-07', {
      headers: { authorization: `Bearer ${hermesToken}` },
    });
    assert.equal(context.status, 200);
    assert.equal((await app.request('/api/v1/rows', { headers: { authorization: `Bearer ${hermesToken}` } })).status, 401);
    assert.equal((await app.request('/api/v1/rows', { headers: { authorization: `Bearer ${mcpToken}` } })).status, 401);
    const mcp = await app.request('/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${mcpToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(mcp.status, 200);
  } finally { store.close(); }
});
