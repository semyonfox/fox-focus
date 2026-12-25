import { dublinTimeValue } from '../src/calendar-time.ts';
import type { TaskStatusExecutionResult } from './action-worker.ts';
import { reportFailure } from './sentry.ts';
import { taskCompletionFingerprint } from './task-completion-fingerprint.ts';
import {
  fetchTodoistTask, listCompletedTodoistTasks, readTodoistSnapshot, setTodoistTaskCompletion,
  type TodoistClient, type TodoistFailure, type TodoistTask,
} from './todoist.ts';
import { createTodoistCreates } from './todoist-create.ts';
import { todoistObserved, type TodoistStore } from './todoist-store.ts';

const DEFAULT_TIMEOUT_MS = 30_000;
// the completed endpoint accepts at most three months per request
const COMPLETED_LOOKUP_MS = 89 * 86_400_000;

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
  token: () => string | null;
  fetch?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
  pause?: (ms: number) => Promise<void>;
}) {
  const fetchImpl = input.fetch ?? globalThis.fetch;
  const now = input.now ?? (() => new Date());
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pause = input.pause ?? ((ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); }));
  const rereadDelays = [0, 400, 1000];
  let active: Promise<TodoistSyncResult> | null = null;
  // sync and approved writes take turns so a snapshot read before a close cannot overwrite its readback
  let queue: Promise<unknown> = Promise.resolve();
  function exclusive<T>(run: () => Promise<T>): Promise<T> {
    const next = queue.then(run, run);
    queue = next.catch(() => {});
    return next;
  }
  const client = (): TodoistClient => ({ token: input.token() ?? '', fetch: fetchImpl, signal: AbortSignal.timeout(timeoutMs) });

  async function syncNow(): Promise<TodoistSyncResult> {
    if (!input.token()) return { outcome: 'failed', notice: 'Todoist is not connected.' };
    let result: Awaited<ReturnType<typeof readTodoistSnapshot>>;
    try {
      result = await readTodoistSnapshot(client(), now());
    } catch (error) {
      reportFailure('Todoist sync failed', error);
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

  function mapRecords(tasks: ReturnType<TodoistStore['listTasks']>): TodoistRecord[] {
    return tasks.map(task => ({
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

  function buildStatus(taskCount: number): TodoistProviderStatus {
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
      taskCount,
    };
  }

  function providerStatus(): TodoistProviderStatus {
    return buildStatus(store.listTasks().length);
  }

  function records(): TodoistRecord[] {
    return mapRecords(store.listTasks());
  }

  function overviewEntry(): { status: TodoistProviderStatus; records: TodoistRecord[] } {
    const tasks = store.listTasks();
    return { status: buildStatus(tasks.length), records: mapRecords(tasks) };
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
    const direct = await fetchTodoistTask(api, taskId);
    if (!direct.ok) return direct;
    if (direct.value.presence === 'active') return { ok: true as const, value: { task: direct.value.task, completedAt: null } };
    if (direct.value.presence === 'completed') {
      return { ok: true as const, value: { task: direct.value.task, completedAt: direct.value.completedAt ?? now().toISOString() } };
    }
    const at = now();
    const completed = await listCompletedTodoistTasks(api, {
      since: new Date(at.getTime() - COMPLETED_LOOKUP_MS), until: new Date(at.getTime() + 60_000), projectId,
    });
    if (!completed.ok) return completed;
    return { ok: true as const, value: completed.value.find(entry => entry.task.id === taskId) ?? null };
  }

  function occurrenceMoved(before: TodoistTask, after: TodoistTask, previousDue: string | null, nextDue: string | null) {
    return before.recurring && (nextDue !== previousDue || after.dueTime !== before.dueTime || after.dueString !== before.dueString || after.dueAt !== before.dueAt);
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
      let recurringCloseSent = false;
      if (!input.token()) return { outcome: 'failed', notice: 'Todoist is not connected.', retryable: false };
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
        // closing a recurring task twice completes two occurrences, so once that close may have
        // landed this only reads back and never reports a failure the worker would retry
        const recurringClose = before.value.task.recurring && update.desiredState === 'completed';
        recurringCloseSent = recurringClose;
        const write = await setTodoistTaskCompletion(api, update.externalId, update.desiredState);
        const mayHaveLanded = write.ok || write.failure === 'network-error' || write.failure === 'remote-error';
        if (!write.ok && !(recurringClose && mayHaveLanded)) return failed(write.failure);
        let readFailure: TodoistFailure | null = null;
        // a close can return while the following read still shows the previous open task
        for (let attempt = 0; attempt < rereadDelays.length; attempt += 1) {
          if (attempt > 0) await pause(rereadDelays[attempt] ?? 0);
          const after = await readCurrent(api, update.containerId, update.externalId);
          readFailure = after.ok ? null : after.failure;
          if (!after.ok) continue;
          if (!after.value) {
            return { outcome: 'failed', notice: 'Todoist accepted the change but it could not be read back. Refresh before retrying.', retryable: false };
          }
          const readback = remote(after.value.task, after.value.completedAt, now().toISOString());
          const advanced = update.desiredState === 'completed' && readback.state === 'open' &&
            occurrenceMoved(before.value.task, after.value.task, current.dueOn, readback.dueOn);
          if (readback.state === update.desiredState || advanced) return settled(readback, at);
        }
        if (readFailure && !recurringClose) return failed(readFailure);
        return {
          outcome: 'failed',
          notice: write.ok && !readFailure
            ? 'Todoist accepted the change but the readback did not match. Refresh before retrying.'
            : 'The change was sent to Todoist but could not be confirmed. Refresh before retrying.',
          retryable: false,
        };
      } catch (error) {
        reportFailure('Todoist status change failed', error);
        return { outcome: 'failed', notice: 'Todoist could not be reached. Your Fox Focus task was kept.', retryable: !recurringCloseSent };
      }
    });
  }

  // new tasks go to the Todoist inbox. It is known after the first sync
  const inbox = () => input.token() ? store.inbox() : null;
  const creates = createTodoistCreates({ connected: () => Boolean(input.token()), client, now, exclusive });

  return { sync, providerStatus, records, overviewEntry, isSyncing: () => active !== null, updateTodoistTaskCompletion, inbox, ...creates };
}

export type TodoistService = ReturnType<typeof createTodoistService>;
