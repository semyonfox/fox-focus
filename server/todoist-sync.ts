import { readFileSync } from 'node:fs';
import { dublinTimeValue } from '../src/calendar-time.ts';
import { readTodoistSnapshot, type TodoistFailure } from './todoist.ts';
import type { TodoistStore } from './todoist-store.ts';

const DEFAULT_TIMEOUT_MS = 30_000;

// the token file wins over the variable so a mounted secret never loses to a stale shell export
export function todoistTokenFromEnvironment(environment: NodeJS.ProcessEnv = process.env): string | null {
  const path = environment.TODOIST_API_TOKEN_FILE;
  if (path) {
    let value: string;
    try { value = readFileSync(path, 'utf8').trim(); } catch { throw new Error('Todoist API token file could not be read'); }
    if (!value) throw new Error('Todoist API token file is empty');
    return value;
  }
  const value = environment.TODOIST_API_TOKEN?.trim();
  return value || null;
}

export type TodoistSyncResult =
  | { outcome: 'synced'; recordCount: number }
  | { outcome: 'failed'; notice: string };

export type TodoistProviderStatus = {
  provider: 'todoist';
  displayName: 'Todoist';
  configured: true;
  connection: {
    connectionId: string;
    // an API token has no OAuth reconnect flow, so a rejected token shows as a failed sync
    state: 'connected';
    scopes: string[];
    connectedAt: string;
    lastSyncedAt: string | null;
    lastError: string | null;
  };
  sync: { provider: 'todoist'; state: 'idle' | 'syncing' | 'failed'; completedAt: string | null; lastError: string | null };
  calendarEventCount: 0;
  taskCount: number;
};

export type TodoistRecord = {
  id: number;
  provider: 'todoist';
  connectionId: string;
  kind: 'task';
  containerId: string;
  containerName: string;
  sectionName: string | null;
  externalId: string;
  title: string;
  notes: string;
  status: 'open';
  priority: 1 | 2 | 3 | 4;
  labels: string[];
  startsAt: null;
  endsAt: null;
  startsOn: null;
  endsOn: null;
  dueOn: string | null;
  dueTime: string | null;
  allDay: false;
  adoptedTaskId: null;
};

const notices: Record<TodoistFailure, string> = {
  unauthorized: 'Todoist rejected the API token. Replace it and restart Fox Focus.',
  'rate-limited': 'Todoist is rate limiting requests. The previous tasks were kept.',
  'network-error': 'Todoist could not be reached. The previous tasks were kept.',
  'remote-error': 'Todoist returned an error. The previous tasks were kept.',
  'invalid-response': 'Todoist returned data Fox Focus could not read. The previous tasks were kept.',
};

export function createTodoistService(store: TodoistStore, input: {
  token: string;
  fetch?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
}) {
  const fetchImpl = input.fetch ?? globalThis.fetch;
  const now = input.now ?? (() => new Date());
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let active: Promise<TodoistSyncResult> | null = null;

  async function syncNow(): Promise<TodoistSyncResult> {
    let result: Awaited<ReturnType<typeof readTodoistSnapshot>>;
    try {
      result = await readTodoistSnapshot({ token: input.token, fetch: fetchImpl, signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      result = { ok: false, failure: 'network-error' };
    }
    if (!result.ok) {
      const notice = notices[result.failure];
      store.markFailed(notice, now().toISOString());
      return { outcome: 'failed', notice };
    }
    return { outcome: 'synced', recordCount: store.publishSnapshot(result.value, now().toISOString()) };
  }

  function sync(): Promise<TodoistSyncResult> {
    active ??= syncNow().finally(() => { active = null; });
    return active;
  }

  function providerStatus(): TodoistProviderStatus {
    const current = store.status(now().toISOString());
    const failed = current.lastError !== null;
    return {
      provider: 'todoist',
      displayName: 'Todoist',
      configured: true,
      connection: {
        connectionId: current.accountId ?? 'api-token',
        state: 'connected',
        scopes: [],
        connectedAt: current.firstSeenAt,
        lastSyncedAt: current.lastSuccessAt,
        lastError: current.lastError,
      },
      sync: {
        provider: 'todoist',
        state: active ? 'syncing' : failed ? 'failed' : 'idle',
        completedAt: current.lastSuccessAt,
        lastError: current.lastError,
      },
      calendarEventCount: 0,
      taskCount: store.listTasks().length,
    };
  }

  function records(): TodoistRecord[] {
    return store.listTasks().map(task => ({
      id: task.rowId,
      provider: 'todoist',
      connectionId: task.accountId,
      kind: 'task',
      containerId: task.projectId,
      containerName: task.projectName,
      sectionName: task.sectionName,
      externalId: task.id,
      title: task.content,
      notes: task.description,
      status: 'open',
      priority: task.priority,
      labels: task.labels,
      startsAt: null,
      endsAt: null,
      startsOn: null,
      endsOn: null,
      dueOn: task.dueOn,
      dueTime: task.dueAt ? dublinTimeValue(task.dueAt) : task.dueTime,
      allDay: false,
      adoptedTaskId: null,
    }));
  }

  return { sync, providerStatus, records };
}

export type TodoistService = ReturnType<typeof createTodoistService>;

// Todoist sits beside the OAuth providers in the overview but stays hidden while no token is configured
export function withTodoist<P, R>(
  overview: { providers: P[]; records: R[] },
  todoist: TodoistService | undefined,
): { providers: Array<P | TodoistProviderStatus>; records: Array<R | TodoistRecord> } {
  return todoist
    ? { providers: [...overview.providers, todoist.providerStatus()], records: [...overview.records, ...todoist.records()] }
    : overview;
}
