import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import { reportFailure } from './sentry.ts';

export function rollbackOpenTransaction(db: DatabaseSync, error: unknown): void {
  try {
    if (db.isTransaction) db.exec('ROLLBACK');
  } catch (cleanup) {
    const failure = new AggregateError([error, cleanup], 'SQLite rollback failed');
    reportFailure('sqlite rollback failed, closing the connection', failure);
    // left open, later writes would join the stuck transaction and vanish with it
    if (db.isOpen) db.close();
    throw failure;
  }
}

export type ArrayStatement = {
  all: (...params: SQLInputValue[]) => unknown[][];
  get: (...params: SQLInputValue[]) => unknown[] | undefined;
};

const statementCaches = new WeakMap<DatabaseSync, Map<string, StatementSync>>();
const arrayStatementCaches = new WeakMap<DatabaseSync, Map<string, ArrayStatement>>();

export function prepareCached(db: DatabaseSync, sql: string): StatementSync {
  let cache = statementCaches.get(db);
  if (!cache) {
    cache = new Map();
    statementCaches.set(db, cache);
  }
  let statement = cache.get(sql);
  if (!statement) {
    statement = db.prepare(sql);
    cache.set(sql, statement);
  }
  return statement;
}

export function prepareArrayCached(db: DatabaseSync, sql: string): ArrayStatement {
  let cache = arrayStatementCaches.get(db);
  if (!cache) {
    cache = new Map();
    arrayStatementCaches.set(db, cache);
  }
  let statement = cache.get(sql);
  if (!statement) {
    const raw = db.prepare(sql);
    raw.setReturnArrays(true);
    statement = raw as unknown as ArrayStatement;
    cache.set(sql, statement);
  }
  return statement;
}

export function dbVersionStamp(db: DatabaseSync): string {
  const dataVersionRow = prepareArrayCached(db, 'PRAGMA data_version').get();
  const changesRow = prepareArrayCached(db, 'SELECT total_changes()').get();
  return `${String(dataVersionRow?.[0] ?? 0)}:${String(changesRow?.[0] ?? 0)}`;
}

export function configureSqlitePragmas(db: DatabaseSync): void {
  db.exec(
    'PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; ' +
    'PRAGMA cache_size=-16000; PRAGMA temp_store=MEMORY; PRAGMA mmap_size=67108864;',
  );
}

export function ensurePerformanceIndexes(db: DatabaseSync): void {
  db.exec(`
    CREATE INDEX IF NOT EXISTS provider_records_lookup
      ON provider_records(provider, kind, external_id) WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS provider_records_kind_active
      ON provider_records(kind, provider) WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS provider_records_kind_order
      ON provider_records(kind, COALESCE(starts_at, due_on, source_updated_at, imported_at), title COLLATE NOCASE)
      WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS task_adoption_approved
      ON task_adoption_requests(status, source, container_id, external_id)
      WHERE status='approved' AND adopted_task_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS actions_kind_state
      ON actions(kind, state);
    CREATE INDEX IF NOT EXISTS actions_created_at
      ON actions(created_at, id);
    CREATE INDEX IF NOT EXISTS inbox_items_updated_at
      ON inbox_items(updated_at DESC, id);
    CREATE INDEX IF NOT EXISTS jobs_updated_at
      ON jobs(updated_at DESC, id);
    CREATE INDEX IF NOT EXISTS reply_drafts_inbox_rev
      ON reply_drafts(inbox_id, revision);
    CREATE INDEX IF NOT EXISTS reminders_fire_at
      ON reminders(fire_at, id) WHERE fire_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS sync_state_order
      ON sync_state(provider, resource_kind, container_name, container_id);
    CREATE INDEX IF NOT EXISTS todoist_tasks_account_project
      ON todoist_tasks(account_id, project_id);
  `);
}

const TRACKED_TABLES = [
  'tasks',
  'task_plans',
  'inbox_items',
  'agent_questions',
  'reply_drafts',
  'jobs',
  'job_updates',
  'actions',
  'reminders',
  'briefings',
  'sync_state',
  'provider_records',
  'provider_connections',
  'provider_sync_state',
  'task_adoption_requests',
  'workspace',
  'todoist_tasks',
  'todoist_sync',
  'linear_sync',
  'api_keys',
] as const;

type TrackedTable = typeof TRACKED_TABLES[number];
export type TableVersions = { dataVersion: number; tables: Record<TrackedTable, number> };

const trackedDbs = new WeakSet<DatabaseSync>();

export function installTableVersionTracker(db: DatabaseSync): void {
  if (trackedDbs.has(db)) return;
  trackedDbs.add(db);
  db.exec('CREATE TEMP TABLE IF NOT EXISTS _row_versions (name TEXT PRIMARY KEY, ver INTEGER NOT NULL)');
  const existing = new Set(
    (prepareArrayCached(db, "SELECT name FROM sqlite_master WHERE type='table'").all())
      .map(r => r[0])
      .filter((v): v is string => typeof v === 'string'),
  );
  const seed = db.prepare('INSERT OR IGNORE INTO temp._row_versions (name, ver) VALUES (?, 0)');
  for (const table of TRACKED_TABLES) {
    seed.run(table);
    if (!existing.has(table)) continue;
    db.exec(
      `CREATE TEMP TRIGGER IF NOT EXISTS _rv_${table}_ins AFTER INSERT ON main.${table} ` +
      `BEGIN UPDATE temp._row_versions SET ver = ver + 1 WHERE name = '${table}'; END; ` +
      `CREATE TEMP TRIGGER IF NOT EXISTS _rv_${table}_upd AFTER UPDATE ON main.${table} ` +
      `BEGIN UPDATE temp._row_versions SET ver = ver + 1 WHERE name = '${table}'; END; ` +
      `CREATE TEMP TRIGGER IF NOT EXISTS _rv_${table}_del AFTER DELETE ON main.${table} ` +
      `BEGIN UPDATE temp._row_versions SET ver = ver + 1 WHERE name = '${table}'; END;`,
    );
  }
}

export function readTableVersions(db: DatabaseSync): TableVersions {
  if (!trackedDbs.has(db)) installTableVersionTracker(db);
  const dvRow = prepareArrayCached(db, 'PRAGMA data_version').get();
  const dataVersion = typeof dvRow?.[0] === 'number' ? dvRow[0] : 0;
  const rows = prepareArrayCached(db, 'SELECT name, ver FROM temp._row_versions').all();
  const tables = {} as Record<TrackedTable, number>;
  for (let i = 0; i < TRACKED_TABLES.length; i += 1) tables[TRACKED_TABLES[i]!] = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const name = rows[i]![0];
    const ver = rows[i]![1];
    if (typeof name === 'string' && typeof ver === 'number') {
      tables[name as TrackedTable] = ver;
    }
  }
  return { dataVersion, tables };
}

export function listApprovedAdoptionMap(db: DatabaseSync): Map<string, string> {
  const rows = prepareArrayCached(
    db,
    `SELECT source, COALESCE(json_extract(before_json, '$.connectionId'), ''), container_id, external_id, adopted_task_id
     FROM task_adoption_requests
     WHERE status='approved' AND adopted_task_id IS NOT NULL
     ORDER BY approved_at DESC`,
  ).all();
  const map = new Map<string, string>();
  for (const row of rows) {
    const key = `${String(row[0])}\0${String(row[1])}\0${String(row[2])}\0${String(row[3])}`;
    if (!map.has(key) && typeof row[4] === 'string') map.set(key, row[4]);
  }
  return map;
}

const strOrNull = (value: unknown): string | null => typeof value === 'string' ? value : null;

export function listProviderRecordsFast<T>(
  db: DatabaseSync,
  limit: number,
  kind?: 'calendar_event' | 'task',
): T[] {
  const safeLimit = Math.max(1, Math.min(limit, 5_000));
  const query = prepareArrayCached(
    db,
    `SELECT id, provider, account_id, connection_id, kind, container_id, container_name, external_id, title, status,
      starts_at, ends_at, starts_on, ends_on, all_day, due_on, completed_at, source_updated_at, source_version,
      completion_writable, source_url, source_time_zone, imported_at
      FROM provider_records WHERE deleted_at IS NULL AND kind=?
      ORDER BY COALESCE(starts_at, due_on, source_updated_at, imported_at), title COLLATE NOCASE
      LIMIT ?`,
  );
  const rows = kind
    ? query.all(kind, safeLimit)
    : [...query.all('calendar_event', safeLimit), ...query.all('task', safeLimit)];
  const out: T[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]!;
    const prov = r[1];
    const recKind = r[4];
    if ((prov !== 'google' && prov !== 'microsoft') || (recKind !== 'calendar_event' && recKind !== 'task') ||
      typeof r[0] !== 'number' || typeof r[2] !== 'string' || typeof r[3] !== 'string' ||
      typeof r[5] !== 'string' || typeof r[6] !== 'string' || typeof r[7] !== 'string' ||
      typeof r[8] !== 'string' || typeof r[22] !== 'string') continue;
    out.push({
      id: r[0], provider: prov, kind: recKind, containerId: r[5], containerName: r[6], externalId: r[7],
      title: r[8], status: strOrNull(r[9]), startsAt: strOrNull(r[10]), endsAt: strOrNull(r[11]),
      startsOn: strOrNull(r[12]), endsOn: strOrNull(r[13]), allDay: r[14] === 1, dueOn: strOrNull(r[15]),
      completedAt: strOrNull(r[16]), sourceUpdatedAt: strOrNull(r[17]), sourceVersion: strOrNull(r[18]),
      accountId: r[2], connectionGeneration: r[3], connectionId: r[2], completionWritable: r[19] === 1,
      notes: null, parentId: null, position: null, sourceUrl: strOrNull(r[20]),
      sourceTimeZone: strOrNull(r[21]), importedAt: r[22],
    } as T);
  }
  return out;
}

export function countRecordsFast<P extends 'google' | 'microsoft'>(
  records: ReadonlyArray<{ provider: P }>,
  limit: number,
  fallback: (provider: P) => number,
): Record<P, number> {
  if (records.length >= limit) {
    return { google: fallback('google' as P), microsoft: fallback('microsoft' as P) } as Record<P, number>;
  }
  const counts = { google: 0, microsoft: 0 } as Record<P, number>;
  for (let i = 0; i < records.length; i += 1) counts[records[i]!.provider] += 1;
  return counts;
}
