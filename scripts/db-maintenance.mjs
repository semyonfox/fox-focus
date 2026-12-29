#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { createGunzip, createGzip } from 'node:zlib';
import { inspectDatabase, normalizeCutoff, prunableChangeSelect, prunableChangeWhere } from '../server/db-maintenance.ts';

const usage = `Usage:
  node scripts/db-maintenance.mjs --inspect <db>
  node scripts/db-maintenance.mjs --archive-changes-before <iso> --archive-out <file.jsonl.gz> [--apply] <db>

Only task copies saved by a provider sync are pruned, and the newest change of every task stays.
--apply deletes pruned changes from that database file. Pass a copy, not a live Fox Focus database.
The archive is written and its SHA-256 and row count are checked before any row is deleted.`;

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

function parseArgs(argv) {
  const flags = { apply: false, inspect: false, before: undefined, out: undefined };
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--apply') { flags.apply = true; continue; }
    if (arg === '--inspect') { flags.inspect = true; continue; }
    if (arg === '--archive-changes-before' || arg === '--archive-out') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      if (arg === '--archive-changes-before') flags.before = value;
      else flags.out = value;
      i += 1;
      continue;
    }
    if (arg.startsWith('--')) throw new Error(`Unknown argument ${arg}`);
    positionals.push(arg);
  }
  if (positionals.length !== 1) throw new Error('Pass exactly one database path');
  return { help: false, db: positionals[0], ...flags };
}

function* archiveLines(select, cutoff, onRow) {
  for (const row of select.iterate(cutoff)) {
    onRow();
    yield `${JSON.stringify(row)}\n`;
  }
}

async function writeArchive(db, cutoff, outPath) {
  let count = 0;
  await pipeline(
    Readable.from(archiveLines(db.prepare(prunableChangeSelect), cutoff, () => { count += 1; })),
    createGzip(),
    createWriteStream(outPath),
  );
  return count;
}

function hashingTransform(hash) {
  return new Transform({
    transform(chunk, _encoding, callback) {
      hash.update(chunk);
      callback(null, chunk);
    },
  });
}

async function hashAndCount(path) {
  const hash = createHash('sha256');
  let count = 0;
  let pending = '';
  const lines = new Transform({
    transform(chunk, _encoding, callback) {
      pending += chunk.toString('utf8');
      let newline = pending.indexOf('\n');
      while (newline !== -1) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (line.length > 0) {
          JSON.parse(line);
          count += 1;
        }
        newline = pending.indexOf('\n');
      }
      callback();
    },
    flush(callback) {
      if (pending.length > 0) callback(new Error('Archive is missing a trailing newline'));
      else callback();
    },
  });
  await pipeline(createReadStream(path), hashingTransform(hash), createGunzip(), lines);
  return { count, sha256: hash.digest('hex') };
}

async function hashFile(path) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

async function verifyArchive(path, expectedCount) {
  const first = await hashAndCount(path);
  if (first.count !== expectedCount) throw new Error(`Archive has ${first.count} rows, expected ${expectedCount}`);
  const second = await hashFile(path);
  if (second !== first.sha256) throw new Error('Archive hash changed before the database was touched');
  return first.sha256;
}

function triggerSql(db, name) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?").get(name);
  return row && typeof row.sql === 'string' ? row.sql : null;
}

function readCursor(db) {
  const row = db.prepare('SELECT COALESCE(MAX(seq), 0) AS cursor FROM changes').get();
  return typeof row?.cursor === 'number' ? row.cursor : 0;
}

function assertQuickCheck(db) {
  const report = inspectDatabase(db);
  if (report.quickCheck !== 'ok') throw new Error(`quick_check failed: ${report.quickCheck}`);
}

function pruneChanges(db, cutoff, expectedCount, cursorBefore) {
  const deleteSql = triggerSql(db, 'changes_immutable_delete');
  const updateSql = triggerSql(db, 'changes_immutable_update');
  if (!deleteSql || !deleteSql.includes('changes are immutable')) {
    throw new Error('Refusing to edit a database without the changes delete trigger');
  }
  if (!updateSql) throw new Error('Refusing to edit a database without the changes update trigger');
  db.exec('DROP TRIGGER changes_immutable_delete');
  const deleted = db.prepare(`DELETE FROM changes WHERE ${prunableChangeWhere}`).run(cutoff);
  if (deleted.changes !== expectedCount) throw new Error(`Deleted ${deleted.changes} rows, expected ${expectedCount}`);
  if (readCursor(db) !== cursorBefore) throw new Error('Prune would move the latest cursor');
  db.exec(deleteSql);
  if (triggerSql(db, 'changes_immutable_delete') !== deleteSql) throw new Error('Delete trigger SQL did not match after restore');
  if (triggerSql(db, 'changes_immutable_update') !== updateSql) throw new Error('Update trigger SQL changed');
}

function integrityText(db) {
  return db.prepare('PRAGMA integrity_check').all().map(row => String(row.integrity_check)).join('\n');
}

async function archiveChanges(dbPath, cutoff, outPath, apply) {
  const bytesBefore = statSync(dbPath).size;
  if (!apply) {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const pruned = await writeArchive(db, cutoff, outPath);
      const sha256 = await verifyArchive(outPath, pruned);
      return { applied: false, pruned, sha256, cursor: readCursor(db), bytesBefore, bytesAfter: statSync(dbPath).size, integrity: 'skipped' };
    } finally { db.close(); }
  }
  const db = new DatabaseSync(dbPath);
  let summary;
  try {
    db.exec('PRAGMA busy_timeout=2000');
    assertQuickCheck(db);
    db.exec('BEGIN IMMEDIATE');
    try {
      const pruned = await writeArchive(db, cutoff, outPath);
      const sha256 = await verifyArchive(outPath, pruned);
      const cursor = readCursor(db);
      if (pruned === 0) {
        db.exec('ROLLBACK');
        summary = { applied: false, pruned, sha256, cursor, bytesBefore, integrity: 'ok' };
      } else {
        pruneChanges(db, cutoff, pruned, cursor);
        db.exec('COMMIT');
        db.exec('VACUUM');
        const integrity = integrityText(db);
        if (integrity !== 'ok') throw new Error(`integrity_check failed: ${integrity}`);
        summary = { applied: true, pruned, sha256, cursor: readCursor(db), bytesBefore, integrity };
      }
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { throw error; }
      throw error;
    }
  } finally { db.close(); }
  return { ...summary, bytesAfter: statSync(dbPath).size };
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log(usage);
    return;
  }
  const archiving = parsed.before !== undefined || parsed.out !== undefined;
  if (parsed.inspect === archiving) throw new Error('Choose either --inspect or --archive-changes-before');
  if (parsed.inspect) {
    if (parsed.apply || parsed.out) throw new Error('--inspect does not take --apply or --archive-out');
    const db = new DatabaseSync(parsed.db, { readOnly: true });
    try { console.log(JSON.stringify(inspectDatabase(db), null, 2)); } finally { db.close(); }
    return;
  }
  if (!parsed.before || !parsed.out) throw new Error('--archive-changes-before and --archive-out are both required');
  const summary = await archiveChanges(parsed.db, normalizeCutoff(parsed.before), parsed.out, parsed.apply);
  console.log(JSON.stringify(summary, null, 2));
}

main().catch(error => fail(error instanceof Error ? error.message : 'Maintenance failed'));
