import { createHash } from 'node:crypto';
import type { TaskCreateExecutionResult, TodoistCreateExecutor, TodoistCreateInput } from './action-worker.ts';
import { hasTaskCreateMarker } from './row-task-bindings.ts';
import { reportFailure } from './sentry.ts';
import {
  addTodoistTaskOnce, fetchTodoistTask, listActiveTodoistTasks, listCompletedTodoistTasks, verifyTodoistToken,
  type TodoistClient, type TodoistFailure, type TodoistResult, type TodoistTask,
} from './todoist.ts';
import { todoistCandidate, todoistCreateSnapshot } from './todoist-store.ts';

// Todoist remembers a command for at least 14 days. A day is left spare so an old create is never sent blind
const RESEND_WINDOW_MS = 13 * 86_400_000;
const COMPLETED_LOOKUP_MS = 89 * 86_400_000;

const saved = 'This task is saved in Fox Focus and will be added';

const unsent: Partial<Record<TodoistFailure, string>> = {
  unauthorized: `Todoist rejected the saved key. ${saved} once the key is replaced in Sources.`,
  'rate-limited': `Todoist asked Fox Focus to slow down. ${saved} shortly.`,
};

const notSent = (failure: TodoistFailure): TaskCreateExecutionResult => ({
  outcome: 'failed', retryable: true,
  notice: unsent[failure] ?? `Todoist could not be reached. ${saved} when Todoist answers.`,
});

const unconfirmed = (candidateExternalId?: string): TaskCreateExecutionResult => ({
  outcome: 'unknown',
  notice: 'Todoist has not confirmed this task yet. Fox Focus will look for it before sending it again, so it is not added twice.',
  ...(candidateExternalId === undefined ? {} : { candidateExternalId }),
});

// the same approved create always gives the same command ID, including after a restart
function stableId(purpose: string, input: TodoistCreateInput): string {
  const hex = createHash('sha256').update(`${purpose}\0${input.accountId}\0${input.nonce}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function createTodoistCreates(input: {
  connected: () => boolean;
  client: () => TodoistClient;
  now: () => Date;
  exclusive: <T>(run: () => Promise<T>) => Promise<T>;
}): TodoistCreateExecutor {
  const found = (task: TodoistTask, completedAt: string | null): TaskCreateExecutionResult => ({
    outcome: 'succeeded', externalId: task.id, current: todoistCreateSnapshot(task, completedAt, input.now().toISOString()),
  });

  // nothing has been sent when this fails, so the create can safely wait
  async function blocked(api: TodoistClient, accountId: string): Promise<TaskCreateExecutionResult | null> {
    if (!input.connected()) {
      return { outcome: 'failed', retryable: true, notice: `Todoist is not connected. ${saved} once it is connected in Sources.` };
    }
    const user = await verifyTodoistToken(api);
    if (!user.ok) return notSent(user.failure);
    return user.value === accountId ? null : {
      outcome: 'conflict', candidates: [],
      notice: 'Todoist is now connected to a different account, so this task was not added. Its text is still here.',
    };
  }

  async function send(api: TodoistClient, create: TodoistCreateInput): Promise<TaskCreateExecutionResult> {
    const added = await addTodoistTaskOnce(api, {
      commandId: stableId('command', create), tempId: stableId('task', create),
      content: create.title, description: create.notes, projectId: create.containerId, dueOn: create.dueOn,
    });
    if (!added.ok) {
      if (added.failure === 'unauthorized' || added.failure === 'rate-limited' || added.status === 429) return notSent(added.failure);
      if (added.status !== undefined && added.status >= 400 && added.status < 500 && added.status !== 408) {
        return { outcome: 'failed', retryable: false, notice: 'Todoist refused this task, so it was not added. Its text is still here.' };
      }
      return unconfirmed();
    }
    const readback = await fetchTodoistTask(api, added.value);
    if (!readback.ok || readback.value.presence === 'absent') return unconfirmed(added.value);
    return found(readback.value.task, readback.value.presence === 'completed' ? readback.value.completedAt ?? input.now().toISOString() : null);
  }

  async function marked(api: TodoistClient, nonce: string): Promise<TodoistResult<{ task: TodoistTask; completedAt: string | null }[]>> {
    const active = await listActiveTodoistTasks(api);
    if (!active.ok) return active;
    const at = input.now().getTime();
    const completed = await listCompletedTodoistTasks(api, { since: new Date(at - COMPLETED_LOOKUP_MS), until: new Date(at + 60_000) });
    if (!completed.ok) return completed;
    const matches = new Map([...completed.value, ...active.value.map(task => ({ task, completedAt: null }))]
      .filter(({ task }) => hasTaskCreateMarker(task.description, nonce)).map(entry => [entry.task.id, entry]));
    return { ok: true, value: [...matches.values()] };
  }

  function createTodoistTask(create: TodoistCreateInput): Promise<TaskCreateExecutionResult> {
    return input.exclusive(async () => {
      const api = input.client();
      return await blocked(api, create.accountId) ?? send(api, create);
    });
  }

  function reconcileTodoistTaskCreate(
    create: Parameters<TodoistCreateExecutor['reconcileTodoistTaskCreate']>[0],
  ): Promise<TaskCreateExecutionResult> {
    return input.exclusive(async () => {
      const candidate = create.candidateExternalId;
      // an earlier send may have landed, so nothing here may settle as never sent
      const stillUnknown = (result: TaskCreateExecutionResult): TaskCreateExecutionResult =>
        result.outcome === 'failed' && result.retryable
          ? { outcome: 'unknown', notice: result.notice, ...(candidate === undefined ? {} : { candidateExternalId: candidate }) }
          : result;
      try {
        const api = input.client();
        const stop = await blocked(api, create.accountId);
        if (stop) return stillUnknown(stop);
        const matches = await marked(api, create.nonce);
        if (!matches.ok) return stillUnknown(notSent(matches.failure));
        if (matches.value.length > 1) {
          return {
            outcome: 'conflict', notice: 'More than one Todoist task matches this create. Review the candidates.',
            candidates: matches.value.map(todoistCandidate),
          };
        }
        const match = matches.value[0];
        if (match) return found(match.task, match.completedAt);
        if (candidate !== undefined) {
          return { outcome: 'failed', retryable: false, notice: 'Todoist added this task, but it is no longer there. Its text is still here.' };
        }
        if (input.now().getTime() - Date.parse(create.approvedAt) > RESEND_WINDOW_MS) {
          return {
            outcome: 'failed', retryable: false,
            notice: 'Todoist never confirmed this task and it is too old to send again safely. Check Todoist, then add it again if it is missing.',
          };
        }
        return stillUnknown(await send(api, create));
      } catch (error) {
        reportFailure('Todoist create reconciliation failed', error);
        return unconfirmed(candidate);
      }
    });
  }

  return { createTodoistTask, reconcileTodoistTaskCreate };
}
