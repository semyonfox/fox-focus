import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isPrototypeData, type PrototypeData } from '../src/model.ts';
import { configureSqlitePragmas, rollbackOpenTransaction } from './db-perf.ts';
import { initializeRowStore } from './row-store.ts';
import { isProvider } from './store-records.ts';

const providerRecordIdentity = ['provider', 'kind', 'account_id', 'container_id', 'external_id'];

function hasProviderRecordIdentity(db: DatabaseSync): boolean {
  const indexes = db.prepare(`SELECT name FROM pragma_index_list('provider_records') WHERE "unique"=1`)
    .all() as Record<string, unknown>[];
  return indexes.some(index => {
    if (typeof index.name !== 'string') return false;
    const columns = db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno')
      .all(index.name) as Record<string, unknown>[];
    return columns.length === providerRecordIdentity.length && columns.every((column, position) =>
      column.name === providerRecordIdentity[position]);
  });
}

function migrateProviderRecordIdentity(db: DatabaseSync): void {
  if (hasProviderRecordIdentity(db)) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE provider_records_by_connection (
      id INTEGER PRIMARY KEY,
      provider TEXT NOT NULL CHECK(provider IN ('google', 'microsoft')),
      account_id TEXT NOT NULL,
      connection_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('calendar_event', 'task')),
      container_id TEXT NOT NULL,
      container_name TEXT NOT NULL,
      external_id TEXT NOT NULL,
      title TEXT NOT NULL,
      status TEXT,
      starts_at TEXT,
      ends_at TEXT,
      starts_on TEXT,
      ends_on TEXT,
      all_day INTEGER NOT NULL CHECK(all_day IN (0, 1)),
      due_on TEXT,
      completed_at TEXT,
      source_updated_at TEXT,
      source_version TEXT,
      completion_writable INTEGER NOT NULL DEFAULT 0 CHECK(completion_writable IN (0, 1)),
      source_url TEXT,
      source_time_zone TEXT,
      notes TEXT,
      parent_id TEXT,
      position TEXT,
      imported_at TEXT NOT NULL,
      sync_marker TEXT NOT NULL,
      deleted_at TEXT,
      UNIQUE(provider, kind, account_id, container_id, external_id)
    );
    INSERT INTO provider_records_by_connection (
      id, provider, account_id, connection_id, kind, container_id, container_name, external_id, title, status,
      starts_at, ends_at, starts_on, ends_on, all_day, due_on, completed_at, source_updated_at,
      source_version, completion_writable, source_url, source_time_zone, notes, parent_id, position,
      imported_at, sync_marker, deleted_at
    ) SELECT
      records.id, records.provider,
      COALESCE(
        records.account_id,
        records.connection_id,
        (SELECT connections.account_id FROM provider_connections AS connections
          WHERE connections.provider=records.provider),
        'legacy:' || records.provider
      ),
      COALESCE(
        records.connection_id,
        records.account_id,
        (SELECT connections.connection_id FROM provider_connections AS connections
          WHERE connections.provider=records.provider),
        'legacy:' || records.provider
      ),
      kind, container_id, container_name, external_id, title, status,
      starts_at, ends_at, starts_on, ends_on, all_day, due_on, completed_at, source_updated_at,
      source_version, completion_writable, source_url, source_time_zone, notes, parent_id, position,
      imported_at, sync_marker, deleted_at
    FROM provider_records AS records;
    DROP TABLE provider_records;
    ALTER TABLE provider_records_by_connection RENAME TO provider_records;
    CREATE INDEX provider_records_visible
      ON provider_records(provider, kind, deleted_at, starts_at, due_on);
    COMMIT;`);
  } catch (error) {
    rollbackOpenTransaction(db, error);
    throw error;
  }
}

// The workspace document is the native task store. Provider records live in
// normal tables, so an import cannot be edited through the workspace PUT route.
// ADR-0003
export function initializeStore(db: DatabaseSync, initialData: PrototypeData): void {
  const versionRow = db.prepare('PRAGMA user_version').get() as Record<string, unknown> | undefined;
  const previousSchemaVersion = typeof versionRow?.user_version === 'number' ? versionRow.user_version : 0;
  configureSqlitePragmas(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace (
      id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL,
      data TEXT NOT NULL CHECK(json_valid(data)), updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS provider_connections (
      provider TEXT PRIMARY KEY CHECK(provider IN ('google', 'microsoft')),
      account_id TEXT NOT NULL,
      connection_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('connected', 'needs_reconnect')),
      scopes TEXT NOT NULL CHECK(json_valid(scopes)),
      token_envelope TEXT,
      connected_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_synced_at TEXT,
      last_error TEXT
    );
    CREATE TABLE IF NOT EXISTS provider_oauth_attempts (
      state_hash TEXT PRIMARY KEY,
      provider TEXT NOT NULL CHECK(provider IN ('google', 'microsoft')),
      verifier_envelope TEXT NOT NULL,
      nonce TEXT,
      expires_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS provider_oauth_attempts_expiry ON provider_oauth_attempts(expires_at);
    CREATE TABLE IF NOT EXISTS provider_records (
      id INTEGER PRIMARY KEY,
      provider TEXT NOT NULL CHECK(provider IN ('google', 'microsoft')),
      account_id TEXT NOT NULL,
      connection_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('calendar_event', 'task')),
      container_id TEXT NOT NULL,
      container_name TEXT NOT NULL,
      external_id TEXT NOT NULL,
      title TEXT NOT NULL,
      status TEXT,
      starts_at TEXT,
      ends_at TEXT,
      starts_on TEXT,
      ends_on TEXT,
      all_day INTEGER NOT NULL CHECK(all_day IN (0, 1)),
      due_on TEXT,
      completed_at TEXT,
      source_updated_at TEXT,
      source_version TEXT,
      completion_writable INTEGER NOT NULL DEFAULT 0 CHECK(completion_writable IN (0, 1)),
      source_url TEXT,
      source_time_zone TEXT,
      notes TEXT,
      parent_id TEXT,
      position TEXT,
      imported_at TEXT NOT NULL,
      sync_marker TEXT NOT NULL,
      deleted_at TEXT,
      UNIQUE(provider, kind, account_id, container_id, external_id)
    );
    CREATE INDEX IF NOT EXISTS provider_records_visible ON provider_records(provider, kind, deleted_at, starts_at, due_on);
    CREATE TABLE IF NOT EXISTS provider_sync_state (
      provider TEXT PRIMARY KEY CHECK(provider IN ('google', 'microsoft')),
      state TEXT NOT NULL CHECK(state IN ('idle', 'syncing', 'failed')),
      started_at TEXT,
      completed_at TEXT,
      record_count INTEGER NOT NULL DEFAULT 0,
      last_error TEXT
    );
    CREATE TABLE IF NOT EXISTS hermes_sync_state (
      id INTEGER PRIMARY KEY CHECK(id=1),
      state TEXT NOT NULL CHECK(state IN ('connected', 'stale', 'unavailable')),
      checked_at TEXT NOT NULL,
      last_successful_at TEXT,
      board_slug TEXT,
      board_name TEXT,
      total INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS hermes_task_mirrors (
      task_id TEXT PRIMARY KEY,
      board_slug TEXT NOT NULL,
      title TEXT NOT NULL,
      remote_status TEXT NOT NULL,
      priority INTEGER NOT NULL,
      owner TEXT NOT NULL,
      source_label TEXT NOT NULL,
      parent_title TEXT,
      remote_created_at TEXT NOT NULL,
      remote_updated_at TEXT NOT NULL,
      remote_version INTEGER NOT NULL,
      source_provider TEXT,
      source_external_id TEXT,
      sync_marker TEXT NOT NULL,
      last_seen_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS hermes_task_source_identity
      ON hermes_task_mirrors(source_provider, source_external_id)
      WHERE source_provider IS NOT NULL AND source_external_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS hermes_task_annotations (
      task_id TEXT PRIMARY KEY,
      area TEXT NOT NULL CHECK(area IN ('University', 'Work', 'Personal', 'Health', 'Admin')),
      local_state TEXT NOT NULL CHECK(local_state IN ('up-next', 'scheduled', 'waiting')),
      duration TEXT NOT NULL,
      due TEXT NOT NULL,
      scheduled_at TEXT,
      reminder_mode TEXT NOT NULL CHECK(reminder_mode IN ('none', 'one-hour', 'morning')),
      reminder_fire_at TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS hermes_actions (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      expected_version INTEGER NOT NULL,
      approval_summary TEXT NOT NULL,
      before_json TEXT NOT NULL CHECK(json_valid(before_json)),
      after_json TEXT NOT NULL CHECK(json_valid(after_json)),
      approved_at TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending', 'succeeded', 'failed', 'readback_failed')),
      response_json TEXT CHECK(response_json IS NULL OR json_valid(response_json)),
      error_code TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS hermes_actions_task ON hermes_actions(task_id, approved_at DESC);
    CREATE TABLE IF NOT EXISTS push_deliveries (
      delivery_key TEXT PRIMARY KEY,
      fired_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      endpoint TEXT PRIMARY KEY,
      subscription_json TEXT NOT NULL CHECK(json_valid(subscription_json)),
      user_agent TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS push_subscription_deliveries (
      delivery_key TEXT NOT NULL,
      endpoint TEXT NOT NULL REFERENCES push_subscriptions(endpoint) ON DELETE CASCADE,
      fired_at TEXT NOT NULL,
      PRIMARY KEY(delivery_key, endpoint)
    );
    CREATE INDEX IF NOT EXISTS push_subscription_deliveries_endpoint
      ON push_subscription_deliveries(endpoint);
    CREATE TABLE IF NOT EXISTS task_action_requests (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL UNIQUE,
      task_id TEXT NOT NULL,
      provider TEXT NOT NULL CHECK(provider = 'google'),
      connection_id TEXT NOT NULL,
      container_id TEXT NOT NULL,
      external_id TEXT NOT NULL,
      desired_state TEXT NOT NULL CHECK(desired_state IN ('open', 'completed')),
      expected_version TEXT,
      workspace_revision INTEGER NOT NULL,
      before_json TEXT NOT NULL CHECK(json_valid(before_json)),
      after_json TEXT NOT NULL CHECK(json_valid(after_json)),
      status TEXT NOT NULL CHECK(status IN ('awaiting_approval', 'running', 'succeeded', 'failed', 'conflict')),
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      approved_at TEXT,
      finished_at TEXT,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      lease_expires_at TEXT,
      result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
      last_error TEXT
    );
    CREATE INDEX IF NOT EXISTS task_action_requests_task ON task_action_requests(task_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS task_adoption_requests (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL CHECK(source IN ('google', 'microsoft', 'hermes')),
      external_id TEXT NOT NULL,
      container_id TEXT NOT NULL,
      workspace_revision INTEGER NOT NULL,
      before_json TEXT NOT NULL CHECK(json_valid(before_json)),
      task_json TEXT NOT NULL CHECK(json_valid(task_json)),
      status TEXT NOT NULL CHECK(status IN ('awaiting_approval', 'approved', 'expired')),
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      approved_at TEXT,
      adopted_task_id TEXT
    );
    CREATE INDEX IF NOT EXISTS task_adoption_requests_source ON task_adoption_requests(source, container_id, external_id);
    CREATE TABLE IF NOT EXISTS agent_proposals (
      idempotency_key TEXT PRIMARY KEY,
      request_hash TEXT NOT NULL,
      inbox_item_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    );`);
  // A short-lived development build used the initial provider table without
  // date-only all-day columns. Keep that private SQLite shape upgrade-safe.
  const recordColumns = new Set((db.prepare('PRAGMA table_info(provider_records)').all() as Record<string, unknown>[])
    .flatMap(column => typeof column.name === 'string' ? [column.name] : []));
  if (!recordColumns.has('starts_on')) db.exec('ALTER TABLE provider_records ADD COLUMN starts_on TEXT');
  if (!recordColumns.has('ends_on')) db.exec('ALTER TABLE provider_records ADD COLUMN ends_on TEXT');
  if (previousSchemaVersion < 4) {
    db.exec('BEGIN');
    try {
      db.exec(`INSERT OR IGNORE INTO push_subscription_deliveries (delivery_key, endpoint, fired_at)
        SELECT deliveries.delivery_key, subscriptions.endpoint, deliveries.fired_at
        FROM push_deliveries AS deliveries CROSS JOIN push_subscriptions AS subscriptions;
        PRAGMA user_version=4;`);
      db.exec('COMMIT');
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }
  const connectionColumns = new Set((db.prepare('PRAGMA table_info(provider_connections)').all() as Record<string, unknown>[])
    .flatMap(column => typeof column.name === 'string' ? [column.name] : []));
  if (!connectionColumns.has('connection_id')) db.exec('ALTER TABLE provider_connections ADD COLUMN connection_id TEXT');
  const connectionsWithoutGeneration = db.prepare('SELECT provider FROM provider_connections WHERE connection_id IS NULL OR connection_id = ?')
    .all('') as Record<string, unknown>[];
  for (const row of connectionsWithoutGeneration) {
    if (isProvider(row.provider)) db.prepare('UPDATE provider_connections SET connection_id=? WHERE provider=?').run(randomUUID(), row.provider);
  }
  if (!connectionColumns.has('account_id')) db.exec('ALTER TABLE provider_connections ADD COLUMN account_id TEXT');
  db.prepare('UPDATE provider_connections SET account_id=connection_id WHERE account_id IS NULL OR account_id=?').run('');
  if (!recordColumns.has('source_version')) db.exec('ALTER TABLE provider_records ADD COLUMN source_version TEXT');
  if (!recordColumns.has('connection_id')) db.exec('ALTER TABLE provider_records ADD COLUMN connection_id TEXT');
  if (!recordColumns.has('account_id')) db.exec('ALTER TABLE provider_records ADD COLUMN account_id TEXT');
  if (!recordColumns.has('completion_writable')) db.exec('ALTER TABLE provider_records ADD COLUMN completion_writable INTEGER NOT NULL DEFAULT 0');
  if (!recordColumns.has('notes')) db.exec('ALTER TABLE provider_records ADD COLUMN notes TEXT');
  if (!recordColumns.has('parent_id')) db.exec('ALTER TABLE provider_records ADD COLUMN parent_id TEXT');
  if (!recordColumns.has('position')) db.exec('ALTER TABLE provider_records ADD COLUMN position TEXT');
  migrateProviderRecordIdentity(db);
  const actionColumns = new Set((db.prepare('PRAGMA table_info(task_action_requests)').all() as Record<string, unknown>[])
    .flatMap(column => typeof column.name === 'string' ? [column.name] : []));
  if (!actionColumns.has('connection_id')) db.exec("ALTER TABLE task_action_requests ADD COLUMN connection_id TEXT NOT NULL DEFAULT 'legacy'");
  if (!actionColumns.has('workspace_revision')) db.exec('ALTER TABLE task_action_requests ADD COLUMN workspace_revision INTEGER NOT NULL DEFAULT 0');
  if (!actionColumns.has('lease_expires_at')) db.exec('ALTER TABLE task_action_requests ADD COLUMN lease_expires_at TEXT');
  const adoptionColumns = new Set((db.prepare('PRAGMA table_info(task_adoption_requests)').all() as Record<string, unknown>[])
    .flatMap(column => typeof column.name === 'string' ? [column.name] : []));
  if (!adoptionColumns.has('workspace_revision')) db.exec('ALTER TABLE task_adoption_requests ADD COLUMN workspace_revision INTEGER NOT NULL DEFAULT 0');
  if (!adoptionColumns.has('adopted_task_id')) db.exec('ALTER TABLE task_adoption_requests ADD COLUMN adopted_task_id TEXT');
  const proposalColumns = new Set((db.prepare('PRAGMA table_info(agent_proposals)').all() as Record<string, unknown>[])
    .flatMap(column => typeof column.name === 'string' ? [column.name] : []));
  if (!proposalColumns.has('request_hash')) db.exec("ALTER TABLE agent_proposals ADD COLUMN request_hash TEXT NOT NULL DEFAULT 'legacy'");
  if (previousSchemaVersion < 7) db.exec('PRAGMA user_version=7;');
  db.prepare('INSERT OR IGNORE INTO workspace VALUES (1, 0, ?, ?)')
    .run(JSON.stringify(initialData), new Date().toISOString());
  const workspaceForMigration = db.prepare('SELECT data FROM workspace WHERE id=1').get() as Record<string, unknown> | undefined;
  const parsedWorkspace: unknown = typeof workspaceForMigration?.data === 'string'
    ? JSON.parse(workspaceForMigration.data)
    : null;
  if (!isPrototypeData(parsedWorkspace)) throw new Error('Invalid stored workspace');
  initializeRowStore(db, previousSchemaVersion, parsedWorkspace);
}
