import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { listProviderRecordsFast, prepareArrayCached, rollbackOpenTransaction } from './db-perf.ts';
import { stringOrNull } from './sql-values.ts';
import {
  isProvider,
  rowToConnection,
  rowToRecord,
  rowToSync,
  type ConnectionSummary,
  type ImportedRecord,
  type OAuthAttempt,
  type Provider,
  type ProviderRecordKind,
  type ProviderSyncState,
  type StoredConnection,
  type StoredConnectionInput,
  type StoredRecord,
  type SyncSummary,
} from './store-records.ts';

export function createProviderRows(db: DatabaseSync) {
  function getConnection(provider: Provider): StoredConnection | null {
    const row = db.prepare('SELECT * FROM provider_connections WHERE provider=?').get(provider) as Record<string, unknown> | undefined;
    return rowToConnection(row);
  }

  function listConnections(): ConnectionSummary[] {
    const rows = db.prepare('SELECT * FROM provider_connections ORDER BY provider').all() as Record<string, unknown>[];
    return rows.flatMap(row => {
      const connection = rowToConnection(row);
      if (!connection) return [];
      const { tokenEnvelope: _tokenEnvelope, ...summary } = connection;
      return [summary];
    });
  }

  function saveConnection(connection: StoredConnectionInput): void {
    const now = new Date().toISOString();
    const accountId = connection.accountId ?? getConnection(connection.provider)?.accountId ?? connection.connectionId;
    db.prepare(`INSERT INTO provider_connections (
      provider, account_id, connection_id, state, scopes, token_envelope, connected_at, updated_at, last_synced_at, last_error
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(provider) DO UPDATE SET
      account_id=excluded.account_id, connection_id=excluded.connection_id, state=excluded.state,
      scopes=excluded.scopes, token_envelope=excluded.token_envelope,
      updated_at=excluded.updated_at, last_synced_at=excluded.last_synced_at, last_error=excluded.last_error`)
      .run(
        connection.provider,
        accountId,
        connection.connectionId,
        connection.state,
        JSON.stringify([...new Set(connection.scopes)].sort()),
        connection.tokenEnvelope,
        connection.connectedAt || now,
        now,
        connection.lastSyncedAt,
        connection.lastError,
      );
  }

  function markConnectionNeedsReconnect(provider: Provider, reason: string): void {
    const current = getConnection(provider);
    if (!current) return;
    saveConnection({ ...current, state: 'needs_reconnect', lastError: reason });
  }

  function createOAuthAttempt(attempt: OAuthAttempt): void {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM provider_oauth_attempts WHERE expires_at <= ?').run(new Date().toISOString());
      db.prepare(`INSERT INTO provider_oauth_attempts (state_hash, provider, verifier_envelope, nonce, expires_at)
        VALUES (?, ?, ?, ?, ?)`).run(
        attempt.stateHash,
        attempt.provider,
        attempt.verifierEnvelope,
        attempt.nonce,
        attempt.expiresAt,
      );
      db.exec('COMMIT');
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  // read and delete in the same transaction so only one callback can use the verifier
  function consumeOAuthAttempt(provider: Provider, stateHash: string, now = new Date().toISOString()): OAuthAttempt | null {
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare(`SELECT state_hash, provider, verifier_envelope, nonce, expires_at
        FROM provider_oauth_attempts WHERE state_hash=? AND provider=?`).get(stateHash, provider) as Record<string, unknown> | undefined;
      db.prepare('DELETE FROM provider_oauth_attempts WHERE state_hash=? AND provider=?').run(stateHash, provider);
      db.prepare('DELETE FROM provider_oauth_attempts WHERE expires_at <= ?').run(now);
      db.exec('COMMIT');
      if (
        !row || !isProvider(row.provider) || typeof row.state_hash !== 'string' ||
        typeof row.verifier_envelope !== 'string' || typeof row.expires_at !== 'string' ||
        row.expires_at <= now
      ) return null;
      return {
        provider: row.provider,
        stateHash: row.state_hash,
        verifierEnvelope: row.verifier_envelope,
        nonce: stringOrNull(row.nonce),
        expiresAt: row.expires_at,
      };
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  function getSyncSummary(provider: Provider): SyncSummary {
    const row = db.prepare('SELECT * FROM provider_sync_state WHERE provider=?').get(provider) as Record<string, unknown> | undefined;
    return rowToSync(row, provider);
  }

  function setSyncState(provider: Provider, state: ProviderSyncState, lastError: string | null = null): void {
    const now = new Date().toISOString();
    const previous = getSyncSummary(provider);
    const startedAt = state === 'syncing' ? now : previous.startedAt;
    const completedAt = state === 'syncing' ? previous.completedAt : now;
    db.prepare(`INSERT INTO provider_sync_state (provider, state, started_at, completed_at, record_count, last_error)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(provider) DO UPDATE SET
        state=excluded.state, started_at=excluded.started_at, completed_at=excluded.completed_at,
        record_count=excluded.record_count, last_error=excluded.last_error`).run(
      provider, state, startedAt, completedAt, previous.recordCount, lastError,
    );
  }

  function retireProviderScope(input: {
    provider: Provider;
    resourceKind: 'task-list' | 'calendar';
    accountId: string;
    connectionGeneration: string;
    containerId: string;
  }): boolean {
    const result = db.prepare(`DELETE FROM sync_state
      WHERE provider=? AND resource_kind=? AND account_id=? AND connection_generation=? AND container_id=?`).run(
      input.provider,
      input.resourceKind,
      input.accountId,
      input.connectionGeneration,
      input.containerId,
    );
    return result.changes === 1;
  }

  function replaceProviderRecords(provider: Provider, records: ImportedRecord[]): number {
    const marker = randomUUID();
    const now = new Date().toISOString();
    const upsert = db.prepare(`INSERT INTO provider_records (
      provider, account_id, connection_id, kind, container_id, container_name, external_id, title, status,
      starts_at, ends_at, starts_on, ends_on, all_day, due_on, completed_at, source_updated_at, source_version,
      completion_writable, source_url, source_time_zone, imported_at, sync_marker, deleted_at,
      notes, parent_id, position
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
    ON CONFLICT(provider, kind, account_id, container_id, external_id) DO UPDATE SET
      connection_id=excluded.connection_id, container_name=excluded.container_name,
      title=excluded.title, status=excluded.status,
      starts_at=excluded.starts_at, ends_at=excluded.ends_at,
      starts_on=excluded.starts_on, ends_on=excluded.ends_on, all_day=excluded.all_day,
      due_on=excluded.due_on, completed_at=excluded.completed_at,
      source_updated_at=excluded.source_updated_at, source_version=excluded.source_version,
      completion_writable=excluded.completion_writable, source_url=excluded.source_url,
      source_time_zone=excluded.source_time_zone, imported_at=excluded.imported_at,
      sync_marker=excluded.sync_marker, deleted_at=NULL,
      notes=excluded.notes, parent_id=excluded.parent_id, position=excluded.position`);
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const record of records) {
        const accountId = record.accountId ?? record.connectionId ?? `legacy:${provider}`;
        const connectionGeneration = record.connectionGeneration ?? record.connectionId ?? accountId;
        upsert.run(
          record.provider, accountId, connectionGeneration, record.kind, record.containerId, record.containerName,
          record.externalId, record.title, record.status, record.startsAt, record.endsAt,
          record.startsOn, record.endsOn, record.allDay ? 1 : 0, record.dueOn,
          record.completedAt, record.sourceUpdatedAt, record.sourceVersion ?? null,
          (record.completionWritable ?? (record.provider === 'google' && record.kind === 'task')) ? 1 : 0,
          record.sourceUrl, record.sourceTimeZone, now, marker,
          record.notes ?? null, record.parentId ?? null, record.position ?? null,
        );
      }
      // Each provider read is a complete rolling snapshot. Retain only records
      // still returned by that snapshot, rather than building a hidden archive
      // of calendar context that has aged out of the requested window.
      db.prepare('DELETE FROM provider_records WHERE provider=? AND sync_marker != ?').run(provider, marker);
      db.prepare(`INSERT INTO provider_sync_state (provider, state, started_at, completed_at, record_count, last_error)
        VALUES (?, 'idle', ?, ?, ?, NULL)
        ON CONFLICT(provider) DO UPDATE SET
          state='idle', completed_at=excluded.completed_at, record_count=excluded.record_count, last_error=NULL`)
        .run(provider, now, now, records.length);
      db.prepare(`UPDATE provider_connections SET last_synced_at=?, last_error=NULL, updated_at=?
        WHERE provider=?`).run(now, now, provider);
      db.exec('COMMIT');
      return records.length;
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  function listProviderRecords(limit = 1000, kind?: ProviderRecordKind): StoredRecord[] {
    return listProviderRecordsFast<StoredRecord>(db, limit, kind);
  }

  function listProviderRecordsForAccount(
    provider: Provider,
    accountId: string,
    kind?: ProviderRecordKind,
  ): StoredRecord[] {
    const rows = (kind
      ? db.prepare(`SELECT id, provider, account_id, connection_id, kind, container_id, container_name,
          external_id, title, status, starts_at, ends_at, starts_on, ends_on, all_day, due_on,
          completed_at, source_updated_at, source_version, completion_writable, notes, parent_id, position,
          source_url, source_time_zone, imported_at
        FROM provider_records WHERE deleted_at IS NULL AND provider=? AND account_id=? AND kind=?
        ORDER BY container_id, external_id`).all(provider, accountId, kind)
      : db.prepare(`SELECT id, provider, account_id, connection_id, kind, container_id, container_name,
          external_id, title, status, starts_at, ends_at, starts_on, ends_on, all_day, due_on,
          completed_at, source_updated_at, source_version, completion_writable, notes, parent_id, position,
          source_url, source_time_zone, imported_at
        FROM provider_records WHERE deleted_at IS NULL AND provider=? AND account_id=?
        ORDER BY kind, container_id, external_id`).all(provider, accountId)) as Record<string, unknown>[];
    return rows.flatMap(row => {
      const record = rowToRecord(row);
      return record ? [record] : [];
    });
  }

  function getProviderRecord(id: number): StoredRecord | null {
    const row = db.prepare(`SELECT id, provider, account_id, connection_id, kind, container_id, container_name, external_id, title, status,
      starts_at, ends_at, starts_on, ends_on, all_day, due_on, completed_at, source_updated_at, source_version,
      completion_writable, notes, parent_id, position,
      source_url, source_time_zone, imported_at
      FROM provider_records WHERE id=? AND deleted_at IS NULL`).get(id) as Record<string, unknown> | undefined;
    return row ? rowToRecord(row) : null;
  }

  function findProviderRecord(
    provider: Provider,
    kind: ProviderRecordKind,
    accountId: string,
    containerId: string,
    externalId: string,
  ): StoredRecord | null {
    const row = db.prepare(`SELECT id, provider, account_id, connection_id, kind, container_id, container_name, external_id, title, status,
      starts_at, ends_at, starts_on, ends_on, all_day, due_on, completed_at, source_updated_at, source_version,
      completion_writable, notes, parent_id, position, source_url, source_time_zone, imported_at
      FROM provider_records WHERE deleted_at IS NULL AND provider=? AND kind=? AND account_id=? AND container_id=? AND external_id=?`)
      .get(provider, kind, accountId, containerId, externalId) as Record<string, unknown> | undefined;
    return row ? rowToRecord(row) : null;
  }

  function countProviderRecords(provider: Provider, kind: ProviderRecordKind): number {
    const row = prepareArrayCached(db, 'SELECT COUNT(*) FROM provider_records WHERE deleted_at IS NULL AND provider=? AND kind=?')
      .get(provider, kind) as unknown[] | undefined;
    return typeof row?.[0] === 'number' ? row[0] : 0;
  }

  return {
    getConnection,
    listConnections,
    saveConnection,
    markConnectionNeedsReconnect,
    createOAuthAttempt,
    consumeOAuthAttempt,
    getSyncSummary,
    setSyncState,
    retireProviderScope,
    replaceProviderRecords,
    listProviderRecords,
    listProviderRecordsForAccount,
    getProviderRecord,
    findProviderRecord,
    countProviderRecords,
  };
}
