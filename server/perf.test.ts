import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { brotliDecompressSync, gunzipSync, zstdDecompressSync } from 'node:zlib';
import { Hono } from 'hono';
import { createApp } from './app.ts';
import { assetPathFromRequest, createStaticAssetCache, negotiateEncoding } from './http-perf.ts';
import { openStore } from './store.ts';

const password = 'test-workspace-password-123456';
const authHeader = `Basic ${Buffer.from(`fox:${password}`).toString('base64')}`;

test('GET /api/v1/rows returns ETag, honours If-None-Match 304, compresses, and invalidates on write', async () => {
  const store = openStore(':memory:');
  try {
    for (let i = 0; i < 4; i += 1) {
      store.createJob({ title: `Seed job ${i}`, instruction: `Work item ${i} with enough payload to exceed compression threshold`, taskId: null, inboxId: null, assistant: 'fox' }, '2026-12-11T03:00:00.000Z');
    }
    const app = createApp(store, password);
    const first = await app.request('/api/v1/rows', {
      headers: { Authorization: authHeader, 'Accept-Encoding': 'zstd, br, gzip' },
    });
    assert.equal(first.status, 200);
    const etag = first.headers.get('etag');
    assert.ok(etag, 'ETag must be set');
    assert.equal(first.headers.get('content-encoding'), 'zstd');
    const decoded = JSON.parse(zstdDecompressSync(Buffer.from(await first.arrayBuffer())).toString('utf8')) as { tasks: unknown[] };
    assert.ok(Array.isArray(decoded.tasks));

    const notModified = await app.request('/api/v1/rows', {
      headers: { Authorization: authHeader, 'If-None-Match': etag },
    });
    assert.equal(notModified.status, 304);
    assert.equal(await notModified.text(), '');

    const brotli = await app.request('/api/v1/rows', {
      headers: { Authorization: authHeader, 'Accept-Encoding': 'br, gzip' },
    });
    assert.equal(brotli.status, 200);
    assert.equal(brotli.headers.get('content-encoding'), 'br');
    const brBody = JSON.parse(brotliDecompressSync(Buffer.from(await brotli.arrayBuffer())).toString('utf8')) as { tasks: unknown[] };
    assert.equal(brBody.tasks.length, decoded.tasks.length);

    const gzip = await app.request('/api/v1/rows', {
      headers: { Authorization: authHeader, 'Accept-Encoding': 'gzip' },
    });
    assert.equal(gzip.status, 200);
    assert.equal(gzip.headers.get('content-encoding'), 'gzip');
    const gzBody = JSON.parse(gunzipSync(Buffer.from(await gzip.arrayBuffer())).toString('utf8')) as { tasks: unknown[] };
    assert.equal(gzBody.tasks.length, decoded.tasks.length);

    store.createJob({ title: 'Invalidate cache', instruction: 'Check', taskId: null, inboxId: null, assistant: 'fox' }, '2026-12-11T04:00:00.000Z');
    const afterWrite = await app.request('/api/v1/rows', {
      headers: { Authorization: authHeader, 'If-None-Match': etag },
    });
    assert.equal(afterWrite.status, 200);
    assert.notEqual(afterWrite.headers.get('etag'), etag);
  } finally {
    store.close();
  }
});

test('unchanged Google publishProviderScope does not bump task version or append duplicate changes', () => {
  const store = openStore(':memory:');
  try {
    const scope = {
      provider: 'google' as const,
      resourceKind: 'task-list' as const,
      accountId: 'acc-1',
      connectionGeneration: 'gen-1',
      containerId: 'list-1',
      containerName: 'My Tasks',
      records: [{
        provider: 'google' as const,
        kind: 'task' as const,
        containerId: 'list-1',
        containerName: 'My Tasks',
        externalId: 'gt-1',
        title: 'Keep DB small',
        status: 'needsAction',
        startsAt: null,
        endsAt: null,
        startsOn: null,
        endsOn: null,
        allDay: false,
        dueOn: '2026-12-20',
        completedAt: null,
        sourceUpdatedAt: '2026-12-11T01:00:00.000Z',
        sourceVersion: 'etag-1',
        completionWritable: true,
        sourceUrl: null,
        sourceTimeZone: null,
      }],
      coverageFrom: null,
      coverageTo: null,
    };
    store.publishProviderScope({ ...scope, fetchedAt: '2026-12-11T01:00:00.000Z' });
    const firstCursor = store.listChanges(0, 500).cursor;
    const firstTask = store.listTasks().find(task => task.binding.kind === 'google');
    assert.equal(firstTask?.version, 1);

    store.publishProviderScope({ ...scope, fetchedAt: '2026-12-11T02:00:00.000Z' });
    const secondCursor = store.listChanges(0, 500).cursor;
    const secondTask = store.listTasks().find(task => task.binding.kind === 'google');
    assert.equal(secondTask?.version, 1);
    assert.equal(secondCursor, firstCursor);
  } finally {
    store.close();
  }
});

test('static asset cache pre-compresses text assets and rejects path traversal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fox-focus-static-'));
  try {
    const payload = 'console.log("fox-focus-perf");\n'.repeat(100);
    writeFileSync(join(dir, 'app.js'), payload);
    const serveAsset = createStaticAssetCache(dir);
    const app = new Hono();
    app.get('/assets/*', (c) => {
      const rel = assetPathFromRequest(c.req.path);
      return rel ? serveAsset(c, rel.replace(/^assets\//, '')) : c.notFound();
    });
    const res = await app.request('/assets/app.js', { headers: { 'Accept-Encoding': 'br, gzip' } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-encoding'), 'br');
    assert.equal(brotliDecompressSync(Buffer.from(await res.arrayBuffer())).toString('utf8'), payload);
    assert.equal(assetPathFromRequest('/assets/../secret.txt'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('no-op Hermes mirror poll keeps dbStamp stable and preserves /api/v1/rows 304 hits', async () => {
  const store = openStore(':memory:');
  try {
    const snapshot = {
      state: 'connected' as const,
      checkedAt: '2026-12-11T10:00:00.000Z',
      complete: true,
      board: {
        slug: 'personal-tasks',
        name: 'Personal Tasks',
        total: 1,
        sources: ['Direct request'],
        tasks: [{
          id: 't_11111111',
          title: 'Stable task',
          status: 'todo' as const,
          priority: 2,
          createdAt: '2026-12-10T09:00:00.000Z',
          updatedAt: '2026-12-10T09:00:00.000Z',
          version: 1,
          owner: 'human' as const,
          source: 'Direct request',
          parentTitle: null,
          sourceProvider: null,
          sourceExternalId: null,
          sourceDueOn: null,
          sourceStatus: null,
          sourceContainerId: null,
          sourceContainerName: null,
          sourceMatchUnique: false,
        }],
      },
    };
    store.replaceHermesTasks(snapshot);
    const app = createApp(store, password);
    const first = await app.request('/api/v1/rows', { headers: { Authorization: authHeader } });
    assert.equal(first.status, 200);
    const etag = first.headers.get('etag');
    assert.ok(etag);

    const stampBefore = store.dbStamp();
    store.replaceHermesTasks({ ...snapshot, checkedAt: '2026-12-11T10:01:00.000Z' });
    assert.equal(store.dbStamp(), stampBefore);
    assert.equal(store.readHermesFeed().checkedAt, '2026-12-11T10:01:00.000Z');

    const second = await app.request('/api/v1/rows', { headers: { Authorization: authHeader, 'If-None-Match': etag } });
    assert.equal(second.status, 304);
  } finally {
    store.close();
  }
});

test('workspace and context routes honour ETag 304 and expire briefings on time', async () => {
  const store = openStore(':memory:');
  try {
    let clock = new Date('2026-12-11T10:00:00.000Z');
    store.upsertBriefing('2026-12-11', {
      expectedVersion: null,
      entries: [{ kind: 'news', title: 'Morning note', summary: 'Active', url: null, startsAt: null }],
      expiresAt: '2026-12-11T12:00:00.000Z',
    }, clock.toISOString());
    const app = createApp(store, password, undefined, undefined, { now: () => clock });

    const ws1 = await app.request('/api/v1/workspace', { headers: { Authorization: authHeader } });
    assert.equal(ws1.status, 200);
    const wsEtag = ws1.headers.get('etag');
    assert.ok(wsEtag);
    const ws2 = await app.request('/api/v1/workspace', { headers: { Authorization: authHeader, 'If-None-Match': wsEtag } });
    assert.equal(ws2.status, 304);

    const ctx1 = await app.request('/api/v1/context?from=2026-12-11&to=2026-12-11', { headers: { Authorization: authHeader } });
    assert.equal(ctx1.status, 200);
    const ctxEtag = ctx1.headers.get('etag');
    assert.ok(ctxEtag);
    const body1 = await ctx1.json() as { briefings: unknown[] };
    assert.equal(body1.briefings.length, 1);

    const ctx2 = await app.request('/api/v1/context?from=2026-12-11&to=2026-12-11', {
      headers: { Authorization: authHeader, 'If-None-Match': ctxEtag },
    });
    assert.equal(ctx2.status, 304);

    clock = new Date('2026-12-11T12:01:00.000Z');
    const ctx3 = await app.request('/api/v1/context?from=2026-12-11&to=2026-12-11', {
      headers: { Authorization: authHeader, 'If-None-Match': ctxEtag },
    });
    assert.equal(ctx3.status, 200);
    const body3 = await ctx3.json() as { briefings: unknown[] };
    assert.equal(body3.briefings.length, 0);
  } finally {
    store.close();
  }
});

test('negotiateEncoding skips q=0 codings and selects preferred supported encoding', () => {
  assert.equal(negotiateEncoding('zstd;q=0, br, gzip'), 'br');
  assert.equal(negotiateEncoding('zstd;q=0.0, br;q=0, gzip'), 'gzip');
  assert.equal(negotiateEncoding('zstd;q=0, br;q=0, gzip;q=0'), null);
  assert.equal(negotiateEncoding('gzip, br, zstd'), 'zstd');
});
