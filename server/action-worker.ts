import { reportFailure } from './sentry.ts';
import type { ActionRow } from '../src/row-model.ts';
import { createOwner, createProvider } from './row-task-bindings.ts';
import type {
  RowStore,
  TaskCreateSettlement,
  TaskStatusSettlement,
} from './row-store.ts';

const TASK_STATUS_ACTION_LEASE_MS = 2 * 60_000;
const TASK_STATUS_ACTION_POLL_MS = 5_000;

type TaskStatusConflict = Extract<TaskStatusSettlement, { outcome: 'conflict' }>;

export type TaskStatusExecutionResult =
  | Extract<TaskStatusSettlement, { outcome: 'succeeded' | 'failed' }>
  | Omit<TaskStatusConflict, 'current'> & { current?: TaskStatusConflict['current'] };

type TaskStatusUpdate = (input: {
  accountId: string;
  containerId: string;
  externalId: string;
  desiredState: 'open' | 'completed';
  expectedVersion?: string;
  expectedContentHash?: string;
}) => Promise<TaskStatusExecutionResult>;

type TaskStatusExecutor = {
  updateGoogleTaskCompletion: TaskStatusUpdate;
  updateTodoistTaskCompletion: TaskStatusUpdate;
};

type TaskCreateSucceeded = Extract<TaskCreateSettlement, { outcome: 'succeeded' }>;

export type TaskCreateExecutionResult =
  | Exclude<TaskCreateSettlement, TaskCreateSucceeded>
  | Omit<TaskCreateSucceeded, 'current'> & {
      current: Omit<TaskCreateSucceeded['current'], 'version'> & { version: string | null };
    };

export type TaskCreateExecutor = {
  createGoogleTask: (input: {
    accountId: string;
    containerId: string;
    title: string;
    notes: string;
    dueOn: string | null;
  }) => Promise<TaskCreateExecutionResult>;
  reconcileGoogleTaskCreate: (input: {
    accountId: string;
    containerId: string;
    nonce: string;
    candidateExternalId?: string;
  }) => Promise<TaskCreateExecutionResult>;
};

export type TodoistCreateInput = {
  accountId: string;
  containerId: string;
  nonce: string;
  title: string;
  notes: string;
  dueOn: string | null;
};

export type TodoistCreateExecutor = {
  createTodoistTask: (input: TodoistCreateInput) => Promise<TaskCreateExecutionResult>;
  // a reconcile that finds nothing may send the approved create again, because Todoist runs one command ID once
  reconcileTodoistTaskCreate: (input: TodoistCreateInput & {
    approvedAt: string;
    candidateExternalId?: string;
  }) => Promise<TaskCreateExecutionResult>;
};

export type TaskActionExecutor = TaskStatusExecutor & TaskCreateExecutor & TodoistCreateExecutor;

function normalizeTaskCreateResult(result: TaskCreateExecutionResult): TaskCreateSettlement {
  if (result.outcome !== 'succeeded') return result;
  const version = result.current.version;
  if (version === null) {
    return {
      outcome: 'unknown',
      notice: 'Google returned the created task without an ETag. Reconciliation is required before any new insert.',
      candidateExternalId: result.externalId,
    };
  }
  return { ...result, current: { ...result.current, version } };
}

type TaskActionStore = Pick<
  RowStore,
  | 'claimNextTaskStatusAction'
  | 'settleTaskStatusAction'
  | 'claimNextTaskCreateAction'
  | 'settleTaskCreateAction'
> & {
  wakeDueInboxItems?: (now: string) => number;
  recoverExpiredEmailSendActions?: (now: string) => number;
};

type TaskStatusActionWorkerOptions = {
  now?: () => Date;
  leaseMilliseconds?: number;
  pollMilliseconds?: number;
  onError?: (error: unknown) => void;
};

export function createTaskStatusActionWorker(
  store: TaskActionStore,
  executor: TaskActionExecutor,
  options: TaskStatusActionWorkerOptions = {},
) {
  const now = options.now ?? (() => new Date());
  const leaseMilliseconds = options.leaseMilliseconds ?? TASK_STATUS_ACTION_LEASE_MS;
  const pollMilliseconds = options.pollMilliseconds ?? TASK_STATUS_ACTION_POLL_MS;
  const onError = options.onError ?? ((error: unknown) => reportFailure('task action worker failed', error));
  let timer: ReturnType<typeof setInterval> | null = null;
  let active: Promise<void> | null = null;
  let requested = false;

  async function runTaskStatusOnce(): Promise<{ claimed: boolean; action: ActionRow | null }> {
    const action = store.claimNextTaskStatusAction(now().toISOString(), leaseMilliseconds);
    if (!action) return { claimed: false, action: null };
    if (action.payload.kind !== 'task-status' || !action.claimId) {
      throw new Error('Task status worker claimed an invalid action');
    }

    let result: TaskStatusSettlement;
    const todoist = action.payload.provider === 'todoist';
    try {
      const update = todoist ? executor.updateTodoistTaskCompletion : executor.updateGoogleTaskCompletion;
      const executed = await update({
        accountId: action.payload.target.accountId,
        containerId: action.payload.target.listId,
        externalId: action.payload.target.externalId,
        desiredState: action.payload.after,
        ...(action.payload.expectedContentHash ? { expectedContentHash: action.payload.expectedContentHash } : {}),
        ...(action.payload.expectedEtag ? { expectedVersion: action.payload.expectedEtag } : {}),
      });
      result = executed.outcome === 'conflict'
        ? { ...executed, current: executed.current ?? null }
        : executed;
    } catch (error) {
      reportFailure('task status action failed', error, { action_id: action.id });
      result = {
        outcome: 'failed',
        notice: `The ${todoist ? 'Todoist' : 'Google'} task update failed before a result was recorded.`,
        retryable: true,
      };
    }

    return {
      claimed: true,
      action: store.settleTaskStatusAction(action.id, action.claimId, result, now().toISOString()),
    };
  }

  function candidateExternalId(action: ActionRow): string | undefined {
    const candidate = action.receipt?.candidateExternalId;
    return typeof candidate === 'string' && candidate.length > 0 ? candidate : undefined;
  }

  async function runTaskCreateOnce(): Promise<ActionRow | null> {
    const claim = store.claimNextTaskCreateAction(now().toISOString(), leaseMilliseconds);
    if (!claim) return null;
    const { action, mode } = claim;
    if (!action.claimId) {
      throw new Error('Task create worker claimed an invalid action');
    }

    const candidate = candidateExternalId(action);
    const todoist = createProvider(action) === 'todoist';
    const todoistInput = {
      accountId: action.payload.destination.accountId,
      containerId: action.payload.destination.listId,
      nonce: action.payload.nonce,
      title: action.payload.title,
      notes: action.payload.notes,
      dueOn: action.payload.doOn,
    };
    let result: TaskCreateSettlement;
    try {
      const executed = todoist
        ? mode === 'create'
          ? await executor.createTodoistTask(todoistInput)
          : await executor.reconcileTodoistTaskCreate({
              ...todoistInput, approvedAt: action.approval.at,
              ...(candidate === undefined ? {} : { candidateExternalId: candidate }),
            })
        : mode === 'create'
        ? await executor.createGoogleTask({
            accountId: action.payload.destination.accountId,
            containerId: action.payload.destination.listId,
            title: action.payload.title,
            notes: action.payload.notes,
            dueOn: action.payload.doOn,
          })
        : await executor.reconcileGoogleTaskCreate({
            accountId: action.payload.destination.accountId,
            containerId: action.payload.destination.listId,
            nonce: action.payload.nonce,
            ...(candidate === undefined ? {} : { candidateExternalId: candidate }),
          });
      result = normalizeTaskCreateResult(executed);
      if (action.payload.kind === 'task-migration' && action.payload.completeAfterCreate && result.outcome === 'succeeded') {
        const completed = await executor.updateGoogleTaskCompletion({
          accountId: action.payload.destination.accountId,
          containerId: action.payload.destination.listId,
          externalId: result.externalId,
          desiredState: 'completed',
          expectedVersion: result.current.version,
        });
        if (completed.outcome === 'succeeded' && completed.current?.state === 'completed' && completed.current.version) {
          result = {
            outcome: 'succeeded',
            externalId: result.externalId,
            current: { ...completed.current, version: completed.current.version },
          };
        } else {
          result = {
            outcome: 'unknown',
            notice: 'Google creation was verified, but its approved completion needs reconciliation before this migration can settle.',
            candidateExternalId: result.externalId,
          };
        }
      }
    } catch (error) {
      reportFailure('task create action failed', error, { action_id: action.id });
      result = {
        outcome: 'unknown',
        notice: mode === 'create'
          ? `The ${createOwner(action)} create ended without a confirmed result. Reconciliation is required before any new insert.`
          : `The ${createOwner(action)} task could not be reconciled. Do not insert it again.`,
        ...(candidate === undefined ? {} : { candidateExternalId: candidate }),
      };
    }

    return store.settleTaskCreateAction(action.id, action.claimId, result, now().toISOString());
  }

  async function runNextAction(): Promise<ActionRow | null> {
    const status = await runTaskStatusOnce();
    if (status.claimed) return status.action;
    return runTaskCreateOnce();
  }

  function runMaintenance(): void {
    const timestamp = now().toISOString();
    store.wakeDueInboxItems?.(timestamp);
    store.recoverExpiredEmailSendActions?.(timestamp);
  }

  async function runOnce(): Promise<ActionRow | null> {
    runMaintenance();
    return runNextAction();
  }

  async function runUntilIdle(limit = 100): Promise<number> {
    runMaintenance();
    let completed = 0;
    while (completed < limit && await runNextAction()) completed += 1;
    return completed;
  }

  function kick(): Promise<void> {
    requested = true;
    if (active) return active;

    const work = (async () => {
      while (requested) {
        requested = false;
        await runUntilIdle();
      }
    })();
    active = work;
    void work.catch(onError).finally(() => {
      if (active !== work) return;
      active = null;
      if (requested) void kick();
    });
    return work;
  }

  function start(): void {
    if (timer) return;
    timer = setInterval(() => { void kick(); }, pollMilliseconds);
    timer.unref();
    void kick();
  }

  function stop(): void {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  }

  function settled(): Promise<void> {
    return active ?? Promise.resolve();
  }

  return { runOnce, runUntilIdle, kick, start, stop, settled };
}

