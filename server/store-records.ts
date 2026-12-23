import { isTask, type PrototypeData, type Task } from '../src/model.ts';
import { jsonRecord, stringOrNull } from './sql-values.ts';

export type Snapshot = { revision: number; data: PrototypeData };
export type Provider = 'google' | 'microsoft';
type ProviderConnectionState = 'connected' | 'needs_reconnect';
export type ProviderRecordKind = 'calendar_event' | 'task';
export type ProviderSyncState = 'idle' | 'syncing' | 'failed';

export type ConnectionSummary = {
  provider: Provider;
  accountId: string;
  connectionId: string;
  state: ProviderConnectionState;
  scopes: string[];
  connectedAt: string;
  updatedAt: string;
  lastSyncedAt: string | null;
  lastError: string | null;
};

export type StoredConnection = ConnectionSummary & {
  tokenEnvelope: string | null;
};

export type StoredConnectionInput = StoredConnection | (Omit<StoredConnection, 'accountId'> & { accountId?: undefined });

export type OAuthAttempt = {
  provider: Provider;
  stateHash: string;
  verifierEnvelope: string;
  nonce: string | null;
  expiresAt: string;
};

export type ImportedRecord = {
  provider: Provider;
  kind: ProviderRecordKind;
  containerId: string;
  containerName: string;
  externalId: string;
  title: string;
  status: string | null;
  startsAt: string | null;
  endsAt: string | null;
  startsOn: string | null;
  endsOn: string | null;
  allDay: boolean;
  dueOn: string | null;
  completedAt: string | null;
  sourceUpdatedAt: string | null;
  sourceVersion?: string | null;
  accountId?: string | null;
  connectionGeneration?: string | null;
  // this legacy field carries stable account identity across OAuth reconnects
  connectionId?: string | null;
  completionWritable?: boolean;
  notes?: string | null;
  parentId?: string | null;
  position?: string | null;
  sourceUrl: string | null;
  sourceTimeZone: string | null;
};

export type StoredRecord = ImportedRecord & {
  id: number;
  importedAt: string;
  sourceVersion: string | null;
  accountId: string;
  connectionGeneration: string;
  connectionId: string;
  completionWritable: boolean;
};

export type TaskActionState = 'open' | 'completed';
export type TaskActionStatus = 'awaiting_approval' | 'running' | 'succeeded' | 'failed' | 'conflict';
export const TASK_ACTION_LEASE_MS = 2 * 60_000;

export type TaskActionRequest = {
  id: string;
  idempotencyKey: string;
  taskId: string;
  provider: 'google';
  connectionId: string;
  containerId: string;
  externalId: string;
  desiredState: TaskActionState;
  expectedVersion: string | null;
  workspaceRevision: number;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  status: TaskActionStatus;
  createdAt: string;
  expiresAt: string;
  approvedAt: string | null;
  finishedAt: string | null;
  attemptCount: number;
  leaseExpiresAt: string | null;
  result: Record<string, unknown> | null;
  lastError: string | null;
};

export type TaskAdoptionSource = 'google' | 'microsoft' | 'hermes';
type TaskAdoptionStatus = 'awaiting_approval' | 'approved' | 'expired';

export type TaskAdoptionRequest = {
  id: string;
  source: TaskAdoptionSource;
  externalId: string;
  containerId: string;
  workspaceRevision: number;
  before: Record<string, unknown>;
  task: Task;
  status: TaskAdoptionStatus;
  createdAt: string;
  expiresAt: string;
  approvedAt: string | null;
  adoptedTaskId: string | null;
};

export type SyncSummary = {
  provider: Provider;
  state: ProviderSyncState;
  startedAt: string | null;
  completedAt: string | null;
  recordCount: number;
  lastError: string | null;
};

const providers = new Set<Provider>(['google', 'microsoft']);
const recordKinds = new Set<ProviderRecordKind>(['calendar_event', 'task']);
const connectionStates = new Set<ProviderConnectionState>(['connected', 'needs_reconnect']);
const syncStates = new Set<ProviderSyncState>(['idle', 'syncing', 'failed']);

export function isProvider(value: unknown): value is Provider {
  return typeof value === 'string' && providers.has(value as Provider);
}

function isRecordKind(value: unknown): value is ProviderRecordKind {
  return typeof value === 'string' && recordKinds.has(value as ProviderRecordKind);
}

function booleanFromInteger(value: unknown): boolean {
  return value === 1;
}

function stringList(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every(scope => typeof scope === 'string')
      ? parsed
      : [];
  } catch {
    return [];
  }
}

export function rowToConnection(row: Record<string, unknown> | undefined): StoredConnection | null {
  if (
    !row || !isProvider(row.provider) || typeof row.account_id !== 'string' ||
    typeof row.connection_id !== 'string' ||
    !connectionStates.has(row.state as ProviderConnectionState) ||
    typeof row.connected_at !== 'string' || typeof row.updated_at !== 'string'
  ) return null;

  return {
    provider: row.provider,
    accountId: row.account_id,
    connectionId: row.connection_id,
    state: row.state as ProviderConnectionState,
    scopes: stringList(row.scopes),
    connectedAt: row.connected_at,
    updatedAt: row.updated_at,
    lastSyncedAt: stringOrNull(row.last_synced_at),
    lastError: stringOrNull(row.last_error),
    tokenEnvelope: stringOrNull(row.token_envelope),
  };
}

export function rowToRecord(row: Record<string, unknown>): StoredRecord | null {
  if (
    !isProvider(row.provider) || !isRecordKind(row.kind) ||
    typeof row.id !== 'number' || typeof row.container_id !== 'string' ||
    typeof row.account_id !== 'string' || typeof row.connection_id !== 'string' ||
    typeof row.container_name !== 'string' || typeof row.external_id !== 'string' ||
    typeof row.title !== 'string' || typeof row.imported_at !== 'string'
  ) return null;

  return {
    id: row.id,
    provider: row.provider,
    kind: row.kind,
    containerId: row.container_id,
    containerName: row.container_name,
    externalId: row.external_id,
    title: row.title,
    status: stringOrNull(row.status),
    startsAt: stringOrNull(row.starts_at),
    endsAt: stringOrNull(row.ends_at),
    startsOn: stringOrNull(row.starts_on),
    endsOn: stringOrNull(row.ends_on),
    allDay: booleanFromInteger(row.all_day),
    dueOn: stringOrNull(row.due_on),
    completedAt: stringOrNull(row.completed_at),
    sourceUpdatedAt: stringOrNull(row.source_updated_at),
    sourceVersion: stringOrNull(row.source_version),
    accountId: row.account_id,
    connectionGeneration: row.connection_id,
    connectionId: row.account_id,
    completionWritable: booleanFromInteger(row.completion_writable),
    notes: stringOrNull(row.notes),
    parentId: stringOrNull(row.parent_id),
    position: stringOrNull(row.position),
    sourceUrl: stringOrNull(row.source_url),
    sourceTimeZone: stringOrNull(row.source_time_zone),
    importedAt: row.imported_at,
  };
}

export function rowToTaskAction(row: Record<string, unknown> | undefined): TaskActionRequest | null {
  const before = jsonRecord(row?.before_json);
  const after = jsonRecord(row?.after_json);
  const result = row?.result_json === null ? null : jsonRecord(row?.result_json);
  if (
    !row || typeof row.id !== 'string' || typeof row.idempotency_key !== 'string' ||
    typeof row.task_id !== 'string' || row.provider !== 'google' || typeof row.connection_id !== 'string' ||
    typeof row.container_id !== 'string' || typeof row.external_id !== 'string' ||
    (row.desired_state !== 'open' && row.desired_state !== 'completed') ||
    !['awaiting_approval', 'running', 'succeeded', 'failed', 'conflict'].includes(String(row.status)) ||
    typeof row.created_at !== 'string' || typeof row.expires_at !== 'string' ||
    typeof row.workspace_revision !== 'number' || typeof row.attempt_count !== 'number' || !before || !after
  ) return null;
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    taskId: row.task_id,
    provider: 'google',
    connectionId: row.connection_id,
    containerId: row.container_id,
    externalId: row.external_id,
    desiredState: row.desired_state,
    expectedVersion: stringOrNull(row.expected_version),
    workspaceRevision: row.workspace_revision,
    before,
    after,
    status: row.status as TaskActionStatus,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    approvedAt: stringOrNull(row.approved_at),
    finishedAt: stringOrNull(row.finished_at),
    attemptCount: row.attempt_count,
    leaseExpiresAt: stringOrNull(row.lease_expires_at),
    result,
    lastError: stringOrNull(row.last_error),
  };
}

export function rowToTaskAdoption(row: Record<string, unknown> | undefined): TaskAdoptionRequest | null {
  const before = jsonRecord(row?.before_json);
  let task: unknown;
  try { task = typeof row?.task_json === 'string' ? JSON.parse(row.task_json) : null; } catch { task = null; }
  if (
    !row || typeof row.id !== 'string' ||
    !['google', 'microsoft', 'hermes'].includes(String(row.source)) ||
    typeof row.external_id !== 'string' || typeof row.container_id !== 'string' ||
    !['awaiting_approval', 'approved', 'expired'].includes(String(row.status)) ||
    typeof row.created_at !== 'string' || typeof row.expires_at !== 'string' || typeof row.workspace_revision !== 'number' ||
    !before || !isTask(task)
  ) return null;
  return {
    id: row.id,
    source: row.source as TaskAdoptionSource,
    externalId: row.external_id,
    containerId: row.container_id,
    workspaceRevision: row.workspace_revision,
    before,
    task,
    status: row.status as TaskAdoptionStatus,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    approvedAt: stringOrNull(row.approved_at),
    adoptedTaskId: stringOrNull(row.adopted_task_id),
  };
}

export function rowToSync(row: Record<string, unknown> | undefined, provider: Provider): SyncSummary {
  if (
    !row || !isProvider(row.provider) || typeof row.state !== 'string' ||
    !syncStates.has(row.state as ProviderSyncState) || typeof row.record_count !== 'number'
  ) {
    return { provider, state: 'idle', startedAt: null, completedAt: null, recordCount: 0, lastError: null };
  }
  return {
    provider,
    state: row.state as ProviderSyncState,
    startedAt: stringOrNull(row.started_at),
    completedAt: stringOrNull(row.completed_at),
    recordCount: row.record_count,
    lastError: stringOrNull(row.last_error),
  };
}
