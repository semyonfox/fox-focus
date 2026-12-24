import type Anthropic from '@anthropic-ai/sdk';
import { captureException, reportFailure } from './sentry.ts';
import { addCalendarDays, dublinDateKey } from '../src/calendar-time.ts';
import { isRecord } from '../src/model.ts';
import type { AssistantId, Job, JobPrompt, ThreadEntry } from '../src/row-model.ts';
import { isRoutineMirror } from '../src/work-threads.ts';
import { blocks, toMessageParams } from './agent-transcript.ts';
import type { JobMessageRow } from './row-store.ts';
import type { Store } from './store.ts';
import { errorFields, log } from './log.ts';

type BetaToolResultBlockParam = Anthropic.Beta.Messages.BetaToolResultBlockParam;
type BetaTool = Anthropic.Beta.Messages.BetaTool;
type MessageCreateParams = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;

const AGENT_MODEL = 'claude-opus-5-5';
const AGENT_LEASE_MS = 10 * 60_000;
const AGENT_POLL_MS = 30_000;
const MAX_MODEL_CALLS_PER_RUN = 10;
const SPEND_WINDOW_MS = 24 * 60 * 60_000;

export type AgentModelResponse = {
  content: unknown[];
  stop_reason: string | null;
  model: string;
  usage: object;
};

type AgentModelClient = {
  create: (params: MessageCreateParams) => Promise<AgentModelResponse>;
};

type AgentStore = Pick<Store,
  'claimNextAgentJob' | 'appendAgentMessage' | 'finishAgentRun' | 'listJobMessages' | 'listAgentUsageSince' |
  'readContext' | 'getTask' | 'getInboxItem'>;

export const ASK_USER = 'ask_user';
export const GET_CONTEXT = 'get_context';
export const SETTLE_THREAD = 'settle_thread';

// the tool list must stay stable: a suspended thread resumes against the same tools
const AGENT_TOOLS: BetaTool[] = [
  {
    name: GET_CONTEXT,
    description: "Read Semyon's open tasks (up to 60, earliest date first, with the full count in openTaskTotal), the next seven days of calendar, Inbox items that need him, the current Dublin date and time, and anything linked to this thread. Read only.",
    strict: true,
    input_schema: { type: 'object', properties: {}, required: [], additionalProperties: false },
  },
  {
    name: ASK_USER,
    description: 'Ask Semyon one question when you need a decision or information only he has. Give 2 to 4 short options. He can also reply in his own words. The thread pauses until he answers.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'One short question.' },
        options: { type: 'array', items: { type: 'string' }, description: '2 to 4 short answer options.' },
      },
      required: ['question', 'options'],
      additionalProperties: false,
    },
  },
  {
    name: SETTLE_THREAD,
    description: "Mark this thread as done. Only call this when Semyon says the thread is finished, for example \"we're done\".",
    strict: true,
    input_schema: { type: 'object', properties: {}, required: [], additionalProperties: false },
  },
];

const SYSTEM_PROMPT = [
  'You are Fox, an assistant inside Fox Focus, the private life manager of Semyon, a computer science student in Galway.',
  'Each conversation is a thread in his Inbox. Be brief, plain and practical. Write in British English.',
  `Call ${GET_CONTEXT} when the request involves his tasks, calendar, Inbox or today's date. Dates and times are in Europe/Dublin.`,
  'You cannot change anything outside this conversation. You cannot create or complete tasks, send email, or edit calendars. Say exactly what Semyon should do, or what he could approve, instead.',
  'Work things out yourself. Pick sensible defaults and state what you assumed in one short line instead of asking.',
  `Only call ${ASK_USER} when you cannot continue without information only Semyon has, or when the choice would materially change the result. Never ask to confirm something you could just do. Give one short question and 2 to 4 options, never a question in plain text.`,
  `When Semyon says the thread is finished, call ${SETTLE_THREAD}.`,
  'When the request is done, reply with the answer itself. Keep it short.',
].join('\n');

// rough per-million-token prices; unknown models (such as a refusal fallback) use the higher rate
const PRICES: Record<string, { input: number; output: number; cacheWrite: number; cacheRead: number }> = {
  [AGENT_MODEL]: { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
};
const DEFAULT_PRICE = { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 };

function tokenCount(usage: Record<string, unknown>, key: string): number {
  const value = usage[key];
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

export function usageCostUsd(model: string | null, usage: Record<string, unknown>): number {
  const price = (model && PRICES[model]) || DEFAULT_PRICE;
  return (tokenCount(usage, 'input_tokens') * price.input +
    tokenCount(usage, 'output_tokens') * price.output +
    tokenCount(usage, 'cache_creation_input_tokens') * price.cacheWrite +
    tokenCount(usage, 'cache_read_input_tokens') * price.cacheRead) / 1_000_000;
}

function toolUses(message: JobMessageRow): Array<{ id: string; name: string; input: unknown }> {
  return blocks(message).flatMap(block =>
    block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string'
      ? [{ id: block.id, name: block.name, input: block.input }]
      : []);
}

function textOf(message: JobMessageRow): string {
  return blocks(message).flatMap(block => block.type === 'text' && typeof block.text === 'string' ? [block.text] : [])
    .join('\n\n').trim();
}

function parseAskInput(toolUseId: string, input: unknown): JobPrompt | null {
  if (!isRecord(input) || typeof input.question !== 'string' || !Array.isArray(input.options)) return null;
  const question = input.question.trim();
  const options = input.options.flatMap(option => typeof option === 'string' && option.trim() ? [option.trim().replace(/\s+/g, ' ')] : []);
  if (!question || question.length > 1_000 || options.length < 2 || options.length > 4 || options.some(option => option.length > 120)) {
    return null;
  }
  return { kind: 'choice', toolUseId, question, options };
}

function summariseContext(store: AgentStore, job: Job, now: Date): Record<string, unknown> {
  const today = dublinDateKey(now);
  const context = store.readContext(today, addCalendarDays(today, 7), now.toISOString());
  const open = context.tasks.filter(entry => entry.task.observed?.status !== 'completed' && entry.task.unavailableAt === null);
  // earliest date first, so the cut drops undated tasks before anything due
  const firstDate = ({ task, plan }: (typeof open)[number]) => [
    task.observed?.doOn, plan.deadlineOn, plan.plannedOn, plan.plannedAt ? dublinDateKey(new Date(plan.plannedAt)) : null,
  ].filter(date => typeof date === 'string').sort()[0] ?? '9999-12-31';
  const openTasks = open
    .map(entry => ({ entry, date: firstDate(entry) }))
    .sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0)
    .slice(0, 60)
    .map(({ entry }) => entry)
    .map(entry => ({
      title: entry.task.observed?.title ?? 'Untitled task',
      area: entry.area,
      doOn: entry.task.observed?.doOn ?? null,
      deadline: entry.plan.deadlineOn,
      plannedOn: entry.plan.plannedOn,
      plannedAt: entry.plan.plannedAt,
      waiting: entry.plan.waiting,
    }));
  const calendar = context.calendar.slice(0, 40).map(event => ({
    title: event.title,
    startsAt: event.startsAt ?? null,
    endsAt: event.endsAt ?? null,
    startsOn: event.startsOn ?? null,
  }));
  const inbox = context.inbox
    .filter(entry => entry.item.state === 'open' && !isRoutineMirror(entry.item))
    .slice(0, 20)
    .map(entry => ({ title: entry.item.title, summary: entry.item.summary.slice(0, 300) }));
  const linkedTask = job.taskId ? store.getTask(job.taskId) : null;
  const linkedInbox = job.inboxId ? store.getInboxItem(job.inboxId) : null;
  return {
    now: new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Dublin', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit',
    }).format(now),
    timeZone: 'Europe/Dublin',
    linked: {
      task: linkedTask?.observed?.title ?? null,
      inbox: linkedInbox ? { title: linkedInbox.title, summary: linkedInbox.summary.slice(0, 1_000) } : null,
    },
    openTaskTotal: open.length,
    openTasks,
    calendar,
    inbox,
  };
}

type AgentWorkerOptions = {
  assistant?: AssistantId;
  model?: string;
  maxConcurrent?: number;
  dailyBudgetUsd?: number;
  now?: () => Date;
  leaseMilliseconds?: number;
  pollMilliseconds?: number;
  onError?: (error: unknown) => void;
};

export function createAgentWorker(store: AgentStore, client: AgentModelClient, options: AgentWorkerOptions = {}) {
  const assistant = options.assistant ?? 'fox';
  const model = options.model ?? AGENT_MODEL;
  const maxConcurrent = Math.max(1, options.maxConcurrent ?? 3);
  const dailyBudgetUsd = options.dailyBudgetUsd ?? 5;
  const now = options.now ?? (() => new Date());
  const leaseMilliseconds = options.leaseMilliseconds ?? AGENT_LEASE_MS;
  const pollMilliseconds = options.pollMilliseconds ?? AGENT_POLL_MS;
  const onError = options.onError ?? ((error: unknown) => reportFailure('agent worker failed', error));
  const running = new Set<Promise<void>>();
  let timer: ReturnType<typeof setInterval> | null = null;

  function spentUsd(at: Date): number {
    const since = new Date(at.getTime() - SPEND_WINDOW_MS).toISOString();
    return store.listAgentUsageSince(since).reduce((sum, row) => sum + usageCostUsd(row.model, row.usage), 0);
  }

  function append(jobId: string, claimId: string, message: Parameters<AgentStore['appendAgentMessage']>[2]): JobMessageRow | null {
    return store.appendAgentMessage(jobId, claimId, message, now().toISOString(), leaseMilliseconds);
  }

  async function run(job: Job, claimId: string): Promise<void> {
    let calls = 0;
    const started = performance.now();
    // prompts, replies, usage and task text stay out of run diagnostics
    function finish(end: Parameters<AgentStore['finishAgentRun']>[2], reason?: string): void {
      store.finishAgentRun(job.id, claimId, end, now().toISOString());
      ended(end.kind, reason);
    }
    function ended(outcome: string, reason?: string): void {
      log(outcome === 'failed' || outcome === 'lost_claim' ? 'warn' : 'info', 'agent run finished', {
        job_id: job.id,
        assistant,
        outcome,
        reason,
        model_calls: calls,
        duration_ms: Math.round(performance.now() - started),
      });
    }
    function toolCall(tool: string, outcome: 'ok' | 'invalid_input' | 'unknown_tool'): void {
      log(outcome === 'ok' ? 'info' : 'warn', 'agent tool call', { job_id: job.id, assistant, tool, outcome });
    }
    for (;;) {
      const messages = store.listJobMessages(job.id);
      const last = messages.at(-1);
      if (!last) {
        finish({ kind: 'failed', note: 'This thread has no message to work on.' }, 'no_message');
        return;
      }
      // an answer already given stays complete, even if a later reply could not continue from it
      if (last.role === 'assistant' && !blocks(last).some(block => block.type === 'tool_use')) {
        finish({ kind: 'complete' });
        return;
      }
      let replay: MessageCreateParams['messages'];
      try {
        replay = toMessageParams(messages);
      } catch (error) {
        captureException(error, { tags: { job_id: job.id, assistant } });
        finish({ kind: 'failed', note: 'A saved message in this thread is damaged, so Fox cannot continue it. Start a new thread.' }, 'invalid_transcript');
        return;
      }
      if (last.role === 'assistant') {
        const uses = toolUses(last);
        const results: BetaToolResultBlockParam[] = [];
        for (const use of uses) {
          if (use.name === ASK_USER) {
            const prompt = parseAskInput(use.id, use.input);
            toolCall(use.name, prompt ? 'ok' : 'invalid_input');
            if (prompt) {
              finish({ kind: 'ask', prompt });
              return;
            }
            results.push({ type: 'tool_result', tool_use_id: use.id, is_error: true, content: 'Ask one short question with 2 to 4 short options.' });
          } else if (use.name === SETTLE_THREAD) {
            toolCall(use.name, 'ok');
            if (!append(job.id, claimId, { role: 'user', content: [{ type: 'tool_result', tool_use_id: use.id, content: 'Settled.' }], usage: null, model: null })) return ended('lost_claim');
            finish({ kind: 'settle' });
            return;
          } else if (use.name === GET_CONTEXT) {
            toolCall(use.name, 'ok');
            results.push({ type: 'tool_result', tool_use_id: use.id, content: JSON.stringify(summariseContext(store, job, now())) });
          } else {
            toolCall(use.name.slice(0, 64), 'unknown_tool');
            results.push({ type: 'tool_result', tool_use_id: use.id, is_error: true, content: `Unknown tool ${use.name}.` });
          }
        }
        if (!append(job.id, claimId, { role: 'user', content: results, usage: null, model: null })) return ended('lost_claim');
        continue;
      }
      if (calls >= MAX_MODEL_CALLS_PER_RUN) {
        finish({ kind: 'failed', note: `Stopped after ${MAX_MODEL_CALLS_PER_RUN} steps. Reply to let it continue.` }, 'step_limit');
        return;
      }
      if (spentUsd(now()) >= dailyBudgetUsd) {
        finish({ kind: 'failed', note: `The ${dailyBudgetUsd.toFixed(2)} USD spend cap for the last 24 hours is used up. Reply later to try again.` }, 'budget');
        return;
      }
      let response: AgentModelResponse;
      try {
        response = await client.create({
          model,
          max_tokens: 16_000,
          system: SYSTEM_PROMPT,
          tools: AGENT_TOOLS,
          tool_choice: { type: 'auto', disable_parallel_tool_use: true },
          messages: replay,
          cache_control: { type: 'ephemeral' },
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
        });
      } catch (error) {
        captureException(error, { tags: { job_id: job.id, assistant } });
        log('error', 'agent model request failed', { job_id: job.id, assistant, ...errorFields(error) });
        finish({ kind: 'failed', note: 'The model request failed. Reply to try again.' }, 'model_error');
        return;
      }
      calls += 1;
      const usage = JSON.parse(JSON.stringify(response.usage)) as Record<string, unknown>;
      const content = JSON.parse(JSON.stringify(response.content)) as unknown[];
      if (!append(job.id, claimId, { role: 'assistant', content, usage, model: response.model })) return ended('lost_claim');
      if (response.stop_reason === 'refusal') {
        finish({ kind: 'failed', note: 'The model declined this request.' }, 'refusal');
        return;
      }
      if (response.stop_reason === 'max_tokens' || response.stop_reason === 'model_context_window_exceeded') {
        finish({ kind: 'failed', note: 'The reply ran out of room. Reply with a narrower request.' }, response.stop_reason);
        return;
      }
    }
  }

  function kick(): void {
    while (running.size < maxConcurrent) {
      const claim = store.claimNextAgentJob(assistant, now().toISOString(), leaseMilliseconds);
      if (!claim) return;
      const work = run(claim.job, claim.claimId).catch(onError).finally(() => {
        running.delete(work);
        kick();
      });
      running.add(work);
    }
  }

  async function runUntilIdle(): Promise<void> {
    kick();
    while (running.size) await Promise.race(running);
  }

  function start(): void {
    if (timer) return;
    timer = setInterval(() => kick(), pollMilliseconds);
    timer.unref();
    kick();
  }

  function stop(): void {
    if (timer) clearInterval(timer);
    timer = null;
  }

  function settled(): Promise<void> {
    return running.size === 0 ? Promise.resolve() : Promise.allSettled(running).then(() => undefined);
  }

  return { kick, runUntilIdle, start, stop, settled };
}

export type AgentWorker = ReturnType<typeof createAgentWorker>;

// expose only thread entries to clients. Tool plumbing and model thinking stay server-side
export function threadEntries(messages: JobMessageRow[]): ThreadEntry[] {
  const askIds = new Set<string>();
  const entries: ThreadEntry[] = [];
  for (const message of messages) {
    if (message.role === 'assistant') {
      const text = textOf(message);
      if (text) entries.push({ seq: message.seq, role: 'assistant', kind: 'message', text, options: [], url: null, at: message.at });
      for (const use of toolUses(message)) {
        if (use.name === ASK_USER) {
          const prompt = parseAskInput(use.id, use.input);
          if (!prompt) continue;
          askIds.add(use.id);
          entries.push({ seq: message.seq, role: 'assistant', kind: 'question', text: prompt.question, options: prompt.options, url: null, at: message.at });
        } else if (use.name === GET_CONTEXT) {
          entries.push({ seq: message.seq, role: 'assistant', kind: 'activity', text: 'Checked your tasks, calendar and Inbox', options: [], url: null, at: message.at });
        } else if (use.name === SETTLE_THREAD) {
          entries.push({ seq: message.seq, role: 'assistant', kind: 'activity', text: 'Settled the thread', options: [], url: null, at: message.at });
        }
      }
      continue;
    }
    for (const block of blocks(message)) {
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        entries.push({ seq: message.seq, role: 'owner', kind: 'message', text: block.text, options: [], url: null, at: message.at });
      } else if (block.type === 'tool_result' && typeof block.tool_use_id === 'string' && askIds.has(block.tool_use_id) &&
        typeof block.content === 'string') {
        entries.push({ seq: message.seq, role: 'owner', kind: 'answer', text: block.content, options: [], url: null, at: message.at });
      }
    }
  }
  return entries;
}
