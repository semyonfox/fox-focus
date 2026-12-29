import { statSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { toUtcInstant } from '../src/instant.ts';
import { isRecord } from '../src/model.ts';

export type TableCount = { name: string; rows: number };
export type CountByLabel = { label: string; rows: number };

export type ChangesReport = {
  rows: number;
  oldestAt: string | null;
  newestAt: string | null;
  byActor: CountByLabel[];
  byEntity: CountByLabel[];
  byAge: CountByLabel[];
};

export type DatabaseInspection = {
  tables: TableCount[];
  pageCount: number;
  pageSize: number;
  freelistCount: number;
  walBytes: number;
  quickCheck: string;
  changes: ChangesReport;
};

export type OnlineMaintenanceResult = {
  checkpoint: { busy: number; log: number; checkpointed: number };
};

const DAY_MS = 86_400_000;
const utcInstant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

// other rows stay because their mutation keys are how a repeated request is recognised
// the + stops SQLite looking up every row through the entity index
export const prunableChangeWhere = `at < ?
  AND +entity_kind = 'task' AND actor = 'provider' AND operation = 'upsert'
  AND seq NOT IN (SELECT MAX(seq) FROM changes GROUP BY entity_kind, entity_id)`;

export const prunableChangeSelect = `SELECT seq, actor, mutation_key, mutation_hash, entity_kind, entity_id, entity_version, operation, snapshot_json, details_json, at
FROM changes
WHERE ${prunableChangeWhere}
ORDER BY seq`;

export function normalizeCutoff(value: string): string {
  const cutoff = utcInstant.test(value) ? toUtcInstant(value) : null;
  if (cutoff === null) throw new Error('Cutoff must be a UTC instant such as 2026-01-01T00:00:00.000Z');
  return cutoff;
}

function textField(row: unknown, key: string): string | null {
  if (!isRecord(row)) return null;
  const value = row[key];
  return typeof value === 'string' ? value : null;
}

function numberField(row: unknown, key: string): number {
  if (!isRecord(row)) return 0;
  const value = row[key];
  return typeof value === 'number' ? value : 0;
}

function quoteIdent(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Refusing to count table ${name}`);
  return `"${name}"`;
}

function tableCounts(db: DatabaseSync): TableCount[] {
  const counts: TableCount[] = [];
  for (const row of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
    const name = textField(row, 'name');
    if (!name) continue;
    const count = db.prepare(`SELECT COUNT(*) AS rows FROM ${quoteIdent(name)}`).get();
    counts.push({ name, rows: numberField(count, 'rows') });
  }
  return counts;
}

function groupedCounts(db: DatabaseSync, sql: string, label: string): CountByLabel[] {
  const counts: CountByLabel[] = [];
  for (const row of db.prepare(sql).all()) {
    const name = textField(row, label);
    if (name) counts.push({ label: name, rows: numberField(row, 'rows') });
  }
  return counts;
}

function changesReport(db: DatabaseSync, now: Date): ChangesReport {
  const empty: ChangesReport = { rows: 0, oldestAt: null, newestAt: null, byActor: [], byEntity: [], byAge: [] };
  const present = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='changes'").get();
  if (!isRecord(present)) return empty;
  const span = db.prepare('SELECT COUNT(*) AS rows, MIN(at) AS oldest, MAX(at) AS newest FROM changes').get();
  const day = new Date(now.getTime() - DAY_MS).toISOString();
  const week = new Date(now.getTime() - 7 * DAY_MS).toISOString();
  const month = new Date(now.getTime() - 30 * DAY_MS).toISOString();
  const ages = db.prepare(`SELECT
      SUM(CASE WHEN at >= ? THEN 1 ELSE 0 END) AS under_1d,
      SUM(CASE WHEN at < ? AND at >= ? THEN 1 ELSE 0 END) AS d1_to_7,
      SUM(CASE WHEN at < ? AND at >= ? THEN 1 ELSE 0 END) AS d7_to_30,
      SUM(CASE WHEN at < ? THEN 1 ELSE 0 END) AS over_30d
    FROM changes`).get(day, day, week, week, month, month);
  return {
    rows: numberField(span, 'rows'),
    oldestAt: textField(span, 'oldest'),
    newestAt: textField(span, 'newest'),
    byActor: groupedCounts(db, 'SELECT actor AS label, COUNT(*) AS rows FROM changes GROUP BY actor ORDER BY actor', 'label'),
    byEntity: groupedCounts(db, 'SELECT entity_kind AS label, COUNT(*) AS rows FROM changes GROUP BY entity_kind ORDER BY entity_kind', 'label'),
    byAge: [
      { label: 'under-1d', rows: numberField(ages, 'under_1d') },
      { label: '1d-7d', rows: numberField(ages, 'd1_to_7') },
      { label: '7d-30d', rows: numberField(ages, 'd7_to_30') },
      { label: 'over-30d', rows: numberField(ages, 'over_30d') },
    ],
  };
}

function walFileBytes(db: DatabaseSync): number {
  const path = db.location();
  if (!path) return 0;
  try {
    return statSync(`${path}-wal`).size;
  } catch {
    return 0;
  }
}

function quickCheck(db: DatabaseSync): string {
  const parts: string[] = [];
  for (const row of db.prepare('PRAGMA quick_check').all()) {
    const value = textField(row, 'quick_check');
    if (value) parts.push(value);
  }
  return parts.join('\n') || 'ok';
}

export function inspectDatabase(db: DatabaseSync, now = new Date()): DatabaseInspection {
  return {
    tables: tableCounts(db),
    pageCount: numberField(db.prepare('PRAGMA page_count').get(), 'page_count'),
    pageSize: numberField(db.prepare('PRAGMA page_size').get(), 'page_size'),
    freelistCount: numberField(db.prepare('PRAGMA freelist_count').get(), 'freelist_count'),
    walBytes: walFileBytes(db),
    quickCheck: quickCheck(db),
    changes: changesReport(db, now),
  };
}

export function runOnlineMaintenance(db: DatabaseSync): OnlineMaintenanceResult {
  db.exec('PRAGMA optimize');
  const row = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
  return {
    checkpoint: {
      busy: numberField(row, 'busy'),
      log: numberField(row, 'log'),
      checkpointed: numberField(row, 'checkpointed'),
    },
  };
}
