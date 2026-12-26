import { dublinDateKey, isDateKey, isTimeValue } from '../src/calendar-time.ts';
import { toUtcInstant } from '../src/instant.ts';
import { isRecord } from '../src/model.ts';

const TODOIST_API_BASE = 'https://api.todoist.com/api/v1';
const PAGE_LIMIT = 200;
const MAX_PAGES = 100;

export type TodoistClient = {
  token: string;
  fetch: typeof fetch;
  signal?: AbortSignal;
};

export type TodoistFailure = 'unauthorized' | 'not-found' | 'rate-limited' | 'network-error' | 'remote-error' | 'invalid-response';
export type TodoistResult<T> = { ok: true; value: T } | { ok: false; failure: TodoistFailure; status?: number };

export type TodoistProject = { id: string; name: string; inbox: boolean };
type TodoistSection = { id: string; projectId: string; name: string };

export type TodoistTask = {
  id: string;
  projectId: string;
  sectionId: string | null;
  parentId: string | null;
  content: string;
  description: string;
  priority: 1 | 2 | 3 | 4;
  labels: string[];
  dueOn: string | null;
  // set only for a due time fixed to a time zone
  dueAt: string | null;
  // wall-clock time for a floating due time, which Todoist reads in the owner's own zone
  dueTime: string | null;
  dueString: string | null;
  recurring: boolean;
  childOrder: number;
  addedAt: string | null;
  updatedAt: string | null;
};

export type TodoistSnapshot = {
  accountId: string;
  projects: TodoistProject[];
  inboxProjectId: string | null;
  sections: TodoistSection[];
  tasks: TodoistTask[];
  completed: CompletedTodoistTask[];
};

const COMPLETED_WINDOW_DAYS = 30;

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 255 && !/[\u0000- \u007f]/.test(value);
}

function nullableId(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null;
  return isId(value) ? value : undefined;
}

function nullableInstant(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null;
  return toUtcInstant(value) ?? undefined;
}

type ParsedDue = Pick<TodoistTask, 'dueOn' | 'dueAt' | 'dueTime' | 'dueString' | 'recurring'>;

const noDue: ParsedDue = { dueOn: null, dueAt: null, dueTime: null, dueString: null, recurring: false };

// a date-only due is full-day, a time without Z floats, and a Z time is fixed to a zone
export function parseTodoistDue(value: unknown): ParsedDue | null {
  if (value === null || value === undefined) return noDue;
  if (!isRecord(value) || typeof value.date !== 'string' || typeof value.is_recurring !== 'boolean') return null;
  const dueString = typeof value.string === 'string' ? value.string : null;
  const recurring = value.is_recurring;
  const dueAt = value.date.endsWith('Z') ? toUtcInstant(value.date) : null;
  if (dueAt) return { dueOn: dublinDateKey(new Date(dueAt)), dueAt, dueTime: null, dueString, recurring };
  if (isDateKey(value.date)) return { dueOn: value.date, dueAt: null, dueTime: null, dueString, recurring };
  const floating = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::[0-5]\d(?:\.\d+)?)?$/.exec(value.date);
  if (floating && isDateKey(floating[1]) && isTimeValue(floating[2])) {
    return { dueOn: floating[1], dueAt: null, dueTime: floating[2], dueString, recurring };
  }
  return null;
}

function parseTodoistTask(value: unknown): TodoistTask | null {
  if (!isRecord(value) || !isId(value.id) || !isId(value.project_id)) return null;
  const sectionId = nullableId(value.section_id);
  const parentId = nullableId(value.parent_id);
  const addedAt = nullableInstant(value.added_at);
  const updatedAt = nullableInstant(value.updated_at);
  const due = parseTodoistDue(value.due);
  const priority = value.priority;
  if (
    sectionId === undefined || parentId === undefined || addedAt === undefined || updatedAt === undefined || !due ||
    typeof value.content !== 'string' || typeof value.description !== 'string' ||
    (priority !== 1 && priority !== 2 && priority !== 3 && priority !== 4) ||
    !Array.isArray(value.labels) || !value.labels.every(label => typeof label === 'string') ||
    typeof value.child_order !== 'number' || !Number.isSafeInteger(value.child_order)
  ) return null;
  return {
    id: value.id,
    projectId: value.project_id,
    sectionId,
    parentId,
    content: value.content,
    description: value.description,
    priority,
    labels: [...value.labels],
    ...due,
    childOrder: value.child_order,
    addedAt,
    updatedAt,
  };
}

function parseProject(value: unknown): TodoistProject | null {
  return isRecord(value) && isId(value.id) && typeof value.name === 'string'
    ? { id: value.id, name: value.name, inbox: value.inbox_project === true }
    : null;
}

function parseSection(value: unknown): TodoistSection | null {
  return isRecord(value) && isId(value.id) && isId(value.project_id) && typeof value.name === 'string'
    ? { id: value.id, projectId: value.project_id, name: value.name }
    : null;
}

function failureFor(status: number): TodoistFailure {
  if (status === 401 || status === 403) return 'unauthorized';
  if (status === 404) return 'not-found';
  if (status === 429) return 'rate-limited';
  return 'remote-error';
}

// the provider write guard in providers.test.ts only sees literal methods, so callers pick one of these
const READ = { method: 'GET' } as const;
const WRITE = { method: 'POST' } as const;

async function request(
  client: TodoistClient,
  verb: typeof READ | typeof WRITE,
  path: string,
  query: Record<string, string> = {},
  body?: Record<string, unknown> | URLSearchParams,
): Promise<TodoistResult<Response>> {
  const url = new URL(`${TODOIST_API_BASE}${path}`);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  let response: Response;
  try {
    response = await client.fetch(url.toString(), {
      ...verb,
      headers: {
        Accept: 'application/json', Authorization: `Bearer ${client.token}`,
        ...(body && !(body instanceof URLSearchParams) ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: body instanceof URLSearchParams ? body : JSON.stringify(body) } : {}),
      redirect: 'error',
      ...(client.signal ? { signal: client.signal } : {}),
    });
  } catch {
    return { ok: false, failure: 'network-error' };
  }
  if (!response.ok) {
    try { await response.body?.cancel(); } catch {}
    return { ok: false, failure: failureFor(response.status), status: response.status };
  }
  return { ok: true, value: response };
}

async function getJson(client: TodoistClient, path: string, query: Record<string, string> = {}): Promise<TodoistResult<unknown>> {
  const response = await request(client, READ, path, query);
  if (!response.ok) return response;
  try {
    return { ok: true, value: await response.value.json() as unknown };
  } catch {
    return { ok: false, failure: 'invalid-response' };
  }
}

// a snapshot is only usable when every page arrived, so one bad page fails the whole list
async function collect<T>(
  client: TodoistClient,
  path: string,
  parse: (value: unknown) => T | null,
  query: Record<string, string> = {},
  listKey: 'results' | 'items' = 'results',
): Promise<TodoistResult<T[]>> {
  const records: T[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await getJson(client, path, { ...query, limit: String(PAGE_LIMIT), ...(cursor ? { cursor } : {}) });
    if (!result.ok) return result;
    const body = result.value;
    if (!isRecord(body) || !Array.isArray(body[listKey])) return { ok: false, failure: 'invalid-response' };
    for (const item of body[listKey]) {
      const parsed = parse(item);
      if (parsed === null) return { ok: false, failure: 'invalid-response' };
      records.push(parsed);
    }
    const next = body.next_cursor;
    if (next === null || next === undefined) return { ok: true, value: records };
    if (typeof next !== 'string' || next.length === 0 || seen.has(next)) return { ok: false, failure: 'invalid-response' };
    seen.add(next);
    cursor = next;
  }
  return { ok: false, failure: 'invalid-response' };
}

function activeTask(value: unknown): TodoistTask | null | 'skip' {
  if (isRecord(value) && (value.checked === true || value.is_deleted === true)) return 'skip';
  return parseTodoistTask(value);
}

export async function readTodoistSnapshot(client: TodoistClient, now = new Date()): Promise<TodoistResult<TodoistSnapshot>> {
  const user = await getJson(client, '/user');
  if (!user.ok) return user;
  if (!isRecord(user.value) || !isId(user.value.id)) return { ok: false, failure: 'invalid-response' };
  const projects = await collect(client, '/projects', parseProject);
  if (!projects.ok) return projects;
  const sections = await collect(client, '/sections', parseSection);
  if (!sections.ok) return sections;
  const tasks = await collect(client, '/tasks', activeTask);
  if (!tasks.ok) return tasks;
  const completed = await listCompletedTodoistTasks(client, {
    since: new Date(now.getTime() - COMPLETED_WINDOW_DAYS * 86_400_000),
    until: new Date(now.getTime() + 60_000),
  });
  if (!completed.ok) return completed;
  return {
    ok: true,
    value: {
      accountId: user.value.id,
      projects: projects.value,
      inboxProjectId: projects.value.find(project => project.inbox)?.id ?? null,
      sections: sections.value,
      tasks: tasks.value.filter((task): task is TodoistTask => task !== 'skip'),
      completed: completed.value,
    },
  };
}

export type CompletedTodoistTask = { task: TodoistTask; completedAt: string };

function parseCompleted(value: unknown): CompletedTodoistTask | null {
  const task = parseTodoistTask(value);
  const completedAt = isRecord(value) ? nullableInstant(value.completed_at) : undefined;
  return task && completedAt ? { task, completedAt } : null;
}

export type TodoistTaskView =
  | { presence: 'active'; task: TodoistTask }
  | { presence: 'completed'; task: TodoistTask; completedAt: string | null }
  | { presence: 'absent' };

// GET returns an active task. A checked body is already complete; 404 means completed or deleted.
export async function fetchTodoistTask(client: TodoistClient, taskId: string): Promise<TodoistResult<TodoistTaskView>> {
  const result = await getJson(client, `/tasks/${encodeURIComponent(taskId)}`);
  if (!result.ok) return result.failure === 'not-found' ? { ok: true, value: { presence: 'absent' } } : result;
  if (!isRecord(result.value) || result.value.is_deleted === true) return { ok: true, value: { presence: 'absent' } };
  const task = parseTodoistTask(result.value);
  if (!task) return { ok: false, failure: 'invalid-response' };
  if (result.value.checked === true) {
    return { ok: true, value: { presence: 'completed', task, completedAt: nullableInstant(result.value.completed_at) ?? null } };
  }
  return { ok: true, value: { presence: 'active', task } };
}

export async function getActiveTodoistTask(client: TodoistClient, taskId: string): Promise<TodoistResult<TodoistTask | null>> {
  const result = await fetchTodoistTask(client, taskId);
  if (!result.ok) return result;
  return { ok: true, value: result.value.presence === 'active' ? result.value.task : null };
}

export async function listCompletedTodoistTasks(
  client: TodoistClient,
  input: { since: Date; until: Date; projectId?: string },
): Promise<TodoistResult<CompletedTodoistTask[]>> {
  const instant = (value: Date) => value.toISOString().replace(/\.\d{3}Z$/, 'Z');
  return collect(client, '/tasks/completed/by_completion_date', parseCompleted, {
    since: instant(input.since),
    until: instant(input.until),
    ...(input.projectId ? { project_id: input.projectId } : {}),
  }, 'items');
}

// close and reopen answer 204 with no body, so callers must read the task back
export async function setTodoistTaskCompletion(
  client: TodoistClient,
  taskId: string,
  state: 'open' | 'completed',
): Promise<TodoistResult<null>> {
  const result = await request(client, WRITE, `/tasks/${encodeURIComponent(taskId)}/${state === 'completed' ? 'close' : 'reopen'}`);
  if (!result.ok) return result;
  try { await result.value.body?.cancel(); } catch {}
  return { ok: true, value: null };
}

export async function verifyTodoistToken(client: TodoistClient): Promise<TodoistResult<string>> {
  const user = await getJson(client, '/user');
  if (!user.ok) return user;
  return isRecord(user.value) && isId(user.value.id) ? { ok: true, value: user.value.id } : { ok: false, failure: 'invalid-response' };
}

export async function listTodoistProjects(client: TodoistClient): Promise<TodoistResult<TodoistProject[]>> {
  return collect(client, '/projects', parseProject);
}

export async function listActiveTodoistTasks(client: TodoistClient, projectId?: string): Promise<TodoistResult<TodoistTask[]>> {
  const tasks = await collect(client, '/tasks', activeTask, projectId ? { project_id: projectId } : {});
  return tasks.ok ? { ok: true, value: tasks.value.filter((task): task is TodoistTask => task !== 'skip') } : tasks;
}

// REST creates have no idempotency key, so an unknown outcome is settled by finding this nonce before any retry
export const nonceLine = (nonce: string) => `Fox-Focus-ID: ${nonce}`;

export async function createTodoistTask(client: TodoistClient, input: {
  content: string; description: string; projectId: string; dueOn: string | null;
}): Promise<TodoistResult<TodoistTask>> {
  const response = await request(client, WRITE, '/tasks', {}, {
    content: input.content, description: input.description, project_id: input.projectId,
    ...(input.dueOn ? { due_date: input.dueOn } : {}),
  });
  if (!response.ok) return response;
  try {
    const task = parseTodoistTask(await response.value.json());
    return task ? { ok: true, value: task } : { ok: false, failure: 'invalid-response' };
  } catch {
    return { ok: false, failure: 'invalid-response' };
  }
}

// Todoist never runs a successful command UUID twice and remembers it for at least 14 days,
// so resending the same command returns the first task's ID instead of adding another
export async function addTodoistTaskOnce(client: TodoistClient, input: {
  commandId: string; tempId: string; content: string; description: string; projectId: string; dueOn: string | null;
}): Promise<TodoistResult<string>> {
  const response = await request(client, WRITE, '/sync', {}, new URLSearchParams({
    commands: JSON.stringify([{
      type: 'item_add', uuid: input.commandId, temp_id: input.tempId,
      args: {
        content: input.content, description: input.description, project_id: input.projectId,
        ...(input.dueOn ? { due: { date: input.dueOn } } : {}),
      },
    }]),
  }));
  if (!response.ok) return response;
  let body: unknown;
  try { body = await response.value.json(); } catch { return { ok: false, failure: 'invalid-response' }; }
  if (!isRecord(body) || !isRecord(body.sync_status)) return { ok: false, failure: 'invalid-response' };
  const status = body.sync_status[input.commandId];
  if (isRecord(status)) {
    return { ok: false, failure: 'remote-error', ...(typeof status.http_code === 'number' ? { status: status.http_code } : {}) };
  }
  const id = isRecord(body.temp_id_mapping) ? body.temp_id_mapping[input.tempId] : null;
  return status === 'ok' && isId(id) ? { ok: true, value: id } : { ok: false, failure: 'invalid-response' };
}

export async function createTodoistProject(client: TodoistClient, name: string): Promise<TodoistResult<TodoistProject>> {
  const response = await request(client, WRITE, '/projects', {}, { name });
  if (!response.ok) return response;
  try {
    const project = parseProject(await response.value.json());
    return project ? { ok: true, value: project } : { ok: false, failure: 'invalid-response' };
  } catch {
    return { ok: false, failure: 'invalid-response' };
  }
}
