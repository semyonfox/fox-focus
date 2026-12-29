import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { isRecord } from '../src/model.ts';
import { inspectDatabase, normalizeCutoff, runOnlineMaintenance } from './db-maintenance.ts';
import { ensureSchema } from './row-schema.ts';

const cli = fileURLToPath(new URL('../scripts/db-maintenance.mjs', import.meta.url));
const old = '2024-01-01T00:00:00.000Z';
const recent = '2026-06-01T00:00:00.000Z';
const cutoff = '2026-01-01T00:00:00.000Z';
const inspectedAt = new Date('2026-06-02T00:00:00.000Z');

function triggerSql(db: DatabaseSync, name: string): string {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?").get(name);
  if (!isRecord(row) || typeof row.sql !== 'string') throw new Error(`missing trigger ${name}`);
  return row.sql;
}

function cursorOf(db: DatabaseSync): number {
  const row = db.prepare('SELECT COALESCE(MAX(seq), 0) AS cursor FROM changes').get();
  if (!isRecord(row) || typeof row.cursor !== 'number') throw new Error('missing cursor');
  return row.cursor;
}

function changeCount(db: DatabaseSync): number {
  const row = db.prepare('SELECT COUNT(*) AS rows FROM changes').get();
  if (!isRecord(row) || typeof row.rows !== 'number') throw new Error('missing count');
  return row.rows;
}

function versions(db: DatabaseSync): string[] {
  const lines: string[] = [];
  for (const row of db.prepare('SELECT entity_id, entity_version FROM changes ORDER BY entity_id, entity_version').all()) {
    if (!isRecord(row) || typeof row.entity_id !== 'string' || typeof row.entity_version !== 'number') continue;
    lines.push(`${row.entity_id}:${row.entity_version}`);
  }
  return lines;
}

function runCli(args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
}

type ArchiveSummary = {
  pruned: number;
  sha256: string;
  cursor: number;
  applied: boolean;
  bytesBefore: number;
  bytesAfter: number;
  integrity: string;
};

function isSummary(value: unknown): value is ArchiveSummary {
  return isRecord(value) && typeof value.pruned === 'number' && typeof value.sha256 === 'string' &&
    typeof value.cursor === 'number' && typeof value.applied === 'boolean' && typeof value.bytesBefore === 'number' &&
    typeof value.bytesAfter === 'number' && typeof value.integrity === 'string';
}

function summaryFrom(result: ReturnType<typeof runCli>): ArchiveSummary {
  assert.equal(result.status, 0, result.stderr);
  const parsed: unknown = JSON.parse(result.stdout);
  if (!isSummary(parsed)) throw new Error(`Unexpected summary ${result.stdout}`);
  return parsed;
}

test('cutoff must be a UTC instant and online maintenance does not delete history', () => {
  assert.equal(normalizeCutoff('2026-01-01T00:00:00Z'), '2026-01-01T00:00:00.000Z');
  assert.throws(() => normalizeCutoff('yesterday'), /UTC instant/);
  const dir = mkdtempSync(join(tmpdir(), 'fox-db-maint-'));
  const path = join(dir, 'focus.db');
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA journal_mode=WAL');
    ensureSchema(db);
    db.prepare(`INSERT INTO changes (
      actor, mutation_key, mutation_hash, entity_kind, entity_id, entity_version, operation, snapshot_json, details_json, at
    ) VALUES ('owner', 'only', 'hash', 'task', 'task-1', 1, 'upsert', '{"title":"keep"}', NULL, ?)`).run(recent);
    const before = changeCount(db);
    const deleteTrigger = triggerSql(db, 'changes_immutable_delete');
    const maintained = runOnlineMaintenance(db);
    assert.equal(typeof maintained.checkpoint.busy, 'number');
    assert.equal(changeCount(db), before);
    assert.equal(triggerSql(db, 'changes_immutable_delete'), deleteTrigger);
    assert.throws(() => db.prepare('DELETE FROM changes').run(), /immutable/);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('inspect reports pages, wal size, quick_check and change breakdown', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fox-db-inspect-'));
  const path = join(dir, 'focus.db');
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA journal_mode=WAL');
    ensureSchema(db);
    db.prepare(`INSERT INTO changes (
      actor, mutation_key, mutation_hash, entity_kind, entity_id, entity_version, operation, snapshot_json, details_json, at
    ) VALUES ('provider', 'row-1', 'hash', 'task', 'task-1', 1, 'upsert', '{"title":"one"}', NULL, ?)`).run(old);
    const report = inspectDatabase(db, inspectedAt);
    assert.equal(report.quickCheck, 'ok');
    assert.equal(report.pageSize, 4096);
    assert.ok(report.pageCount > 0);
    assert.ok(report.freelistCount >= 0);
    assert.ok(report.walBytes > 0);
    assert.equal(report.changes.rows, 1);
    assert.equal(report.changes.oldestAt, old);
    assert.deepEqual(report.changes.byActor, [{ label: 'provider', rows: 1 }]);
    assert.deepEqual(report.changes.byEntity, [{ label: 'task', rows: 1 }]);
    assert.equal(report.changes.byAge.reduce((sum, bucket) => sum + bucket.rows, 0), 1);
    assert.ok(report.tables.some(table => table.name === 'changes' && table.rows === 1));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('offline archive removes only old provider task copies, then shrinks the file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fox-db-archive-'));
  const path = join(dir, 'focus.db');
  const archive = join(dir, 'changes.jsonl.gz');
  const db = new DatabaseSync(path);
  let open = true;
  try {
    db.exec('PRAGMA journal_mode=WAL');
    ensureSchema(db);
    const insert = db.prepare(`INSERT INTO changes (
      actor, mutation_key, mutation_hash, entity_kind, entity_id, entity_version, operation, snapshot_json, details_json, at
    ) VALUES ('provider', ?, 'hash', 'task', ?, ?, 'upsert', ?, NULL, ?)`);
    const small = (title: string) => JSON.stringify({ title });
    const fat = JSON.stringify({ title: 'x'.repeat(8_000) });
    insert.run('a-1', 'a', 1, small('a1'), old);
    insert.run('a-2', 'a', 2, small('a2'), old);
    insert.run('a-3', 'a', 3, small('a3'), recent);
    insert.run('b-1', 'b', 1, small('b1'), old);
    insert.run('b-2', 'b', 2, small('b2'), old);
    for (let version = 1; version <= 80; version += 1) insert.run(`d-${version}`, 'd', version, fat, old);
    insert.run('d-81', 'd', 81, small('kept'), old);
    insert.run('e-1', 'e', 1, small('e1'), old);
    insert.run('e-2', 'e', 2, small('e2'), recent);
    insert.run('e-3', 'e', 3, small('e3'), recent);
    const insertOther = db.prepare(`INSERT INTO changes (
      actor, mutation_key, mutation_hash, entity_kind, entity_id, entity_version, operation, snapshot_json, details_json, at
    ) VALUES (?, ?, 'hash', ?, ?, ?, ?, '{}', NULL, ?)`);
    insertOther.run('hermes', 'hermes:inbox:proposal:one', 'inbox', 'inbox', 1, 'upsert', old);
    insertOther.run('owner', 'owner:inbox:one', 'inbox', 'inbox', 2, 'transition', old);
    insertOther.run('owner', 'owner:job-create:one', 'job', 'job', 1, 'upsert', old);
    insertOther.run('hermes', 'hermes:job-result:one', 'job', 'job', 2, 'transition', old);
    insertOther.run('owner', 'owner:task:one', 'task', 'task', 1, 'upsert', old);
    insertOther.run('provider', 'provider:task:two', 'task', 'task', 2, 'transition', old);
    insertOther.run('provider', 'provider:task:three', 'task', 'task', 3, 'upsert', recent);
    const cursor = cursorOf(db);
    const deleteTrigger = triggerSql(db, 'changes_immutable_delete');
    const updateTrigger = triggerSql(db, 'changes_immutable_update');
    const beforeCount = changeCount(db);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
    open = false;

    const source = readFileSync(new URL('./db-maintenance.ts', import.meta.url), 'utf8');
    assert.equal(source.includes('DROP TRIGGER'), false);
    assert.equal(source.includes('VACUUM'), false);
    assert.equal(/DELETE\s+FROM\s+changes/i.test(source), false);
    const script = readFileSync(cli, 'utf8');
    const applyBody = script.slice(script.indexOf('async function archiveChanges'));
    assert.ok(applyBody.indexOf('verifyArchive') < applyBody.indexOf('pruneChanges'));
    assert.equal(applyBody.includes('DROP TRIGGER'), false);

    const dry = summaryFrom(runCli(['--archive-changes-before', cutoff, '--archive-out', archive, path]));
    assert.equal(dry.applied, false);
    assert.equal(dry.pruned, beforeCount - 12);
    assert.equal(dry.cursor, cursor);
    const dryDb = new DatabaseSync(path);
    try {
      assert.equal(changeCount(dryDb), beforeCount);
      assert.equal(triggerSql(dryDb, 'changes_immutable_delete'), deleteTrigger);
    } finally { dryDb.close(); }

    const blocked = runCli(['--archive-changes-before', cutoff, '--archive-out', join(dir, 'missing', 'out.jsonl.gz'), '--apply', path]);
    assert.notEqual(blocked.status, 0);
    const still = new DatabaseSync(path);
    try { assert.equal(changeCount(still), beforeCount); } finally { still.close(); }

    const bytesBefore = statSync(path).size;
    const applied = summaryFrom(runCli(['--archive-changes-before', cutoff, '--archive-out', archive, '--apply', path]));
    assert.equal(applied.applied, true);
    assert.equal(applied.pruned, beforeCount - 12);
    assert.equal(applied.cursor, cursor);
    assert.equal(applied.integrity, 'ok');
    assert.ok(applied.bytesAfter < bytesBefore - 100_000, `size ${bytesBefore} -> ${applied.bytesAfter}`);
    const archived = gunzipSync(readFileSync(archive)).toString('utf8').trim().split('\n');
    assert.equal(archived.length, applied.pruned);
    assert.equal(createHash('sha256').update(readFileSync(archive)).digest('hex'), applied.sha256);
    const archivedIds = archived.map(line => {
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed) || typeof parsed.entity_id !== 'string' || typeof parsed.entity_version !== 'number') {
        throw new Error('bad archive row');
      }
      return `${parsed.entity_id}:${parsed.entity_version}`;
    });
    assert.equal(archivedIds.includes('a:3'), false);
    assert.equal(archivedIds.includes('b:2'), false);
    assert.equal(archivedIds.includes('e:2'), false);
    assert.equal(archivedIds.includes('e:1'), true);

    const after = new DatabaseSync(path);
    try {
      assert.equal(cursorOf(after), cursor);
      assert.deepEqual(versions(after), [
        'a:3', 'b:2', 'd:81', 'e:2', 'e:3', 'inbox:1', 'inbox:2', 'job:1', 'job:2', 'task:1', 'task:2', 'task:3',
      ]);
      assert.equal(triggerSql(after, 'changes_immutable_delete'), deleteTrigger);
      assert.equal(triggerSql(after, 'changes_immutable_update'), updateTrigger);
      const integrity = after.prepare('PRAGMA integrity_check').all();
      assert.equal(integrity.length, 1);
      assert.ok(isRecord(integrity[0]));
      assert.equal(integrity[0].integrity_check, 'ok');
      assert.throws(() => after.prepare("DELETE FROM changes WHERE entity_id='b'").run(), /immutable/);
    } finally { after.close(); }
  } finally {
    if (open) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
