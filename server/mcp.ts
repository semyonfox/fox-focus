import { randomUUID } from 'node:crypto';
import { dublinDateKey } from '../src/calendar-time.ts';
import { isRecord } from '../src/model.ts';
import { JOB_MESSAGE_LIMIT, isUtcInstant, type AssistantId, type Job } from '../src/row-model.ts';
import { buildWorkThreads, hermesThreadEntries, latestSendActions, type WorkThread } from '../src/work-threads.ts';
import { threadEntries } from './agent-worker.ts';
import { readBoards, searchBoards } from './boards.ts';
import type { Store } from './store.ts';

// keep MCP stateless and tools-only. Streamable HTTP returns JSON here without opening an SSE stream
// ADR-0004
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const todayLabel = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Dublin', dateStyle: 'full', timeStyle: 'short' });

type McpStore = Pick<Store,
  'listInboxItems' | 'listJobs' | 'listActions' | 'listJobUpdates' | 'getDraft' | 'listJobMessages' | 'getJob' |
  'getInboxItem' | 'createJob' | 'answerJob' | 'sendBackJob' | 'settleJob' | 'snoozeJob' | 'updateInboxDecision' | 'readContext' |
  'dbStamp' | 'todoist' | 'linear'>;

type McpOptions = {
  now: () => Date;
  foxAvailable: boolean;
  kickFox: () => void;
};

type Tool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
};

const keyProperty = { type: 'string', description: 'Thread key from list_threads, such as "job:..." or "inbox:...".' };

const MCP_TOOLS: Tool[] = [
  {
    name: 'today', readOnly: true,
    description: "Semyon's day: Dublin date and time, today's calendar, tasks due or planned today, and threads waiting on him.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'list_tasks', readOnly: true,
    description: 'Open Google and Todoist tasks with their local plan. Filter "open" (default), "today", "overdue" or "all".',
    inputSchema: { type: 'object', properties: { filter: { type: 'string', enum: ['open', 'today', 'overdue', 'all'] } }, additionalProperties: false },
  },
  {
    name: 'list_boards', readOnly: true,
    description: 'Todoist projects by section and assigned Linear issues by workflow state, as kanban boards with due dates, priority (1 most urgent), labels and Linear links.',
    inputSchema: { type: 'object', properties: { source: { type: 'string', enum: ['todoist', 'linear'] } }, additionalProperties: false },
  },
  {
    name: 'search_tasks', readOnly: true,
    description: 'Find open work by title, Linear identifier or label across Todoist, Linear and Google tasks. Each result names its source.',
    inputSchema: { type: 'object', properties: { query: { type: 'string', minLength: 1 } }, required: ['query'], additionalProperties: false },
  },
  {
    name: 'list_threads', readOnly: true,
    description: 'Inbox threads: requests to Fox or Hermes and email decisions. Active threads by default, or "all" to include snoozed and settled.',
    inputSchema: { type: 'object', properties: { include: { type: 'string', enum: ['active', 'all'] } }, additionalProperties: false },
  },
  {
    name: 'read_thread', readOnly: true,
    description: "One thread's conversation, or an email item's summary and current reply draft.",
    inputSchema: { type: 'object', properties: { key: keyProperty }, required: ['key'], additionalProperties: false },
  },
  {
    name: 'start_thread', readOnly: false,
    description: 'Start a new thread with Fox (default, read-only Claude assistant) or Hermes. Returns the new thread key.',
    inputSchema: {
      type: 'object',
      properties: { request: { type: 'string', description: 'What the assistant should do.' }, assistant: { type: 'string', enum: ['fox', 'hermes'] } },
      required: ['request'], additionalProperties: false,
    },
  },
  {
    name: 'reply', readOnly: false,
    description: 'Answer a thread that is waiting on Semyon, or reply to a completed or settled thread to send it back to work.',
    inputSchema: { type: 'object', properties: { key: keyProperty, text: { type: 'string' } }, required: ['key', 'text'], additionalProperties: false },
  },
  {
    name: 'settle', readOnly: false,
    description: 'Mark a thread done and dealt with. Never completes a Google task or sends anything.',
    inputSchema: { type: 'object', properties: { key: keyProperty }, required: ['key'], additionalProperties: false },
  },
  {
    name: 'dismiss', readOnly: false,
    description: 'Dismiss an email item as not interesting, or drop a completed request.',
    inputSchema: { type: 'object', properties: { key: keyProperty }, required: ['key'], additionalProperties: false },
  },
  {
    name: 'snooze', readOnly: false,
    description: 'Hide a thread until a UTC time such as "2026-11-05T09:00:00.000Z", or pass null to wake it now.',
    inputSchema: {
      type: 'object',
      properties: { key: keyProperty, until: { type: ['string', 'null'] } },
      required: ['key', 'until'], additionalProperties: false,
    },
  },
];

class ToolError extends Error {}

function argString(args: Record<string, unknown>, name: string, maximum = JOB_MESSAGE_LIMIT): string {
  const value = args[name];
  if (typeof value !== 'string' || !value.trim()) throw new ToolError(`${name} is required.`);
  if (value.length > maximum) throw new ToolError(`${name} is longer than ${maximum} characters.`);
  return value.trim();
}

function oneLineTitle(text: string): string {
  const line = text.split(/\r?\n/)[0]?.replace(/\s+/g, ' ').trim() ?? '';
  return line.length <= 80 ? line || 'New thread' : `${line.slice(0, 79)}…`;
}

function threadSummary(thread: WorkThread) {
  return {
    key: thread.key,
    title: thread.title,
    assistant: thread.assistant,
    status: thread.status,
    needs_you: thread.attention,
    shelf: thread.shelf,
    source: thread.source,
    created_at: thread.createdAt,
    updated_at: thread.updatedAt,
  };
}

export function createMcpHandler(store: McpStore, options: McpOptions) {
  const boardCache = new Map<string, { stamp: string; boards: ReturnType<typeof readBoards> }>();
  let contextCache: { stamp: string; day: string; nextExpiryAt: string | null; value: ReturnType<McpStore['readContext']> } | undefined;
  let threadCache: { stamp: string; from: number; until: number; jobs: Job[]; threads: WorkThread[] } | undefined;

  // threads only change with the database or when a snooze ends, so reuse them until either happens
  function threadState() {
    const stamp = store.dbStamp();
    const now = options.now().getTime();
    if (threadCache && threadCache.stamp === stamp && now >= threadCache.from && now < threadCache.until) return threadCache;
    const inbox = store.listInboxItems();
    const jobs = store.listJobs();
    let from = -Infinity;
    let until = Infinity;
    const snoozes = [...inbox.filter(item => item.state === 'waiting'), ...jobs.filter(job => job.state !== 'settled')];
    for (const { snoozedUntil } of snoozes) {
      const at = snoozedUntil ? Date.parse(snoozedUntil) : NaN;
      if (at > now) until = Math.min(until, at);
      else if (at <= now) from = Math.max(from, at);
    }
    threadCache = { stamp, from, until, jobs, threads: buildWorkThreads(inbox, jobs, latestSendActions(store.listActions()), now) };
    return threadCache;
  }

  function allJobs() {
    return threadState().jobs;
  }

  function allThreads(): WorkThread[] {
    return threadState().threads;
  }

  function cachedContext(day: string, activeAt: string) {
    const stamp = store.dbStamp();
    if (
      contextCache &&
      contextCache.stamp === stamp &&
      contextCache.day === day &&
      (contextCache.nextExpiryAt === null || activeAt < contextCache.nextExpiryAt)
    ) {
      return contextCache.value;
    }
    const value = store.readContext(day, day, activeAt);
    let nextExpiryAt: string | null = null;
    for (const briefing of value.briefings) {
      if (nextExpiryAt === null || briefing.expiresAt < nextExpiryAt) nextExpiryAt = briefing.expiresAt;
    }
    contextCache = { stamp, day, nextExpiryAt, value };
    return value;
  }

  function cachedBoards(source?: 'todoist' | 'linear') {
    const key = source ?? 'all';
    const stamp = store.dbStamp();
    const hit = boardCache.get(key);
    if (hit && hit.stamp === stamp) return hit.boards;
    const boards = readBoards(store, source);
    boardCache.set(key, { stamp, boards });
    return boards;
  }

  function findThread(key: string): WorkThread {
    const thread = allThreads().find(candidate => candidate.key === key);
    if (thread) return thread;
    const job = key.startsWith('job:') ? store.getJob(key.slice('job:'.length)) : null;
    if (job) return buildWorkThreads([], [job], new Map(), options.now().getTime())[0] ?? missing(key);
    return missing(key);
  }

  function missing(key: string): never {
    throw new ToolError(`No thread with key ${key}. Use list_threads.`);
  }

  function projectTasks(context: ReturnType<McpStore['readContext']>, filter: string, today: string) {
    return context.tasks.filter(entry => {
      const open = entry.task.observed?.status !== 'completed' && entry.task.unavailableAt === null;
      if (filter === 'all') return true;
      if (!open) return false;
      const plannedDay = entry.plan.plannedAt ? dublinDateKey(new Date(entry.plan.plannedAt)) : null;
      const dates = [entry.task.observed?.doOn, entry.plan.deadlineOn, entry.plan.plannedOn, plannedDay].filter((value): value is string => typeof value === 'string');
      if (filter === 'today') return dates.some(date => date <= today);
      if (filter === 'overdue') return dates.some(date => date < today);
      return true;
    }).map(entry => ({
      source: entry.task.binding.kind === 'todoist' || entry.task.binding.kind === 'google' ? entry.task.binding.kind : 'fox-focus',
      title: entry.task.observed?.title ?? 'Untitled task',
      area: entry.area,
      status: entry.task.observed?.status ?? 'open',
      do_on: entry.task.observed?.doOn ?? null,
      deadline: entry.plan.deadlineOn,
      planned_on: entry.plan.plannedOn,
      planned_at: entry.plan.plannedAt,
      waiting: entry.plan.waiting,
    }));
  }

  function tasks(filter: string) {
    const now = options.now();
    const today = dublinDateKey(now);
    return projectTasks(cachedContext(today, now.toISOString()), filter, today);
  }

  function jobFor(thread: WorkThread, includeSettled = false): Job | null {
    if (thread.job) return thread.job;
    const item = thread.item;
    if (!item || !includeSettled) return null;
    let chosen: Job | null = null;
    for (const job of allJobs()) {
      if (job.inboxId !== item.id || job.taskId) continue;
      if (!chosen || job.updatedAt > chosen.updatedAt) chosen = job;
    }
    return chosen;
  }

  function callTool(name: string, args: Record<string, unknown>): unknown {
    const at = options.now().toISOString();
    switch (name) {
      case 'today': {
        const now = options.now();
        const today = dublinDateKey(now);
        const context = cachedContext(today, now.toISOString());
        return {
          now: todayLabel.format(now),
          calendar: context.calendar.map(event => ({ title: event.title, starts_at: event.startsAt ?? null, ends_at: event.endsAt ?? null, starts_on: event.startsOn ?? null })),
          tasks: projectTasks(context, 'today', today),
          waiting_on_you: allThreads().filter(thread => thread.attention).map(threadSummary),
        };
      }
      case 'list_tasks':
        return { tasks: tasks(typeof args.filter === 'string' ? args.filter : 'open') };
      case 'list_boards':
        return { boards: cachedBoards(args.source === 'todoist' || args.source === 'linear' ? args.source : undefined) };
      case 'search_tasks': {
        const query = argString(args, 'query', 200);
        const needle = query.toLocaleLowerCase();
        // todoist rows are already on the boards, so only the other sources are searched here
        const others = tasks('open').filter(task => task.source !== 'todoist' && task.title.toLocaleLowerCase().includes(needle));
        return { results: [...searchBoards(cachedBoards(), query), ...others] };
      }
      case 'list_threads': {
        const all = args.include === 'all';
        return { threads: allThreads().filter(thread => all || thread.shelf === 'active').map(threadSummary) };
      }
      case 'read_thread': {
        const thread = findThread(argString(args, 'key', 300));
        const job = jobFor(thread, true);
        const item = thread.item;
        const draft = item?.currentDraftId ? store.getDraft(item.currentDraftId) : null;
        return {
          ...threadSummary(thread),
          waiting_question: job?.prompt ? { question: job.prompt.question, options: job.prompt.options } : job?.question ?? null,
          failure: job?.resultKind === 'failed' ? job.resultNote : null,
          messages: job
            ? (job.assistant === 'hermes'
              ? hermesThreadEntries(job, store.listJobUpdates(job.id))
              : threadEntries(store.listJobMessages(job.id))).map(entry => ({ from: entry.role, kind: entry.kind, text: entry.text, options: entry.options, url: entry.url, at: entry.at }))
            : [],
          email: item ? { title: item.title, summary: item.summary, draft_reply: draft ? draft.reply.bodyText : null } : null,
        };
      }
      case 'start_thread': {
        const request = argString(args, 'request', 2_000);
        const assistant: AssistantId = args.assistant === 'hermes' ? 'hermes' : args.assistant === 'fox' || options.foxAvailable ? 'fox' : 'hermes';
        if (assistant === 'fox' && !options.foxAvailable) throw new ToolError('Fox is not configured on this server.');
        const result = store.createJob({ title: oneLineTitle(request), instruction: request, taskId: null, inboxId: null, ...(assistant === 'fox' ? { assistant } : {}) }, at, `mcp-${randomUUID()}`);
        if (result.outcome !== 'created' && result.outcome !== 'replayed') throw new ToolError('The thread could not be started.');
        if (assistant === 'fox') options.kickFox();
        return { key: `job:${result.job.id}`, assistant, status: 'Queued' };
      }
      case 'reply': {
        const thread = findThread(argString(args, 'key', 300));
        const text = argString(args, 'text');
        const job = jobFor(thread, true);
        if (!job) throw new ToolError('Email items have no conversation. Use settle, dismiss or snooze.');
        const result = job.state === 'needs_you'
          ? store.answerJob(job.id, job.version, text, at)
          : store.sendBackJob(job.id, job.version, text, at);
        if (result.outcome !== 'updated') {
          throw new ToolError(result.outcome === 'invalid_input'
            ? 'Hermes replies must be one line of up to 280 characters.'
            : `The thread is ${job.state} and cannot take a reply right now.`);
        }
        if (job.assistant === 'fox') options.kickFox();
        return { key: thread.key, state: result.job.state };
      }
      case 'settle':
      case 'dismiss': {
        const thread = findThread(argString(args, 'key', 300));
        const job = jobFor(thread);
        if (job) {
          const result = store.settleJob(job.id, job.version, name === 'settle' ? 'accepted' : 'dropped', at);
          if (result.outcome !== 'settled') throw new ToolError('Only a completed or failed thread can be settled. Reply or wait first.');
          return { key: thread.key, state: 'settled' };
        }
        const item = thread.item ? store.getInboxItem(thread.item.id) : null;
        if (!item || item.state === 'resolved') throw new ToolError('This thread is already settled.');
        const updated = store.updateInboxDecision(item.id, item.version, { state: 'resolved', outcome: name === 'settle' ? 'read' : 'dismissed', snoozedUntil: null }, at);
        if (!updated) throw new ToolError('The item changed or is locked by a pending send. Read it again.');
        return { key: thread.key, state: 'settled' };
      }
      case 'snooze': {
        const thread = findThread(argString(args, 'key', 300));
        const until = args.until;
        if (until !== null && !isUtcInstant(until)) throw new ToolError('until must be a UTC time such as 2026-11-05T09:00:00.000Z, or null.');
        const job = jobFor(thread);
        if (job) {
          const result = store.snoozeJob(job.id, job.version, until, at);
          if (result.outcome !== 'updated') throw new ToolError('This thread cannot be snoozed to that time.');
          return { key: thread.key, snoozed_until: until };
        }
        const item = thread.item ? store.getInboxItem(thread.item.id) : null;
        if (!item || item.state === 'resolved') throw new ToolError('This thread is settled.');
        const updated = store.updateInboxDecision(item.id, item.version, until === null
          ? { state: 'open', outcome: null, snoozedUntil: null }
          : { state: 'waiting', outcome: null, snoozedUntil: until }, at);
        if (!updated) throw new ToolError('The item changed, is locked by a pending send, or the time is in the past.');
        return { key: thread.key, snoozed_until: until };
      }
      default:
        throw new ToolError(`Unknown tool ${name}.`);
    }
  }

  function handle(message: unknown): Record<string, unknown> | null {
    if (!isRecord(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } };
    }
    const hasId = typeof message.id === 'string' || typeof message.id === 'number';
    if (!hasId) return null;
    const id = message.id;
    const params = isRecord(message.params) ? message.params : {};
    const result = (value: unknown) => ({ jsonrpc: '2.0', id, result: value });
    switch (message.method) {
      case 'initialize': {
        const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
        return result({
          protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'fox-focus', version: '1.0.0' },
          instructions: "Semyon's Fox Focus: tasks, calendar and an Inbox of threads with Fox and Hermes. Tools only read context or make local Inbox decisions; nothing here writes to Google, Gmail or calendars.",
        });
      }
      case 'ping':
        return result({});
      case 'tools/list':
        return result({
          tools: MCP_TOOLS.map(tool => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
            annotations: { readOnlyHint: tool.readOnly, destructiveHint: false, openWorldHint: false },
          })),
        });
      case 'tools/call': {
        const name = typeof params.name === 'string' ? params.name : '';
        const args = isRecord(params.arguments) ? params.arguments : {};
        try {
          const value = callTool(name, args);
          return result({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value });
        } catch (error) {
          if (error instanceof ToolError) return result({ content: [{ type: 'text', text: error.message }], isError: true });
          throw error;
        }
      }
      default:
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${message.method}` } };
    }
  }

  return { handle };
}
