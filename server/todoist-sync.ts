import { readFileSync } from 'node:fs';
import { dublinTimeValue } from '../src/calendar-time.ts';
import type { TaskStatusExecutionResult } from './action-worker.ts';
import { taskCompletionFingerprint } from './task-completion-fingerprint.ts';
import {
  getActiveTodoistTask, listCompletedTodoistTasks, readTodoistSnapshot, setTodoistTaskCompletion,
  type TodoistClient, type TodoistFailure, type TodoistTask,
} from './todoist.ts';
import { todoistObserved, type TodoistStore } from './todoist-store.ts';

const DEFAULT_TIMEOUT_MS = 30_000;
// the completed endpoint accepts at most three months per request
const COMPLETED_LOOKUP_MS = 89 * 86_400_000;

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
  status: 'open' | 'completed';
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
  'not-found': 'Todoist could not find that resource. The previous tasks were kept.',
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
  // sync and approved writes take turns so a snapshot read before a close cannot overwrite its readback
  let queue: Promise<unknown> = Promise.resolve();
  function exclusive<T>(run: () => Promise<T>): Promise<T> {
    const next = queue.then(run, run);
    queue = next.catch(() => {});
    return next;
  }
  const client = (): TodoistClient => ({ token: input.token, fetch: fetchImpl, signal: AbortSignal.timeout(timeoutMs) });

  async function syncNow(): Promise<TodoistSyncResult> {
    let result: Awaited<ReturnType<typeof readTodoistSnapshot>>;
    try {
      result = await readTodoistSnapshot(client(), now());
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
    active ??= exclusive(syncNow).finally(() => { active = null; });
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
      status: task.completedAt ? 'completed' : 'open',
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

  function remote(task: TodoistTask, completedAt: string | null, at: string) {
    const observed = todoistObserved(task, completedAt, at);
    return {
      title: observed.title, notes: observed.notes, state: observed.status, completedAt, dueOn: observed.doOn,
      parentId: observed.parentId, position: observed.position, sourceUrl: null,
      version: task.updatedAt, updatedAt: task.updatedAt, completionWritable: true,
    };
  }

  function settled(current: ReturnType<typeof remote>, at: string): TaskStatusExecutionResult {
    return {
      outcome: 'succeeded', sourceStatus: current.state, sourceVersion: current.version ?? at,
      sourceUpdatedAt: current.updatedAt, completedAt: current.completedAt, current,
    };
  }

  const failed = (failure: TodoistFailure): TaskStatusExecutionResult => ({
    outcome: 'failed',
    notice: failure === 'unauthorized' ? notices.unauthorized : 'The Todoist task was not confirmed. Your Fox Focus task was kept.',
    retryable: failure === 'rate-limited' || failure === 'network-error' || failure === 'remote-error',
  });

  // a task that is not active is either completed within the lookup window or gone
  async function readCurrent(api: TodoistClient, projectId: string, taskId: string) {
    const active = await getActiveTodoistTask(api, taskId);
    if (!active.ok) return active;
    if (active.value) return { ok: true as const, value: { task: active.value, completedAt: null } };
    const at = now();
    const completed = await listCompletedTodoistTasks(api, {
      since: new Date(at.getTime() - COMPLETED_LOOKUP_MS), until: new Date(at.getTime() + 60_000), projectId,
    });
    if (!completed.ok) return completed;
    return { ok: true as const, value: completed.value.find(entry => entry.task.id === taskId) ?? null };
  }

  function updateTodoistTaskCompletion(update: {
    accountId: string;
    containerId: string;
    externalId: string;
    desiredState: 'open' | 'completed';
    expectedContentHash?: string;
  }): Promise<TaskStatusExecutionResult> {
    return exclusive(async () => {
      const at = now().toISOString();
      if (store.status(at).accountId !== update.accountId) {
        return { outcome: 'conflict', notice: 'The Todoist account changed. Reconcile this task before updating it.' };
      }
      try {
        const api = client();
        const before = await readCurrent(api, update.containerId, update.externalId);
        if (!before.ok) return failed(before.failure);
        if (!before.value) {
          return { outcome: 'failed', notice: 'The Todoist task no longer exists. Your Fox Focus task was kept.', retryable: false };
        }
        const current = remote(before.value.task, before.value.completedAt, at);
        if (current.state === update.desiredState) return settled(current, at);
        if (update.expectedContentHash && taskCompletionFingerprint(current) !== update.expectedContentHash) {
          return { outcome: 'conflict', notice: 'The Todoist task changed after it was imported. Refresh before trying again.', current };
        }
        const write = await setTodoistTaskCompletion(api, update.externalId, update.desiredState);
        if (!write.ok) return failed(write.failure);
        const after = await readCurrent(api, update.containerId, update.externalId);
        if (!after.ok || !after.value) {
          return { outcome: 'failed', notice: 'Todoist accepted the change but it could not be read back. Refresh before retrying.', retryable: false };
        }
        const readback = remote(after.value.task, after.value.completedAt, now().toISOString());
        // closing a recurring task moves it to its next date and leaves it open
        const advanced = update.desiredState === 'completed' && before.value.task.recurring && readback.dueOn !== current.dueOn;
        if (readback.state !== update.desiredState && !advanced) {
          return { outcome: 'failed', notice: 'Todoist accepted the change but the readback did not match. Refresh before retrying.', retryable: false };
        }
        return settled(readback, at);
      } catch {
        return { outcome: 'failed', notice: 'Todoist could not be reached. Your Fox Focus task was kept.', retryable: true };
      }
    });
  }

  return { sync, providerStatus, records, updateTodoistTaskCompletion };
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
