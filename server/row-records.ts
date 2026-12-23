import {
  isAssistantId,
  isBriefingRow,
  isJobPrompt,
  isReplyEnvelope,
  isUtcInstant,
  type AssistantId,
  type BriefingRow,
  type DraftRevision,
  type InboxItemRow,
  type InboxOutcome,
  type InboxState,
  type Job,
  type JobPrompt,
  type JobResultKind,
  type JobUpdate,
  type ReminderRow,
  type TaskPlanRow,
  type TaskRow,
} from '../src/row-model.ts';
import { isPositiveInteger } from './row-action-records.ts';
import { jsonRecord, numberOrNull, stringOrNull } from './sql-values.ts';

export function jsonRecordValue(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function taskSnapshot(row: TaskRow): Record<string, unknown> {
  return row as unknown as Record<string, unknown>;
}

export function planSnapshot(row: TaskPlanRow): Record<string, unknown> {
  return row as unknown as Record<string, unknown>;
}

export function inboxSnapshot(row: InboxItemRow): Record<string, unknown> {
  return row as unknown as Record<string, unknown>;
}

export function reminderSnapshot(row: ReminderRow): Record<string, unknown> {
  return row as unknown as Record<string, unknown>;
}

export function briefingSnapshot(row: BriefingRow): Record<string, unknown> {
  return row as unknown as Record<string, unknown>;
}

export function draftSnapshot(row: DraftRevision): Record<string, unknown> {
  return row as unknown as Record<string, unknown>;
}

export function jobSnapshot(row: Job): Record<string, unknown> {
  return row as unknown as Record<string, unknown>;
}

export function taskRowFromSql(row: Record<string, unknown>): TaskRow | null {
  if (
    typeof row.id !== 'string' || typeof row.version !== 'number' ||
    typeof row.binding_kind !== 'string' || typeof row.intent_version !== 'number' ||
    typeof row.created_at !== 'string' || typeof row.updated_at !== 'string'
  ) return null;
  const binding = (row.binding_kind === 'google' || row.binding_kind === 'todoist') && typeof row.account_id === 'string' &&
      typeof row.list_id === 'string' && typeof row.external_id === 'string'
    ? { kind: row.binding_kind === 'google' ? 'google' as const : 'todoist' as const, ref: { accountId: row.account_id, listId: row.list_id, externalId: row.external_id } }
    : row.binding_kind === 'pending' && typeof row.account_id === 'string' &&
        typeof row.list_id === 'string' && typeof row.create_action_id === 'string'
      ? { kind: 'pending' as const, destination: { accountId: row.account_id, listId: row.list_id }, createActionId: row.create_action_id }
      : row.binding_kind === 'legacy'
        ? { kind: 'legacy' as const, source: jsonRecord(row.legacy_source_json) ?? {} }
        : null;
  if (!binding) return null;
  const observed: TaskRow['observed'] = row.observed_at === null
    ? null
    : typeof row.title === 'string' && typeof row.status === 'string' &&
        (row.status === 'open' || row.status === 'completed') && typeof row.observed_at === 'string'
      ? {
          title: row.title,
          notes: stringOrNull(row.notes),
          status: row.status === 'open' ? 'open' : 'completed',
          completedAt: stringOrNull(row.completed_at),
          doOn: stringOrNull(row.do_on),
          parentId: stringOrNull(row.parent_id),
          position: stringOrNull(row.position),
          sourceUrl: stringOrNull(row.source_url),
          etag: stringOrNull(row.etag),
          observedAt: row.observed_at,
          completionWritable: row.completion_writable === 1,
        }
      : null;
  if (row.observed_at !== null && !observed) return null;
  return {
    id: row.id,
    version: row.version,
    binding,
    observed,
    unavailableAt: stringOrNull(row.unavailable_at),
    intentVersion: row.intent_version,
    originInboxId: stringOrNull(row.origin_inbox_id),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function taskPlanFromSql(row: Record<string, unknown>): TaskPlanRow | null {
  if (
    typeof row.task_id !== 'string' || typeof row.version !== 'number' ||
    !['low', 'medium', 'high'].includes(String(row.priority)) ||
    typeof row.created_at !== 'string' || typeof row.updated_at !== 'string'
  ) return null;
  return {
    taskId: row.task_id,
    version: row.version,
    priority: row.priority as TaskPlanRow['priority'],
    waiting: row.waiting === 1,
    deadlineOn: stringOrNull(row.deadline_on),
    plannedOn: stringOrNull(row.planned_on),
    plannedAt: stringOrNull(row.planned_at),
    estimateMinutes: numberOrNull(row.estimate_minutes),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function inboxRowFromSql(row: Record<string, unknown>): InboxItemRow | null {
  if (
    typeof row.id !== 'string' || typeof row.version !== 'number' ||
    typeof row.source_kind !== 'string' || typeof row.title !== 'string' ||
    typeof row.summary !== 'string' || !['open', 'waiting', 'resolved'].includes(String(row.state)) ||
    typeof row.created_at !== 'string' || typeof row.updated_at !== 'string'
  ) return null;
  const source = row.source_kind === 'email' && typeof row.account_id === 'string' &&
      typeof row.message_id === 'string' && typeof row.thread_id === 'string'
    ? { kind: 'email' as const, accountId: row.account_id, messageId: row.message_id, threadId: row.thread_id }
    : row.source_kind === 'hermes' && typeof row.source_reference === 'string'
      ? { kind: 'hermes' as const, reference: row.source_reference }
      : row.source_kind === 'capture' && typeof row.source_reference === 'string'
        ? { kind: 'capture' as const, reference: row.source_reference }
        : null;
  if (!source) return null;
  const outcome = row.outcome === null ? null : ['sent', 'task', 'dismissed', 'noise', 'read'].includes(String(row.outcome))
    ? row.outcome as InboxOutcome
    : undefined;
  if (outcome === undefined) return null;
  return {
    id: row.id,
    version: row.version,
    source,
    title: row.title,
    summary: row.summary,
    state: row.state as InboxState,
    outcome,
    taskId: stringOrNull(row.task_id),
    currentDraftId: stringOrNull(row.current_draft_id),
    likelyNoise: row.likely_noise === 1,
    snoozedUntil: stringOrNull(row.snoozed_until),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function draftFromSql(row: Record<string, unknown>): DraftRevision | null {
  if (
    typeof row.id !== 'string' || typeof row.inbox_id !== 'string' || !isPositiveInteger(row.revision) ||
    (row.author !== 'owner' && row.author !== 'hermes') || !isUtcInstant(row.created_at)
  ) return null;
  const reply = jsonRecord(row.reply_json);
  if (!isReplyEnvelope(reply)) return null;
  return {
    id: row.id,
    inboxId: row.inbox_id,
    revision: row.revision,
    author: row.author,
    reply,
    createdAt: row.created_at,
  };
}

export function jobFromSql(row: Record<string, unknown>): Job | null {
  if (
    typeof row.id !== 'string' || typeof row.version !== 'number' ||
    typeof row.title !== 'string' || typeof row.instruction !== 'string' ||
    !['queued', 'working', 'needs_you', 'review', 'settled'].includes(String(row.state)) ||
    typeof row.created_at !== 'string' || typeof row.updated_at !== 'string'
  ) return null;
  const outcome = row.outcome === null
    ? null
    : row.outcome === 'accepted' || row.outcome === 'dropped'
      ? row.outcome
      : undefined;
  if (outcome === undefined) return null;
  const assistant: AssistantId = row.assistant === undefined || row.assistant === null ? 'hermes'
    : isAssistantId(row.assistant) ? row.assistant : 'hermes';
  const promptValue = jsonRecord(row.prompt_json);
  const prompt: JobPrompt | null = promptValue && isJobPrompt(promptValue) ? promptValue : null;
  const resultKind: JobResultKind | null = row.result_kind === 'complete' || row.result_kind === 'failed'
    ? row.result_kind
    : null;
  return {
    id: row.id,
    version: row.version,
    title: row.title,
    instruction: row.instruction,
    taskId: stringOrNull(row.task_id),
    inboxId: stringOrNull(row.inbox_id),
    assistant,
    state: row.state as Job['state'],
    outcome,
    question: stringOrNull(row.question),
    prompt,
    resultKind,
    resultNote: stringOrNull(row.result_note),
    claimId: stringOrNull(row.claim_id),
    leaseUntil: stringOrNull(row.lease_until),
    snoozedUntil: stringOrNull(row.snoozed_until),
    snoozedAt: stringOrNull(row.snoozed_at),
    attentionAt: stringOrNull(row.attention_at),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export type JobMessageRow = {
  seq: number;
  jobId: string;
  role: 'user' | 'assistant';
  content: unknown[];
  usage: Record<string, unknown> | null;
  model: string | null;
  at: string;
};

export function jobMessageFromSql(row: Record<string, unknown>): JobMessageRow | null {
  if (typeof row.seq !== 'number' || typeof row.job_id !== 'string' ||
    (row.role !== 'user' && row.role !== 'assistant') || typeof row.content_json !== 'string' ||
    typeof row.at !== 'string') return null;
  let content: unknown;
  try { content = JSON.parse(row.content_json); } catch { return null; }
  if (!Array.isArray(content)) return null;
  return {
    seq: row.seq,
    jobId: row.job_id,
    role: row.role,
    content,
    usage: jsonRecord(row.usage_json),
    model: stringOrNull(row.model),
    at: row.at,
  };
}

// one line for the 280 character question column; the full prompt lives in prompt_json
export function questionSummary(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= 280 ? line : `${line.slice(0, 279)}…`;
}

export function jobUpdateFromSql(row: Record<string, unknown>): JobUpdate | null {
  if (
    typeof row.seq !== 'number' || typeof row.job_id !== 'string' ||
    (row.author !== 'hermes' && row.author !== 'owner') ||
    !['progress', 'question', 'answer', 'result', 'sent_back', 'settled'].includes(String(row.kind)) ||
    typeof row.text !== 'string' || typeof row.at !== 'string'
  ) return null;
  return {
    seq: row.seq,
    jobId: row.job_id,
    author: row.author,
    kind: row.kind as JobUpdate['kind'],
    text: row.text,
    url: stringOrNull(row.url),
    at: row.at,
  };
}

export function reminderFromSql(row: Record<string, unknown>): ReminderRow | null {
  if (
    typeof row.id !== 'string' || typeof row.version !== 'number' ||
    (row.target_kind !== 'task' && row.target_kind !== 'local-event') ||
    typeof row.target_id !== 'string' || typeof row.fire_at !== 'string' ||
    !['scheduled', 'fired', 'cancelled'].includes(String(row.state)) ||
    typeof row.created_at !== 'string' || typeof row.updated_at !== 'string'
  ) return null;
  return {
    id: row.id,
    version: row.version,
    target: { kind: row.target_kind, id: row.target_id },
    fireAt: row.fire_at,
    state: row.state as ReminderRow['state'],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function briefingFromSql(row: Record<string, unknown>): BriefingRow | null {
  if (typeof row.entries_json !== 'string') return null;
  let entries: unknown;
  try { entries = JSON.parse(row.entries_json); } catch { return null; }
  const briefing = {
    day: row.day,
    version: row.version,
    entries,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  return isBriefingRow(briefing) ? briefing : null;
}
