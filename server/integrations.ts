import { randomUUID } from 'node:crypto';
import { areaForList, listAreaKey } from '../src/integration-model.ts';
import { isRecord, type Area } from '../src/model.ts';
import { countRecordsFast } from './db-perf.ts';
import {
  callbackUrl,
  normalizeConfig,
  providerConfig,
  type IntegrationConfig,
  type RuntimeConfig,
} from './integration-config.ts';
import { ConnectionChanged, SyncFailure, syncGoogle, syncMicrosoft } from './integration-sync.ts';
import {
  createOAuthAuthorizationRequest,
  hashOAuthState,
  mergeOAuthTokenSets,
  OAuthSecurityError,
  openOAuthTokenSet,
  openOAuthVerifier,
  parseOAuthCallback,
  sealOAuthTokenSet,
  sealOAuthVerifier,
  serializeOAuthTokenEnvelope,
  tokenSetFromOAuthResponse,
  type OAuthTokenSet,
} from './oauth.ts';
import type { ImportedTask } from './provider-model.ts';
import {
  reconcileGoogleTaskCreate as findGoogleTaskCreate,
  createGoogleTask as insertGoogleTask,
  listGoogleTaskLists,
  updateGoogleTaskStatus,
  type GoogleTaskCreateCandidate,
} from './providers.ts';
import type { ConnectionSummary, Provider, Store, StoredConnection, SyncSummary } from './store.ts';

export { integrationConfigFromEnvironment } from './integration-config.ts';

const providerNames: Record<Provider, string> = {
  google: 'Google',
  microsoft: 'Microsoft',
};

type IntegrationProviderStatus = {
  provider: Provider;
  displayName: string;
  configured: boolean;
  connection: ConnectionSummary | null;
  sync: SyncSummary;
  calendarEventCount: number;
  taskCount: number;
};

export type IntegrationOverview = {
  providers: IntegrationProviderStatus[];
  records: ReturnType<Store['listProviderRecords']>;
};

type OAuthCallbackResult =
  | { outcome: 'connected'; notice: string }
  | { outcome: 'declined'; notice: string }
  | { outcome: 'failed'; notice: string };

type SyncResult =
  | { outcome: 'synced'; recordCount: number }
  | { outcome: 'failed'; notice: string };

type GoogleTaskSnapshot = {
  title: string;
  notes: string | null;
  state: 'open' | 'completed';
  completedAt: string | null;
  dueOn: string | null;
  parentId: string | null;
  position: string | null;
  sourceUrl: string | null;
  version: string | null;
  updatedAt: string | null;
  completionWritable: boolean;
};

export type GoogleTaskWriteResult =
  | {
      outcome: 'succeeded';
      sourceStatus: string;
      sourceVersion: string;
      sourceUpdatedAt: string | null;
      completedAt: string | null;
      current?: GoogleTaskSnapshot;
    }
  | {
      outcome: 'conflict';
      notice: string;
      current?: GoogleTaskSnapshot;
    }
  | { outcome: 'failed'; notice: string; retryable: boolean };

type GoogleTaskDestination = {
  accountId: string;
  listId: string;
  name: string;
  area: Area;
  fallback: boolean;
  fresh: boolean;
  explicitMapping: boolean;
};

export type GoogleTaskDestinationCatalogue = {
  accountId: string | null;
  connectionGeneration: string | null;
  destinations: GoogleTaskDestination[];
  fallbackListId: string | null;
};

type GoogleTaskCreateWriteResult =
  | { outcome: 'succeeded'; externalId: string; current: GoogleTaskSnapshot }
  | { outcome: 'failed'; notice: string; retryable: boolean }
  | { outcome: 'unknown'; notice: string; candidateExternalId?: string }
  | { outcome: 'conflict'; notice: string; candidates: readonly GoogleTaskCreateCandidate[] };

type TokenExchangeResult =
  | { kind: 'ok'; tokens: OAuthTokenSet }
  | { kind: 'failed'; needsReconnect: boolean };

function scopesStayWithinRequest(
  provider: Provider,
  granted: readonly string[] | undefined,
  requested: readonly string[],
): boolean {
  if (granted === undefined) return true;
  // the owner authorised the scopes returned by Google consent
  // Fox Focus still exposes only its explicitly implemented operations
  // ADR-0002
  if (provider === 'google') return true;
  return granted.every(scope => requested.includes(scope));
}

function connectionToken(
  store: Store,
  config: RuntimeConfig,
  provider: Provider,
): { connection: StoredConnection; tokens: OAuthTokenSet } | null {
  const connection = store.getConnection(provider);
  if (!connection || connection.state !== 'connected' || !connection.tokenEnvelope) return null;
  try {
    return {
      connection,
      tokens: openOAuthTokenSet(connection.tokenEnvelope, config.tokenMasterKey, { provider, connectionId: connection.connectionId }),
    };
  } catch {
    try {
      // Before connection generations existed, the provider name was the AAD
      // connection identifier. Open that authenticated legacy envelope once,
      // then immediately bind it to the migrated generation identifier.
      const tokens = openOAuthTokenSet(connection.tokenEnvelope, config.tokenMasterKey, { provider, connectionId: provider });
      const migratedConnection = {
        ...connection,
        tokenEnvelope: serializeOAuthTokenEnvelope(
          sealOAuthTokenSet(tokens, config.tokenMasterKey, { provider, connectionId: connection.connectionId }),
        ),
      };
      store.saveConnection(migratedConnection);
      return { connection: migratedConnection, tokens };
    } catch {
      store.markConnectionNeedsReconnect(provider, 'Stored authorization needs reconnection.');
      return null;
    }
  }
}

function recordToken(
  store: Store,
  config: RuntimeConfig,
  provider: Provider,
  tokens: OAuthTokenSet,
  existing: StoredConnection | null,
  options: { accountId?: string; newGeneration?: boolean } = {},
): StoredConnection {
  const now = config.now().toISOString();
  const connectionId = options.newGeneration || !existing ? randomUUID() : existing.connectionId;
  const accountId = options.accountId ?? existing?.accountId ?? `legacy:${connectionId}`;
  const tokenEnvelope = serializeOAuthTokenEnvelope(
    sealOAuthTokenSet(tokens, config.tokenMasterKey, { provider, connectionId }),
  );
  const connection: StoredConnection = {
    provider,
    accountId,
    connectionId,
    state: 'connected',
    scopes: [...(tokens.scopes ?? providerConfig(config, provider)?.scopes ?? [])],
    tokenEnvelope,
    connectedAt: existing?.connectedAt ?? now,
    updatedAt: now,
    lastSyncedAt: options.newGeneration ? null : existing?.lastSyncedAt ?? null,
    lastError: null,
  };
  store.saveConnection(connection);
  return store.getConnection(provider) ?? connection;
}

async function readGoogleAccountId(
  config: RuntimeConfig,
  accessToken: string,
): Promise<string | null> {
  let response: Response;
  try {
    response = await config.fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(config.providerReadTimeoutMs),
    });
  } catch {
    return null;
  }
  if (!response.ok) {
    try { await response.body?.cancel(); } catch {}
    return null;
  }
  try {
    const payload: unknown = await response.json();
    if (!isRecord(payload) || typeof payload.sub !== 'string' || payload.sub.length < 1 || payload.sub.length > 255 ||
      /[\u0000-\u0020\u007f]/.test(payload.sub)) return null;
    return payload.sub;
  } catch {
    return null;
  }
}

async function tokenRequest(
  config: RuntimeConfig,
  provider: Provider,
  parameters: Record<string, string>,
  signal?: AbortSignal,
): Promise<TokenExchangeResult> {
  const settings = providerConfig(config, provider);
  if (!settings) return { kind: 'failed', needsReconnect: false };
  let response: Response;
  try {
    response = await config.fetch(settings.tokenEndpoint, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: settings.clientId,
        client_secret: settings.clientSecret,
        ...parameters,
      }),
      signal,
    });
  } catch {
    return { kind: 'failed', needsReconnect: false };
  }
  if (!response.ok) return { kind: 'failed', needsReconnect: response.status === 400 || response.status === 401 };
  try {
    return { kind: 'ok', tokens: tokenSetFromOAuthResponse(await response.json() as unknown, config.now()) };
  } catch {
    return { kind: 'failed', needsReconnect: false };
  }
}

function tokenNeedsRefresh(tokens: OAuthTokenSet, now: Date): boolean {
  if (!tokens.expiresAt) return false;
  const expiresAt = Date.parse(tokens.expiresAt);
  return !Number.isFinite(expiresAt) || expiresAt <= now.getTime() + 60_000;
}

function googleTaskSnapshot(task: ImportedTask): GoogleTaskSnapshot {
  return {
    title: task.title,
    notes: task.notes,
    state: task.state,
    completedAt: task.completedAt,
    dueOn: task.dueDate,
    parentId: task.parentId,
    position: task.position,
    sourceUrl: task.sourceUrl,
    version: task.version,
    updatedAt: task.updatedAt,
    completionWritable: task.completionWritable !== false,
  };
}

export type IntegrationService = {
  overview: () => IntegrationOverview;
  listGoogleTaskDestinations: () => GoogleTaskDestinationCatalogue;
  startAuthorization: (provider: Provider) => string | null;
  completeAuthorization: (provider: Provider, search: URLSearchParams) => Promise<OAuthCallbackResult>;
  sync: (provider: Provider) => Promise<SyncResult>;
  syncConnected: () => Promise<void>;
  updateGoogleTaskCompletion: (input: {
    accountId: string;
    containerId: string;
    externalId: string;
    desiredState: 'open' | 'completed';
    expectedVersion?: string;
    expectedContentHash?: string;
  }) => Promise<GoogleTaskWriteResult>;
  createGoogleTask: (input: {
    accountId: string;
    containerId: string;
    title: string;
    notes: string;
    dueOn: string | null;
  }) => Promise<GoogleTaskCreateWriteResult>;
  reconcileGoogleTaskCreate: (input: {
    accountId: string;
    containerId: string;
    nonce: string;
    candidateExternalId?: string;
  }) => Promise<GoogleTaskCreateWriteResult>;
};

export function createIntegrationService(store: Store, input: IntegrationConfig): IntegrationService {
  const config = normalizeConfig(input);
  const activeSyncs = new Map<string, Promise<SyncResult>>();
  const taskScopeTails = new Map<string, Promise<void>>();

  async function withTaskScope<T>(
    connectionId: string,
    listId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const key = JSON.stringify([connectionId, listId]);
    const previous = taskScopeTails.get(key) ?? Promise.resolve();
    let release = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => gate);
    taskScopeTails.set(key, tail);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (taskScopeTails.get(key) === tail) taskScopeTails.delete(key);
    }
  }

  function overview(): IntegrationOverview {
    const calendarRecords = store.listProviderRecords(2_000, 'calendar_event');
    const taskRecords = store.listProviderRecords(2_000, 'task');
    const calCounts = countRecordsFast(calendarRecords, 2_000, p => store.countProviderRecords(p, 'calendar_event'));
    const taskCounts = countRecordsFast(taskRecords, 2_000, p => store.countProviderRecords(p, 'task'));
    const connections = new Map(store.listConnections().map(connection => [connection.provider, connection]));
    return {
      providers: (['google', 'microsoft'] as const).map(provider => ({
        provider,
        displayName: providerNames[provider],
        configured: providerConfig(config, provider) !== null,
        connection: connections.get(provider) ?? null,
        sync: store.getSyncSummary(provider),
        calendarEventCount: calCounts[provider],
        taskCount: taskCounts[provider],
      })),
      records: [...calendarRecords, ...taskRecords],
    };
  }

  function listGoogleTaskDestinations(): GoogleTaskDestinationCatalogue {
    const connection = store.getConnection('google');
    if (!providerConfig(config, 'google') || !connection || connection.state !== 'connected') {
      return { accountId: null, connectionGeneration: null, destinations: [], fallbackListId: null };
    }
    // Older workspaces predate list-area mappings. Treat them as unassigned
    // rather than crashing the migration preview after a successful reconnect.
    const listAreas = store.read().data.listAreas ?? {};
    const states = store.listSyncStates().filter(state =>
      state.provider === 'google' && state.resourceKind === 'task-list' &&
      state.accountId === connection.accountId && state.connectionGeneration === connection.connectionId &&
      state.containerId !== '@default' && state.state === 'fresh' && state.successfulFetchAt !== null);
    const exactFallbacks = states.filter(state => state.containerName === 'My Tasks');
    const fallbackListId = exactFallbacks.length === 1 ? exactFallbacks[0].containerId : null;
    const destinations = states.map(state => ({
      accountId: connection.accountId,
      listId: state.containerId,
      name: state.containerName,
      area: areaForList(listAreas, 'google', state.containerId, state.containerName),
      fallback: state.containerId === fallbackListId,
      fresh: true,
      explicitMapping: Object.prototype.hasOwnProperty.call(
        listAreas,
        listAreaKey('google', state.containerId),
      ),
    })).sort((first, second) =>
      Number(second.fallback) - Number(first.fallback) ||
      first.name.localeCompare(second.name) || first.listId.localeCompare(second.listId));
    return {
      accountId: connection.accountId,
      connectionGeneration: connection.connectionId,
      destinations,
      fallbackListId,
    };
  }

  function startAuthorization(provider: Provider): string | null {
    const settings = providerConfig(config, provider);
    if (!settings) return null;
    try {
      const request = createOAuthAuthorizationRequest({
        provider,
        authorizationEndpoint: settings.authorizationEndpoint,
        clientId: settings.clientId,
        redirectUri: callbackUrl(config, provider),
        scopes: settings.scopes,
        additionalParameters: settings.additionalAuthorizationParameters,
        now: config.now(),
      });
      const stateHash = hashOAuthState(request.attempt.state);
      const nonce = null;
      store.createOAuthAttempt({
        provider,
        stateHash,
        verifierEnvelope: sealOAuthVerifier(request.attempt.codeVerifier, config.tokenMasterKey, { provider, stateHash, nonce }),
        nonce,
        expiresAt: request.attempt.expiresAt,
      });
      return request.authorizationUrl;
    } catch {
      return null;
    }
  }

  async function completeAuthorization(provider: Provider, search: URLSearchParams): Promise<OAuthCallbackResult> {
    const settings = providerConfig(config, provider);
    if (!settings) return { outcome: 'failed', notice: 'This provider is not configured on the server.' };
    try {
      const callback = parseOAuthCallback(search);
      const stateHash = hashOAuthState(callback.state);
      const attempt = store.consumeOAuthAttempt(provider, stateHash, config.now().toISOString());
      if (!attempt) return { outcome: 'failed', notice: 'This connection link has expired or was already used.' };
      if (callback.kind === 'error') return { outcome: 'declined', notice: 'Connection was not approved.' };
      const verifier = openOAuthVerifier(attempt.verifierEnvelope, config.tokenMasterKey, {
        provider,
        stateHash: attempt.stateHash,
        nonce: attempt.nonce,
      });
      const exchanged = await tokenRequest(config, provider, {
        grant_type: 'authorization_code',
        code: callback.code,
        redirect_uri: callbackUrl(config, provider),
        code_verifier: verifier,
      });
      if (exchanged.kind !== 'ok') return { outcome: 'failed', notice: 'The provider did not complete the connection. Try again.' };
      if (!scopesStayWithinRequest(provider, exchanged.tokens.scopes, settings.scopes)) {
        return { outcome: 'failed', notice: 'The provider returned more access than Fox Focus requested. Review consent and try again.' };
      }
      // a fresh grant can belong to another account. Require its own refresh token
      const tokens = exchanged.tokens;
      if (!tokens.refreshToken) {
        return { outcome: 'failed', notice: 'The provider did not grant offline access. Reconnect and approve access again.' };
      }
      const accountId = provider === 'google'
        ? await readGoogleAccountId(config, tokens.accessToken)
        : `legacy:${randomUUID()}`;
      if (!accountId) {
        return { outcome: 'failed', notice: 'Google did not return a stable account identity. The previous connection was kept.' };
      }
      const previous = store.getConnection(provider);
      if (previous && previous.accountId !== accountId) {
        store.retireProviderAccount(provider, previous.accountId, config.now().toISOString());
      }
      recordToken(store, config, provider, tokens, previous, { accountId, newGeneration: true });
      const syncResult = await sync(provider);
      return syncResult.outcome === 'synced'
        ? { outcome: 'connected', notice: `${providerNames[provider]} connected and imported ${syncResult.recordCount} records.` }
        : store.getConnection(provider)?.state === 'needs_reconnect'
          ? { outcome: 'failed', notice: `${providerNames[provider]} needs to be reconnected before it can import data.` }
          : { outcome: 'connected', notice: `${providerNames[provider]} connected. The first import can be retried from Fox Focus.` };
    } catch (error) {
      // keep callback failures generic because OAuth callbacks can contain codes
      if (error instanceof OAuthSecurityError) return { outcome: 'failed', notice: 'This connection link could not be verified. Start again.' };
      return { outcome: 'failed', notice: 'The provider connection could not be completed. Try again.' };
    }
  }

  async function freshAccessToken(
    provider: Provider,
    expected: { accountId?: string; connectionId?: string } = {},
    signal?: AbortSignal,
  ): Promise<{ accessToken: string; accountId: string; connectionId: string }> {
    const loaded = connectionToken(store, config, provider);
    if (!loaded) throw new SyncFailure(true);
    if ((expected.accountId && loaded.connection.accountId !== expected.accountId) ||
      (expected.connectionId && loaded.connection.connectionId !== expected.connectionId)) throw new ConnectionChanged();
    if (!tokenNeedsRefresh(loaded.tokens, config.now())) {
      return {
        accessToken: loaded.tokens.accessToken,
        accountId: loaded.connection.accountId,
        connectionId: loaded.connection.connectionId,
      };
    }
    if (!loaded.tokens.refreshToken) {
      store.markConnectionNeedsReconnect(provider, 'Provider authorization needs reconnection.');
      throw new SyncFailure(true);
    }
    const refreshed = await tokenRequest(config, provider, {
      grant_type: 'refresh_token',
      refresh_token: loaded.tokens.refreshToken,
    }, signal);
    const current = store.getConnection(provider);
    if (current?.accountId !== loaded.connection.accountId || current.connectionId !== loaded.connection.connectionId) {
      throw new ConnectionChanged();
    }
    if (refreshed.kind !== 'ok') {
      if (refreshed.needsReconnect) store.markConnectionNeedsReconnect(provider, 'Provider authorization needs reconnection.');
      throw new SyncFailure(refreshed.needsReconnect);
    }
    const settings = providerConfig(config, provider);
    if (!settings || !scopesStayWithinRequest(provider, refreshed.tokens.scopes, settings.scopes)) {
      store.markConnectionNeedsReconnect(provider, 'Provider authorization needs reconnection.');
      throw new SyncFailure(true);
    }
    const tokens = mergeOAuthTokenSets(loaded.tokens, refreshed.tokens);
    recordToken(store, config, provider, tokens, loaded.connection);
    return {
      accessToken: tokens.accessToken,
      accountId: loaded.connection.accountId,
      connectionId: loaded.connection.connectionId,
    };
  }

  async function syncNow(provider: Provider, expectedConnectionId: string | null): Promise<SyncResult> {
    if (!providerConfig(config, provider)) return { outcome: 'failed', notice: 'This provider is not configured on the server.' };
    store.setSyncState(provider, 'syncing');
    try {
      if (!expectedConnectionId) throw new SyncFailure(true);
      const grant = await freshAccessToken(
        provider,
        { connectionId: expectedConnectionId },
        AbortSignal.timeout(config.providerReadTimeoutMs),
      );
      if (provider === 'google') {
        const result = await syncGoogle(
          store,
          config,
          grant.accessToken,
          grant.accountId,
          grant.connectionId,
          withTaskScope,
        );
        const current = store.getConnection(provider);
        if (current?.accountId !== grant.accountId || current.connectionId !== grant.connectionId) {
          throw new ConnectionChanged();
        }
        if (result.failures.length > 0) {
          const needsReconnect = result.failures.some(failure =>
            failure.status === 'reauthorization-required' || failure.status === 'permission-denied');
          const notice = needsReconnect
            ? 'Google needs to be reconnected.'
            : `Google refreshed ${result.recordCount} records, but ${result.failures.length} source${result.failures.length === 1 ? '' : 's'} failed.`;
          store.setSyncState(provider, 'failed', notice);
          const connection = store.getConnection(provider);
          if (connection) {
            store.saveConnection({
              ...connection,
              state: needsReconnect ? 'needs_reconnect' : connection.state,
              lastError: notice,
            });
          }
          return { outcome: 'failed', notice };
        }
        store.setSyncState(provider, 'idle');
        const connection = store.getConnection(provider);
        if (connection) {
          store.saveConnection({
            ...connection,
            lastSyncedAt: config.now().toISOString(),
            lastError: null,
          });
        }
        return { outcome: 'synced', recordCount: result.recordCount };
      }
      const records = await syncMicrosoft(config, grant.accessToken);
      const current = store.getConnection(provider);
      if (current?.accountId !== grant.accountId || current.connectionId !== grant.connectionId) {
        throw new ConnectionChanged();
      }
      const recordCount = store.replaceProviderRecords(provider, records.map(record => ({
        ...record,
        accountId: grant.accountId,
        connectionGeneration: grant.connectionId,
        connectionId: grant.accountId,
      })));
      return { outcome: 'synced', recordCount };
    } catch (error) {
      if (error instanceof ConnectionChanged) {
        return { outcome: 'failed', notice: `${providerNames[provider]} connection changed while an older refresh was running.` };
      }
      if (store.getConnection(provider)?.connectionId !== expectedConnectionId) {
        return { outcome: 'failed', notice: `${providerNames[provider]} connection changed while an older refresh was running.` };
      }
      const needsReconnect = error instanceof SyncFailure && error.needsReconnect;
      const notice = needsReconnect
        ? `${providerNames[provider]} needs to be reconnected.`
        : `${providerNames[provider]} could not be refreshed right now.`;
      store.setSyncState(provider, 'failed', notice);
      const connection = store.getConnection(provider);
      if (connection) {
        store.saveConnection({
          ...connection,
          state: needsReconnect ? 'needs_reconnect' : connection.state,
          lastError: notice,
        });
      }
      return { outcome: 'failed', notice };
    }
  }

  function sync(provider: Provider): Promise<SyncResult> {
    const connectionId = store.getConnection(provider)?.connectionId ?? null;
    const key = `${provider}:${connectionId ?? 'none'}`;
    const current = activeSyncs.get(key);
    if (current) return current;
    const next = syncNow(provider, connectionId).finally(() => activeSyncs.delete(key));
    activeSyncs.set(key, next);
    return next;
  }

  async function syncConnected(): Promise<void> {
    await Promise.all((['google', 'microsoft'] as const)
      .filter(provider => store.getConnection(provider)?.state === 'connected')
      .map(async provider => { await sync(provider); }));
  }

  async function updateGoogleTaskCompletion(input: {
    accountId: string;
    containerId: string;
    externalId: string;
    desiredState: 'open' | 'completed';
    expectedVersion?: string;
    expectedContentHash?: string;
  }): Promise<GoogleTaskWriteResult> {
    const connection = store.getConnection('google');
    if (!providerConfig(config, 'google') || !connection || connection.state !== 'connected') {
      return { outcome: 'failed', notice: 'Google Tasks needs to be connected.', retryable: false };
    }
    if (connection.accountId !== input.accountId) {
      return { outcome: 'conflict', notice: 'The Google connection changed. Reconcile this task before updating it.' };
    }
    if (!connection.scopes.includes('https://www.googleapis.com/auth/tasks')) {
      store.markConnectionNeedsReconnect('google', 'Reconnect Google to approve task completion updates.');
      return { outcome: 'failed', notice: 'Reconnect Google before updating this linked task.', retryable: false };
    }
    return withTaskScope(input.accountId, input.containerId, async () => {
      try {
        const signal = AbortSignal.timeout(config.taskActionTimeoutMs);
        const grant = await freshAccessToken('google', { accountId: input.accountId }, signal);
        const beforeWrite = store.getConnection('google');
        if (beforeWrite?.accountId !== input.accountId || beforeWrite.connectionId !== grant.connectionId) {
          return { outcome: 'conflict', notice: 'The Google connection changed. Reconcile this task before updating it.' };
        }
        const result = await updateGoogleTaskStatus(
          { accessToken: grant.accessToken, fetch: config.fetch, signal },
          {
            taskListId: input.containerId,
            taskId: input.externalId,
            state: input.desiredState,
            ...(input.expectedContentHash ? { expectedContentHash: input.expectedContentHash } : {}),
            ...(input.expectedVersion ? { expectedEtag: input.expectedVersion } : {}),
          },
        );
        const afterWrite = store.getConnection('google');
        if (afterWrite?.accountId !== input.accountId) {
          return {
            outcome: 'failed',
            notice: 'The Google account changed while the approved update was running. The old task remains unavailable.',
            retryable: false,
          };
        }
        if (result.status === 'ok') {
          return {
            outcome: 'succeeded',
            sourceStatus: result.value.task.sourceState,
            sourceVersion: result.value.etag,
            sourceUpdatedAt: result.value.task.updatedAt,
            completedAt: result.value.task.completedAt,
            current: googleTaskSnapshot(result.value.task),
          };
        }
        if (result.status === 'conflict') {
          const current = result.currentTask;
          return {
            outcome: 'conflict',
            notice: 'The Google task changed after it was imported. Refresh before trying again.',
            ...(current ? { current: googleTaskSnapshot(current) } : {}),
          };
        }
        const needsReconnect = result.status === 'reauthorization-required' || result.status === 'permission-denied';
        const current = store.getConnection('google');
        if (needsReconnect && current?.accountId === input.accountId && current.connectionId === grant.connectionId) {
          store.markConnectionNeedsReconnect('google', 'Reconnect Google to update linked tasks.');
        }
        const retryable = ['network-error', 'rate-limited', 'remote-error'].includes(result.status);
        return {
          outcome: 'failed',
          notice: needsReconnect
            ? 'Reconnect Google before updating this linked task.'
            : result.status === 'verification-failed'
              ? 'Google accepted the change but the readback did not match. Refresh before retrying.'
              : 'The Google task was not confirmed. Your Fox Focus task was kept.',
          retryable,
        };
      } catch (error) {
        if (error instanceof ConnectionChanged) {
          return { outcome: 'conflict', notice: 'The Google connection changed. Reconcile this task before updating it.' };
        }
        const needsReconnect = error instanceof SyncFailure && error.needsReconnect;
        return {
          outcome: 'failed',
          notice: needsReconnect
            ? 'Reconnect Google before updating this linked task.'
            : 'Google could not be reached. Your Fox Focus task was kept.',
          retryable: !needsReconnect,
        };
      }
    });
  }

  const safeCreateRetry = (status: string) => status === 'rate-limited';

  async function createGoogleTask(input: {
    accountId: string;
    containerId: string;
    title: string;
    notes: string;
    dueOn: string | null;
  }): Promise<GoogleTaskCreateWriteResult> {
    const connection = store.getConnection('google');
    if (!providerConfig(config, 'google') || !connection || connection.state !== 'connected') {
      return { outcome: 'failed', notice: 'Google Tasks needs to be connected.', retryable: false };
    }
    if (connection.accountId !== input.accountId) {
      return { outcome: 'conflict', notice: 'The Google connection changed. Choose the destination again.', candidates: [] };
    }
    if (!connection.scopes.includes('https://www.googleapis.com/auth/tasks')) {
      store.markConnectionNeedsReconnect('google', 'Reconnect Google to create tasks.');
      return { outcome: 'failed', notice: 'Reconnect Google before creating this task.', retryable: false };
    }
    if (input.containerId === '@default') {
      return { outcome: 'conflict', notice: 'Choose the discovered My Tasks list instead of an alias.', candidates: [] };
    }
    const approvedList = store.listSyncStates().find(state =>
      state.provider === 'google' && state.resourceKind === 'task-list' &&
      state.accountId === input.accountId && state.connectionGeneration === connection.connectionId &&
      state.containerId === input.containerId && state.state === 'fresh' && state.successfulFetchAt !== null);
    if (!approvedList) {
      return { outcome: 'conflict', notice: 'This Google task list is no longer in the current catalogue.', candidates: [] };
    }

    return withTaskScope(input.accountId, input.containerId, async () => {
      let insertStarted = false;
      try {
        const signal = AbortSignal.timeout(config.taskActionTimeoutMs);
        const grant = await freshAccessToken('google', { accountId: input.accountId }, signal);
        const taskLists = await listGoogleTaskLists({ accessToken: grant.accessToken, fetch: config.fetch, signal });
        const afterListRead = store.getConnection('google');
        if (afterListRead?.accountId !== input.accountId || afterListRead.connectionId !== grant.connectionId) {
          return { outcome: 'conflict', notice: 'The Google connection changed before creation.', candidates: [] };
        }
        if (taskLists.status !== 'ok') {
          const needsReconnect = taskLists.status === 'reauthorization-required' || taskLists.status === 'permission-denied';
          const current = store.getConnection('google');
          if (needsReconnect && current?.accountId === input.accountId && current.connectionId === grant.connectionId) {
            store.markConnectionNeedsReconnect('google', 'Reconnect Google to create tasks.');
          }
          return {
            outcome: 'failed',
            notice: needsReconnect
              ? 'Reconnect Google before creating this task.'
              : 'The Google task-list catalogue could not be checked.',
            retryable: !needsReconnect && taskLists.status !== 'invalid-request' && taskLists.status !== 'not-found',
          };
        }
        const liveList = taskLists.value.records.find(list => list.externalId === input.containerId);
        if (!liveList || liveList.title !== approvedList.containerName) {
          return {
            outcome: 'conflict',
            notice: liveList
              ? 'The destination list was renamed. Refresh it before creating the task.'
              : 'The destination list no longer exists. Choose another list.',
            candidates: [],
          };
        }
        const currentList = store.listSyncStates().find(state =>
          state.provider === 'google' && state.resourceKind === 'task-list' &&
          state.accountId === input.accountId && state.connectionGeneration === grant.connectionId &&
          state.containerId === input.containerId && state.state === 'fresh' && state.successfulFetchAt !== null);
        const beforeInsert = store.getConnection('google');
        if (
          beforeInsert?.accountId !== input.accountId || beforeInsert.connectionId !== grant.connectionId ||
          !currentList || currentList.containerName !== approvedList.containerName ||
          currentList.containerName !== liveList.title
        ) {
          return {
            outcome: 'conflict',
            notice: 'The destination list changed while creation was waiting. Refresh it before creating the task.',
            candidates: [],
          };
        }

        insertStarted = true;
        const result = await insertGoogleTask(
          { accessToken: grant.accessToken, fetch: config.fetch, signal },
          { taskListId: input.containerId, title: input.title, notes: input.notes, dueOn: input.dueOn },
        );
        const currentConnection = store.getConnection('google');
        const connectionChanged = currentConnection?.accountId !== input.accountId ||
          currentConnection.connectionId !== grant.connectionId;
        if (result.status === 'ok') {
          return {
            outcome: 'succeeded',
            externalId: result.value.taskId,
            current: googleTaskSnapshot(result.value.task),
          };
        }
        if (result.status === 'unknown') {
          return {
            outcome: 'unknown',
            notice: connectionChanged
              ? 'The Google connection changed after dispatch. Reconcile the original account before any new insert.'
              : 'Google may have created the task. Reconciliation is required before any new insert.',
            ...(result.candidateTaskId === undefined ? {} : { candidateExternalId: result.candidateTaskId }),
          };
        }
        const needsReconnect = result.failure === 'reauthorization-required' || result.failure === 'permission-denied';
        if (needsReconnect && currentConnection?.accountId === input.accountId &&
          currentConnection.connectionId === grant.connectionId) {
          store.markConnectionNeedsReconnect('google', 'Reconnect Google to create tasks.');
        }
        return {
          outcome: 'failed',
          notice: needsReconnect
            ? 'Reconnect Google before creating this task.'
            : 'Google rejected the task before creating it.',
          retryable: !needsReconnect && safeCreateRetry(result.failure),
        };
      } catch (error) {
        if (insertStarted) {
          return {
            outcome: 'unknown',
            notice: 'Google may have created the task. Reconciliation is required before any new insert.',
          };
        }
        if (error instanceof ConnectionChanged) {
          return { outcome: 'conflict', notice: 'The Google connection changed before creation.', candidates: [] };
        }
        const needsReconnect = error instanceof SyncFailure && error.needsReconnect;
        return {
          outcome: 'failed',
          notice: needsReconnect
            ? 'Reconnect Google before creating this task.'
            : 'Google could not be reached before creation.',
          retryable: !needsReconnect,
        };
      }
    });
  }

  async function reconcileGoogleTaskCreate(input: {
    accountId: string;
    containerId: string;
    nonce: string;
    candidateExternalId?: string;
  }): Promise<GoogleTaskCreateWriteResult> {
    const connection = store.getConnection('google');
    if (!providerConfig(config, 'google') || !connection || connection.state !== 'connected') {
      return { outcome: 'unknown', notice: 'Reconnect the original Google account to reconcile this create.' };
    }
    if (connection.accountId !== input.accountId) {
      return { outcome: 'conflict', notice: 'The Google connection changed. Reconcile the original account.', candidates: [] };
    }
    return withTaskScope(input.accountId, input.containerId, async () => {
      try {
        const signal = AbortSignal.timeout(config.taskActionTimeoutMs);
        const grant = await freshAccessToken('google', { accountId: input.accountId }, signal);
        const beforeRead = store.getConnection('google');
        if (beforeRead?.accountId !== input.accountId || beforeRead.connectionId !== grant.connectionId) {
          return { outcome: 'unknown', notice: 'The Google connection changed before reconciliation. Do not insert it again.' };
        }
        const result = await findGoogleTaskCreate(
          { accessToken: grant.accessToken, fetch: config.fetch, signal },
          {
            taskListId: input.containerId,
            nonce: input.nonce,
            ...(input.candidateExternalId === undefined ? {} : { candidateTaskId: input.candidateExternalId }),
          },
        );
        if (result.status === 'ok') {
          return {
            outcome: 'succeeded',
            externalId: result.value.taskId,
            current: googleTaskSnapshot(result.value.task),
          };
        }
        if (result.status === 'conflict') {
          return {
            outcome: 'conflict',
            notice: 'More than one Google task could match this create. Review the candidates.',
            candidates: result.candidates,
          };
        }
        if (result.status === 'failed') {
          return { outcome: 'failed', notice: 'The create reconciliation request is invalid.', retryable: false };
        }
        const needsReconnect = result.failure === 'reauthorization-required' || result.failure === 'permission-denied';
        const current = store.getConnection('google');
        if (needsReconnect && current?.accountId === input.accountId && current.connectionId === grant.connectionId) {
          store.markConnectionNeedsReconnect('google', 'Reconnect Google to reconcile task creation.');
        }
        return {
          outcome: 'unknown',
          notice: result.failure === 'not-found'
            ? 'No matching Google task is visible yet. Do not insert it again.'
            : 'The Google task could not be reconciled. Do not insert it again.',
          ...(result.candidateTaskId === undefined ? {} : { candidateExternalId: result.candidateTaskId }),
        };
      } catch (error) {
        if (error instanceof ConnectionChanged) {
          return { outcome: 'conflict', notice: 'The Google connection changed during reconciliation.', candidates: [] };
        }
        return {
          outcome: 'unknown',
          notice: 'The Google task could not be reconciled. Do not insert it again.',
          ...(input.candidateExternalId === undefined ? {} : { candidateExternalId: input.candidateExternalId }),
        };
      }
    });
  }

  return {
    overview,
    listGoogleTaskDestinations,
    startAuthorization,
    completeAuthorization,
    sync,
    syncConnected,
    updateGoogleTaskCompletion,
    createGoogleTask,
    reconcileGoogleTaskCreate,
  };
}
