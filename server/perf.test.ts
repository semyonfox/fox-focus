import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { brotliDecompressSync, gunzipSync, zstdDecompressSync } from 'node:zlib';
import { Hono } from 'hono';
import { createApp } from './app.ts';
import { assetPathFromRequest, createStaticAssetCache } from './http-perf.ts';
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
