import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lstatSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from './app.ts';
import { openStore } from './store.ts';
import {
  backgroundProviders,
  checkpointDatabase,
  createBackupManager,
  createProviderGuard,
  createShutdownCoordinator,
  databaseReadable,
  healthPayload,
  type BackgroundProvider,
  type ProviderGuardHealth,
} from './resilience.ts';

const password = 'test-only-password-at-least-24-characters';

function temporaryDirectory(): string {
  return mkdtempSync(join(tmpdir(), 'fox-resilience-'));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function healthFor(items: readonly ProviderGuardHealth[], provider: BackgroundProvider): ProviderGuardHealth {
  const item = items.find(entry => entry.provider === provider);
  if (!item) throw new Error(`missing ${provider}`);
  return item;
}

function sqliteFile(path: string): void {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes(body) VALUES (\'kept\');');
  db.close();
}

test('a provider outage backs off, probes once, and a manual sync runs immediately', async () => {
  let clock = 1_700_000_000_000;
  const guard = createProviderGuard({ baseDelayMs: 1_000, maxDelayMs: 8_000, now: () => clock, random: () => 0 });
  const failed = await guard.run({
    provider: 'todoist',
    task: async () => { throw new Error('token super-secret'); },
  });
  assert.equal(failed.status, 'threw');
  const open = healthFor(guard.health(), 'todoist');
  assert.equal(open.phase, 'open');
  assert.equal(open.consecutiveFailures, 1);
  assert.equal(open.nextProbeAt, new Date(clock + 500).toISOString());
  assert.equal(JSON.stringify(guard.health()).includes('super-secret'), false);
  clock += 499;
  assert.deepEqual(
    await guard.run({ provider: 'todoist', task: async () => 'early' }),
    { status: 'skipped', reason: 'cooling-down' },
  );
  clock += 1;
  let release: (value: string) => void = () => {};
  const probe = guard.run({
    provider: 'todoist',
    task: () => new Promise(resolve => { release = resolve; }),
  });
  assert.equal(healthFor(guard.health(), 'todoist').phase, 'half-open');
  assert.deepEqual(
    await guard.run({ provider: 'todoist', task: async () => 'overlap' }),
    { status: 'skipped', reason: 'in-flight' },
  );
  release('up');
  assert.deepEqual(await probe, { status: 'completed', value: 'up' });
  assert.equal(healthFor(guard.health(), 'todoist').phase, 'closed');
  await guard.run({ provider: 'linear', task: async () => { throw new Error('down'); } });
  clock += 10;
  assert.deepEqual(
    await guard.run({ provider: 'linear', trigger: 'manual', task: async () => 'now' }),
    { status: 'completed', value: 'now' },
  );
  assert.equal(healthFor(guard.health(), 'linear').phase, 'closed');
});

test('an in-flight failure does not reopen a circuit the owner just reset', async () => {
  let rejectRun: (error: Error) => void = () => {};
  const guard = createProviderGuard({ now: () => 50, random: () => 0, baseDelayMs: 100, maxDelayMs: 100 });
  const background = guard.run({
    provider: 'hermes',
    task: () => new Promise((_, reject) => { rejectRun = reject; }),
  });
  assert.equal(healthFor(guard.health(), 'hermes').inFlight, true);
  guard.reset('hermes');
  assert.deepEqual(
    await guard.run({ provider: 'hermes', trigger: 'manual', task: async () => 'user' }),
    { status: 'skipped', reason: 'in-flight' },
  );
  rejectRun(new Error('late'));
  assert.equal((await background).status, 'threw');
  assert.equal(healthFor(guard.health(), 'hermes').phase, 'closed');
  assert.equal(healthFor(guard.health(), 'hermes').consecutiveFailures, 0);
  guard.reset('not-a-provider');
  assert.deepEqual(guard.health().map(item => item.provider), [...backgroundProviders]);
  assert.deepEqual(
    Object.keys(healthFor(guard.health(), 'google')).sort(),
    ['consecutiveFailures', 'inFlight', 'nextProbeAt', 'phase', 'provider'],
  );
});

test('a failed sync result opens the circuit and backoff stays inside the cap', async () => {
  let clock = 0;
  const guard = createProviderGuard({ baseDelayMs: 1_000, maxDelayMs: 1_500, now: () => clock, random: () => 1 });
  const failed = await guard.run({
    provider: 'google',
    task: async () => ({ outcome: 'failed' as const }),
    failed: (value) => value.outcome === 'failed',
  });
  assert.equal(failed.status, 'failed');
  assert.equal(healthFor(guard.health(), 'google').nextProbeAt, new Date(1_000).toISOString());
  clock = 1_000;
  await guard.run({
    provider: 'google',
    task: async () => { throw new Error('still down'); },
  });
  assert.equal(healthFor(guard.health(), 'google').nextProbeAt, new Date(2_500).toISOString());
  assert.equal(healthFor(guard.health(), 'google').consecutiveFailures, 2);
  const synced = await guard.run({
    provider: 'microsoft',
    task: async (): Promise<{ outcome: 'synced' | 'failed' }> => ({ outcome: 'synced' }),
    failed: (value) => value.outcome === 'failed',
  });
  assert.equal(synced.status, 'completed');
  assert.equal(healthFor(guard.health(), 'microsoft').phase, 'closed');
});

test('healthz is public and only reports ok, mode, dbOk, and uptime', async () => {
  const store = openStore(':memory:');
  try {
    const startedAt = Date.now() - 120_000;
    const app = createApp(store, password, undefined, undefined, {
      health: { startedAt, dbOk: () => true },
    });
    const response = await app.request('/healthz');
    assert.equal(response.status, 200);
    const body: unknown = await response.json();
    assert.equal(isRecord(body), true);
    if (!isRecord(body)) return;
    assert.deepEqual(Object.keys(body).sort(), ['dbOk', 'mode', 'ok', 'uptimeSeconds']);
    assert.equal(body.ok, true);
    assert.equal(body.dbOk, true);
    assert.equal(body.mode, 'workspace');
    assert.equal(body.uptimeSeconds === 120 || body.uptimeSeconds === 121, true);
    const secret = 'super-secret-token-value';
    const down = createApp(store, password, undefined, undefined, {
      health: { startedAt, dbOk: () => { throw new Error(`leaked ${secret} /tmp/focus.sqlite`); } },
    });
    const failed = await down.request('/healthz');
    assert.equal(failed.status, 503);
    const text = await failed.text();
    assert.equal(text.includes(secret), false);
    assert.equal(text.includes('/tmp'), false);
    const failedBody: unknown = JSON.parse(text);
    assert.equal(isRecord(failedBody), true);
    if (!isRecord(failedBody)) return;
    assert.deepEqual(Object.keys(failedBody).sort(), ['dbOk', 'mode', 'ok', 'uptimeSeconds']);
    assert.equal(failedBody.ok, false);
    assert.equal(failedBody.dbOk, false);
    assert.equal(failedBody.uptimeSeconds === 120 || failedBody.uptimeSeconds === 121, true);
  } finally {
    store.close();
  }
});

test('health payload coerces a database failure and never goes negative', () => {
  assert.deepEqual(healthPayload(undefined, 5_000), { ok: true, mode: 'workspace', dbOk: true, uptimeSeconds: 0 });
  assert.equal(healthPayload({ startedAt: 9_000, dbOk: () => true }, 5_000).uptimeSeconds, 0);
  assert.equal(healthPayload({ startedAt: 0, dbOk: () => false }, 4_000).ok, false);
});

test('daily backups keep the verified copy, prune older days, and survive a bad check', async () => {
  const dir = temporaryDirectory();
  try {
    const source = join(dir, 'focus.sqlite');
    const backups = join(dir, 'backups');
    sqliteFile(source);
    mkdirSync(backups);
    writeFileSync(join(backups, 'notes.txt'), 'leave me');
    writeFileSync(join(backups, '.partial-abcdef0123456789.sqlite'), 'stale');
    writeFileSync(join(backups, 'focus-2026-12-01.sqlite'), 'old');
    writeFileSync(join(backups, 'focus-2026-12-02.sqlite'), 'older');
    const hermes = join(dir, 'hermes.sqlite');
    writeFileSync(hermes, 'hermes-bytes');
    symlinkSync(hermes, join(backups, 'focus-2020-01-01.sqlite'));
    const manager = createBackupManager({
      sourcePath: source,
      directory: backups,
      keep: 2,
      now: () => new Date('2026-12-11T23:30:00.000Z'),
      denyPaths: [hermes],
    });
    const result = await manager.run();
    assert.deepEqual(result, { ok: true, day: '2026-12-11', retained: 2 });
    const copy = new DatabaseSync(join(backups, 'focus-2026-12-11.sqlite'), { readOnly: true });
    const row = copy.prepare('SELECT body FROM notes').get();
    copy.close();
    assert.equal(row?.body, 'kept');
    assert.equal(statSync(join(backups, 'focus-2026-12-11.sqlite')).mode & 0o777, 0o600);
    assert.equal(statSync(backups).mode & 0o777, 0o700);
    assert.equal(readFileSync(join(backups, 'notes.txt'), 'utf8'), 'leave me');
    assert.equal(readFileSync(hermes, 'utf8'), 'hermes-bytes');
    assert.equal(lstatSync(join(backups, 'focus-2020-01-01.sqlite')).isSymbolicLink(), true);
    assert.equal(existsBackup(backups, 'focus-2026-12-01.sqlite'), false);
    assert.equal(existsBackup(backups, '.partial-abcdef0123456789.sqlite'), false);
    const weirdDir = join(dir, "o'clock");
    mkdirSync(weirdDir);
    const weirdSource = join(weirdDir, 'focus.sqlite');
    sqliteFile(weirdSource);
    const weirdBackups = join(weirdDir, 'backups');
    const quoted = await createBackupManager({
      sourcePath: weirdSource,
      directory: weirdBackups,
      keep: 1,
      now: () => new Date('2026-12-11T00:00:00.000Z'),
    }).run();
    assert.equal(quoted.ok, true);
    const opened = { count: 0 };
    const refused = await createBackupManager({
      sourcePath: hermes,
      directory: join(dir, 'nope'),
      keep: 3,
      denyPaths: [hermes],
      open: () => { opened.count += 1; throw new Error('opened hermes'); },
    }).run();
    assert.deepEqual(refused, { ok: false, reason: 'refused' });
    assert.equal(opened.count, 0);
    const missing = await createBackupManager({
      sourcePath: join(dir, 'missing.sqlite'),
      directory: join(dir, 'missing-backups'),
      keep: 1,
    }).run();
    assert.deepEqual(missing, { ok: false, reason: 'missing' });
    const tooLarge = await createBackupManager({
      sourcePath: source,
      directory: join(dir, 'too-large-backups'),
      keep: 1,
      maxSourceBytes: 1,
    }).run();
    assert.deepEqual(tooLarge, { ok: false, reason: 'too-large' });
    writeFileSync(join(dir, 'not-a-directory'), 'file');
    assert.deepEqual(await createBackupManager({
      sourcePath: source,
      directory: join(dir, 'not-a-directory'),
      keep: 1,
    }).run(), { ok: false, reason: 'io' });
    const checked = await createBackupManager({
      sourcePath: source,
      directory: join(dir, 'bad-check'),
      keep: 2,
      now: () => new Date('2026-12-11T00:00:00.000Z'),
      open: (path, purpose) => {
        if (purpose === 'check') {
          return { exec: () => {}, prepare: () => ({ all: () => [{ quick_check: 'row missing' }] }), close: () => {} };
        }
        const db = new DatabaseSync(path, { readOnly: true });
        return {
          exec: (sql: string) => { db.exec(sql); },
          prepare: (sql: string) => ({ all: () => db.prepare(sql).all() }),
          close: () => { db.close(); },
        };
      },
    }).run();
    assert.deepEqual(checked, { ok: false, reason: 'check-failed' });
    assert.equal(existsBackup(join(dir, 'bad-check'), 'focus-2026-12-11.sqlite'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function existsBackup(directory: string, name: string): boolean {
  try {
    statSync(join(directory, name));
    return true;
  } catch {
    return false;
  }
}

test('a second backup waits until the first finishes', async () => {
  const dir = temporaryDirectory();
  try {
    const source = join(dir, 'focus.sqlite');
    sqliteFile(source);
    const manager = createBackupManager({ sourcePath: source, directory: join(dir, 'backups'), keep: 1 });
    const first = manager.run();
    const second = await manager.run();
    assert.deepEqual(second, { ok: false, reason: 'busy' });
    assert.equal((await first).ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a live workspace can be copied and its wal can be checkpointed without touching a denied database', async () => {
  const dir = temporaryDirectory();
  try {
    const source = join(dir, 'focus.sqlite');
    const store = openStore(source);
    try {
      assert.equal(databaseReadable(source), true);
      assert.equal(databaseReadable(join(dir, 'absent.sqlite')), false);
      const copied = await createBackupManager({
        sourcePath: source,
        directory: join(dir, 'live-backups'),
        keep: 1,
      }).run();
      assert.equal(copied.ok, true);
      if (!copied.ok) return;
      const copy = new DatabaseSync(join(dir, 'live-backups', `focus-${copied.day}.sqlite`), { readOnly: true });
      const copiedRow = copy.prepare('SELECT revision FROM workspace').get();
      copy.close();
      assert.equal(copiedRow?.revision, 0);
      const wal = `${source}-wal`;
      assert.equal(statSync(wal).size > 0, true);
      const denied = join(dir, 'hermes.sqlite');
      const deniedDb = new DatabaseSync(denied);
      deniedDb.exec('PRAGMA journal_mode=WAL; CREATE TABLE t(id INTEGER); INSERT INTO t VALUES (1);');
      const deniedWalSize = statSync(`${denied}-wal`).size;
      assert.equal(deniedWalSize > 0, true);
      checkpointDatabase(denied, [denied]);
      assert.equal(statSync(`${denied}-wal`).size, deniedWalSize);
      deniedDb.close();
      checkpointDatabase(source, [denied]);
      assert.equal(statSync(wal).size, 0);
      const reader = new DatabaseSync(source, { readOnly: true });
      const row = reader.prepare('SELECT revision FROM workspace').get();
      reader.close();
      assert.equal(row?.revision, 0);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('shutdown stops work, waits for in-flight operations, then checkpoints and closes', async () => {
  const calls: string[] = [];
  let release: () => void = () => {};
  const coordinator = createShutdownCoordinator({
    timeoutMs: 200,
    stopTimers: () => { calls.push('timers'); },
    stopWorkers: () => { calls.push('workers'); },
    inflight: () => [Promise.resolve().then(() => { calls.push('worker-idle'); })],
    closeServer: async () => { calls.push('server'); },
    checkpoint: () => { calls.push('checkpoint'); },
    closeDatabase: () => { calls.push('close'); },
    exit: () => { calls.push('exit'); },
  });
  coordinator.track(new Promise<void>(resolve => { release = resolve; }));
  const pending = coordinator.shutdown();
  await Promise.resolve();
  assert.equal(calls.includes('checkpoint'), false);
  release();
  await pending;
  assert.deepEqual(calls, ['timers', 'workers', 'server', 'worker-idle', 'checkpoint', 'close', 'exit']);
  await coordinator.shutdown();
  assert.equal(calls.filter(call => call === 'close').length, 1);
});

test('shutdown still closes the database when work or the checkpoint overruns', async () => {
  const calls: string[] = [];
  const slow = createShutdownCoordinator({
    timeoutMs: 30,
    stopTimers: () => {},
    stopWorkers: () => {},
    inflight: () => [],
    closeServer: () => new Promise(() => {}),
    checkpoint: () => { throw new Error('checkpoint failed'); },
    closeDatabase: () => { calls.push('close'); },
    onError: () => { calls.push('error'); },
    exit: () => { calls.push('exit'); },
  });
  const started = Date.now();
  slow.track(new Promise(() => {}));
  await slow.shutdown();
  assert.ok(Date.now() - started >= 25);
  assert.deepEqual(calls, ['error', 'close', 'exit']);
  const handlers = new Map<string, () => void>();
  let exited = false;
  const installed = createShutdownCoordinator({
    timeoutMs: 10,
    stopTimers: () => {},
    stopWorkers: () => {},
    inflight: () => [],
    closeServer: async () => {},
    checkpoint: () => {},
    closeDatabase: () => {},
    exit: () => { exited = true; },
    listen: (signal, handler) => { handlers.set(signal, handler); },
  });
  installed.install();
  assert.deepEqual([...handlers.keys()].sort(), ['SIGINT', 'SIGTERM']);
  handlers.get('SIGTERM')?.();
  await new Promise(resolve => { setImmediate(resolve); });
  assert.equal(installed.started(), true);
  assert.equal(exited, true);
});
