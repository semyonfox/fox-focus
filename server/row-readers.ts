import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { HermesMirrorSnapshot } from '../src/hermes-model.ts';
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
  type SyncStateRow,
} from '../src/row-model.ts';
import { prepareArrayCached, prepareCached, rollbackOpenTransaction } from './db-perf.ts';

const strOrNull = (value: unknown): string | null => typeof value === 'string' ? value : null;

const FAST_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function isFastUtcInstant(value: unknown): value is string {
  if (typeof value !== 'string' || !FAST_UTC_RE.test(value)) return false;
  const month = (value.charCodeAt(5) - 48) * 10 + (value.charCodeAt(6) - 48);
  const day = (value.charCodeAt(8) - 48) * 10 + (value.charCodeAt(9) - 48);
  const hour = (value.charCodeAt(11) - 48) * 10 + (value.charCodeAt(12) - 48);
  const minute = (value.charCodeAt(14) - 48) * 10 + (value.charCodeAt(15) - 48);
  const second = (value.charCodeAt(17) - 48) * 10 + (value.charCodeAt(18) - 48);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return false;
  if (day > 28) return isUtcInstant(value);
  return true;
}

function jsonObj(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

export function listInboxItemsFast(db: DatabaseSync): InboxItemRow[] {
  const rows = prepareArrayCached(
    db,
    `SELECT id, version, source_kind, account_id, message_id, thread_id, source_reference,
      title, summary, state, outcome, task_id, current_draft_id, likely_noise, snoozed_until, created_at, updated_at
      FROM inbox_items ORDER BY updated_at DESC, id`,
  ).all();
  const out: InboxItemRow[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]!;
    const id = r[0], version = r[1], kind = r[2], title = r[7], summary = r[8], state = r[9];
    const outcomeRaw = r[10], createdAt = r[15], updatedAt = r[16];
    if (
      typeof id !== 'string' || typeof version !== 'number' || typeof kind !== 'string' ||
      typeof title !== 'string' || typeof summary !== 'string' ||
      (state !== 'open' && state !== 'waiting' && state !== 'resolved') ||
      typeof createdAt !== 'string' || typeof updatedAt !== 'string'
    ) continue;
    const source = kind === 'email' && typeof r[3] === 'string' && typeof r[4] === 'string' && typeof r[5] === 'string'
      ? { kind: 'email' as const, accountId: r[3], messageId: r[4], threadId: r[5] }
      : kind === 'hermes' && typeof r[6] === 'string'
        ? { kind: 'hermes' as const, reference: r[6] }
        : kind === 'capture' && typeof r[6] === 'string'
          ? { kind: 'capture' as const, reference: r[6] }
          : null;
    if (!source) continue;
    let outcome: InboxOutcome | null;
    if (outcomeRaw === null) outcome = null;
    else if (outcomeRaw === 'sent' || outcomeRaw === 'task' || outcomeRaw === 'dismissed' || outcomeRaw === 'noise' || outcomeRaw === 'read') {
      outcome = outcomeRaw;
    } else continue;
    out.push({
      id,
      version,
      source,
      title,
      summary,
      state: state as InboxState,
      outcome,
      taskId: strOrNull(r[11]),
      currentDraftId: strOrNull(r[12]),
      likelyNoise: r[13] === 1,
      snoozedUntil: strOrNull(r[14]),
      createdAt,
      updatedAt,
    });
  }
  return out;
}

export function listDraftsFast(db: DatabaseSync, inboxId?: string): DraftRevision[] {
  const rows = inboxId
    ? prepareArrayCached(
        db,
        'SELECT id, inbox_id, revision, author, reply_json, created_at FROM reply_drafts WHERE inbox_id=? ORDER BY revision',
      ).all(inboxId)
    : prepareArrayCached(
        db,
        'SELECT id, inbox_id, revision, author, reply_json, created_at FROM reply_drafts ORDER BY inbox_id, revision',
      ).all();
  const out: DraftRevision[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]!;
    const id = r[0], rowInboxId = r[1], rev = r[2], author = r[3], createdAt = r[5];
    if (
      typeof id !== 'string' || typeof rowInboxId !== 'string' ||
      typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 1 ||
      (author !== 'owner' && author !== 'hermes') || !isFastUtcInstant(createdAt)
    ) continue;
    const reply = jsonObj(r[4]);
    if (!isReplyEnvelope(reply)) continue;
    out.push({ id, inboxId: rowInboxId, revision: rev, author, reply, createdAt });
  }
  return out;
}

export function listJobsFast(db: DatabaseSync, includeSettled = true): Job[] {
  const rows = (includeSettled
    ? prepareArrayCached(
        db,
        `SELECT id, version, title, instruction, task_id, inbox_id, assistant, state, outcome, question,
          prompt_json, result_kind, result_note, claim_id, lease_until, snoozed_until, snoozed_at,
          attention_at, created_at, updated_at FROM jobs ORDER BY updated_at DESC, id`,
      )
    : prepareArrayCached(
        db,
        `SELECT id, version, title, instruction, task_id, inbox_id, assistant, state, outcome, question,
          prompt_json, result_kind, result_note, claim_id, lease_until, snoozed_until, snoozed_at,
          attention_at, created_at, updated_at FROM jobs WHERE state<>'settled' ORDER BY updated_at DESC, id`,
      )).all();
  const out: Job[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]!;
    const id = r[0], version = r[1], title = r[2], instruction = r[3], state = r[7];
    const outcomeRaw = r[8], createdAt = r[18], updatedAt = r[19];
    if (
      typeof id !== 'string' || typeof version !== 'number' ||
      typeof title !== 'string' || typeof instruction !== 'string' ||
      (state !== 'queued' && state !== 'working' && state !== 'needs_you' && state !== 'review' && state !== 'settled') ||
      typeof createdAt !== 'string' || typeof updatedAt !== 'string'
    ) continue;
    const outcome = outcomeRaw === null
      ? null
      : outcomeRaw === 'accepted' || outcomeRaw === 'dropped'
        ? outcomeRaw
        : undefined;
    if (outcome === undefined) continue;
    const assistant: AssistantId = r[6] === undefined || r[6] === null ? 'hermes'
      : isAssistantId(r[6]) ? r[6] : 'hermes';
    const promptValue = r[10] === null ? null : jsonObj(r[10]);
    const prompt: JobPrompt | null = promptValue && isJobPrompt(promptValue) ? promptValue : null;
    const resultKind: JobResultKind | null = r[11] === 'complete' || r[11] === 'failed' ? r[11] : null;
    out.push({
      id,
      version,
      title,
      instruction,
      taskId: strOrNull(r[4]),
      inboxId: strOrNull(r[5]),
      assistant,
      state,
      outcome,
      question: strOrNull(r[9]),
      prompt,
      resultKind,
      resultNote: strOrNull(r[12]),
      claimId: strOrNull(r[13]),
      leaseUntil: strOrNull(r[14]),
      snoozedUntil: strOrNull(r[15]),
      snoozedAt: strOrNull(r[16]),
      attentionAt: strOrNull(r[17]),
      createdAt,
      updatedAt,
    });
  }
  return out;
}

export function listJobUpdatesFast(db: DatabaseSync, jobId?: string): JobUpdate[] {
  const rows = jobId
    ? prepareArrayCached(db, 'SELECT seq, job_id, author, kind, text, url, at FROM job_updates WHERE job_id=? ORDER BY seq').all(jobId)
    : prepareArrayCached(db, 'SELECT seq, job_id, author, kind, text, url, at FROM job_updates ORDER BY seq').all();
  const out: JobUpdate[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]!;
    const seq = r[0], rowJobId = r[1], author = r[2], kind = r[3], text = r[4], at = r[6];
    if (
      typeof seq !== 'number' || typeof rowJobId !== 'string' ||
      (author !== 'hermes' && author !== 'owner') ||
      (kind !== 'progress' && kind !== 'question' && kind !== 'answer' && kind !== 'result' && kind !== 'sent_back' && kind !== 'settled') ||
      typeof text !== 'string' || typeof at !== 'string'
    ) continue;
    out.push({ seq, jobId: rowJobId, author, kind, text, url: strOrNull(r[5]), at });
  }
  return out;
}

export function listRemindersFast(db: DatabaseSync): ReminderRow[] {
  const rows = prepareArrayCached(
    db,
    'SELECT id, version, target_kind, target_id, fire_at, state, created_at, updated_at FROM reminders WHERE fire_at IS NOT NULL ORDER BY fire_at, id',
  ).all();
  const out: ReminderRow[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]!;
    const id = r[0], version = r[1], targetKind = r[2], targetId = r[3], fireAt = r[4], state = r[5], createdAt = r[6], updatedAt = r[7];
    if (
      typeof id !== 'string' || typeof version !== 'number' ||
      (targetKind !== 'task' && targetKind !== 'local-event') ||
      typeof targetId !== 'string' || typeof fireAt !== 'string' ||
      (state !== 'scheduled' && state !== 'fired' && state !== 'cancelled') ||
      typeof createdAt !== 'string' || typeof updatedAt !== 'string'
    ) continue;
    out.push({ id, version, target: { kind: targetKind, id: targetId }, fireAt, state, createdAt, updatedAt });
  }
  return out;
}

export function listBriefingsFast(db: DatabaseSync, range?: { from: string; to: string }): BriefingRow[] {
  const rows = range
    ? prepareArrayCached(
        db,
        'SELECT day, version, entries_json, expires_at, created_at, updated_at FROM briefings WHERE day>=? AND day<=? ORDER BY day DESC',
      ).all(range.from, range.to)
    : prepareArrayCached(
        db,
        'SELECT day, version, entries_json, expires_at, created_at, updated_at FROM briefings ORDER BY day DESC',
      ).all();
  const out: BriefingRow[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]!;
    if (typeof r[2] !== 'string') continue;
    let entries: unknown;
    try { entries = JSON.parse(r[2]); } catch { continue; }
    const briefing = { day: r[0], version: r[1], entries, expiresAt: r[3], createdAt: r[4], updatedAt: r[5] };
    if (isBriefingRow(briefing)) out.push(briefing);
  }
  return out;
}

export function listSyncStatesFast(db: DatabaseSync): SyncStateRow[] {
  const rows = prepareArrayCached(
    db,
    `SELECT scope_key, provider, resource_kind, account_id, container_id, container_name,
      connection_generation, state, successful_fetch_at, coverage_from, coverage_to, error, updated_at
      FROM sync_state ORDER BY provider, resource_kind, container_name, container_id`,
  ).all();
  const out: SyncStateRow[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]!;
    const scopeKey = r[0], provider = r[1], resourceKind = r[2], accountId = r[3], containerId = r[4];
    const containerName = r[5], connGen = r[6], state = r[7], updatedAt = r[12];
    if (
      typeof scopeKey !== 'string' || (provider !== 'google' && provider !== 'microsoft') ||
      (resourceKind !== 'task-list' && resourceKind !== 'calendar') ||
      typeof accountId !== 'string' || typeof containerId !== 'string' ||
      typeof containerName !== 'string' || typeof connGen !== 'string' ||
      (state !== 'fresh' && state !== 'failed') || typeof updatedAt !== 'string'
    ) continue;
    out.push({
      scopeKey,
      provider,
      resourceKind,
      accountId,
      containerId,
      containerName,
      connectionGeneration: connGen,
      state,
      successfulFetchAt: strOrNull(r[8]),
      coverageFrom: strOrNull(r[9]),
      coverageTo: strOrNull(r[10]),
      error: strOrNull(r[11]),
      updatedAt,
    });
  }
  return out;
}

function shiftDateKey(dateKey: string, days: number): string {
  const ms = Date.UTC(
    Number(dateKey.slice(0, 4)),
    Number(dateKey.slice(5, 7)) - 1,
    Number(dateKey.slice(8, 10)) + days,
  );
  return new Date(ms).toISOString().slice(0, 10);
}

export function listCalendarContextProviderRowsFast(db: DatabaseSync, from: string, to: string): Array<{
  title: string;
  startsAt: string | null;
  endsAt: string | null;
  startsOn: string | null;
  endsOn: string | null;
  allDay: boolean;
  source: {
    provider: string | null;
    accountId: string | null;
    calendarId: string | null;
    calendarName: string | null;
    externalId: string | null;
  };
  updatedAt: string | null;
}> {
  const minInstant = `${shiftDateKey(from, -2)}T00:00:00.000Z`;
  const maxInstant = `${shiftDateKey(to, 2)}T23:59:59.999Z`;
  const rows = prepareArrayCached(
    db,
    `SELECT title, starts_at, ends_at, starts_on, ends_on, all_day,
      provider, account_id, container_id, container_name, external_id, source_updated_at
      FROM provider_records
      WHERE kind='calendar_event' AND deleted_at IS NULL
        AND (
          (starts_on IS NOT NULL AND starts_on >= ? AND starts_on <= ?)
          OR (starts_on IS NULL AND starts_at IS NOT NULL AND starts_at >= ? AND starts_at <= ?)
          OR (starts_on IS NULL AND starts_at IS NULL)
        )`,
  ).all(from, to, minInstant, maxInstant);
  const out = [];
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]!;
    if (typeof r[0] !== 'string') continue;
    out.push({
      title: r[0],
      startsAt: strOrNull(r[1]),
      endsAt: strOrNull(r[2]),
      startsOn: strOrNull(r[3]),
      endsOn: strOrNull(r[4]),
      allDay: r[5] === 1,
      source: {
        provider: strOrNull(r[6]),
        accountId: strOrNull(r[7]),
        calendarId: strOrNull(r[8]),
        calendarName: strOrNull(r[9]),
        externalId: strOrNull(r[10]),
      },
      updatedAt: strOrNull(r[11]),
    });
  }
  return out;
}

export type HermesMirrorCache = {
  dataVersion: number;
  fingerprint: string | null;
  checkedAt: string | null;
};

export function createHermesMirrorCache(): HermesMirrorCache {
  return { dataVersion: -1, fingerprint: null, checkedAt: null };
}

function readDataVersion(db: DatabaseSync): number {
  const row = prepareArrayCached(db, 'PRAGMA data_version').get();
  return typeof row?.[0] === 'number' ? row[0] : 0;
}

export function hermesSnapshotFingerprint(snapshot: HermesMirrorSnapshot): string {
  const hash = createHash('sha1');
  const nextState = snapshot.complete ? 'connected' : 'stale';
  hash.update(`${nextState}\0${snapshot.board.slug}\0${snapshot.board.name}\0${snapshot.board.total}\n`);
  const sorted = [...snapshot.board.tasks].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  for (let i = 0; i < sorted.length; i += 1) {
    const t = sorted[i]!;
    hash.update(
      `${t.id}\0${t.title}\0${t.status}\0${t.priority}\0${t.owner}\0${t.source}\0${t.parentTitle ?? ''}\0` +
      `${t.createdAt}\0${t.updatedAt}\0${t.version}\0${t.sourceProvider ?? ''}\0${t.sourceExternalId ?? ''}\n`,
    );
  }
  return hash.digest('base64url');
}

function dbHermesFingerprint(db: DatabaseSync, slug: string): string | null {
  const state = prepareArrayCached(
    db,
    'SELECT state, board_slug, board_name, total FROM hermes_sync_state WHERE id=1',
  ).get();
  if (!state || state[1] !== slug || typeof state[0] !== 'string' || typeof state[2] !== 'string' || typeof state[3] !== 'number') {
    return null;
  }
  const rows = prepareArrayCached(
    db,
    `SELECT task_id, title, remote_status, priority, owner, source_label, parent_title,
      remote_created_at, remote_updated_at, remote_version, source_provider, source_external_id
      FROM hermes_task_mirrors WHERE board_slug=? ORDER BY task_id`,
  ).all(slug);
  const hash = createHash('sha1');
  hash.update(`${state[0]}\0${state[1]}\0${state[2]}\0${state[3]}\n`);
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]!;
    hash.update(
      `${String(r[0])}\0${String(r[1])}\0${String(r[2])}\0${String(r[3])}\0${String(r[4])}\0${String(r[5])}\0${strOrNull(r[6]) ?? ''}\0` +
      `${String(r[7])}\0${String(r[8])}\0${String(r[9])}\0${strOrNull(r[10]) ?? ''}\0${strOrNull(r[11]) ?? ''}\n`,
    );
  }
  return hash.digest('base64url');
}

export function replaceHermesTasksFast(
  db: DatabaseSync,
  snapshot: HermesMirrorSnapshot,
  cache: HermesMirrorCache,
  marker: string,
): number {
  const nextFingerprint = hermesSnapshotFingerprint(snapshot);
  const dataVersion = readDataVersion(db);
  if (cache.fingerprint === nextFingerprint && cache.dataVersion === dataVersion) {
    cache.checkedAt = snapshot.checkedAt;
    return snapshot.board.tasks.length;
  }
  if (cache.fingerprint === null || cache.dataVersion !== dataVersion) {
    const current = dbHermesFingerprint(db, snapshot.board.slug);
    if (current === nextFingerprint) {
      cache.dataVersion = dataVersion;
      cache.fingerprint = nextFingerprint;
      cache.checkedAt = snapshot.checkedAt;
      return snapshot.board.tasks.length;
    }
  }
  const nextState = snapshot.complete ? 'connected' : 'stale';
  const upsert = prepareCached(db, `INSERT INTO hermes_task_mirrors (
    task_id, board_slug, title, remote_status, priority, owner, source_label,
    parent_title, remote_created_at, remote_updated_at, remote_version, source_provider,
    source_external_id, sync_marker, last_seen_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(task_id) DO UPDATE SET
    board_slug=excluded.board_slug, title=excluded.title,
    remote_status=excluded.remote_status, priority=excluded.priority,
    owner=excluded.owner, source_label=excluded.source_label,
    parent_title=excluded.parent_title, remote_created_at=excluded.remote_created_at,
    remote_updated_at=excluded.remote_updated_at,
    remote_version=excluded.remote_version, source_provider=excluded.source_provider,
    source_external_id=excluded.source_external_id,
    sync_marker=excluded.sync_marker, last_seen_at=excluded.last_seen_at`);
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const task of snapshot.board.tasks) {
      upsert.run(
        task.id, snapshot.board.slug, task.title, task.status, task.priority, task.owner,
        task.source, task.parentTitle, task.createdAt, task.updatedAt, task.version, task.sourceProvider,
        task.sourceExternalId, marker, snapshot.checkedAt,
      );
    }
    if (snapshot.complete) {
      prepareCached(db, 'DELETE FROM hermes_task_mirrors WHERE board_slug=? AND sync_marker != ?')
        .run(snapshot.board.slug, marker);
    }
    prepareCached(db, `INSERT INTO hermes_sync_state
      (id, state, checked_at, last_successful_at, board_slug, board_name, total)
      VALUES (1, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET state=excluded.state, checked_at=excluded.checked_at,
        last_successful_at=CASE WHEN excluded.state='connected'
          THEN excluded.last_successful_at ELSE hermes_sync_state.last_successful_at END,
        board_slug=excluded.board_slug,
        board_name=excluded.board_name, total=excluded.total`)
      .run(
        nextState,
        snapshot.checkedAt,
        snapshot.complete ? snapshot.checkedAt : null,
        snapshot.board.slug,
        snapshot.board.name,
        snapshot.board.total,
      );
    db.exec('COMMIT');
    cache.dataVersion = readDataVersion(db);
    cache.fingerprint = nextFingerprint;
    cache.checkedAt = snapshot.checkedAt;
    return snapshot.board.tasks.length;
  } catch (error) {
    rollbackOpenTransaction(db, error);
    throw error;
  }
}

export function effectiveHermesCheckedAt(db: DatabaseSync, cache: HermesMirrorCache, fallback: string): string {
  if (cache.checkedAt !== null && cache.dataVersion === readDataVersion(db)) {
    return cache.checkedAt;
  }
  return fallback;
}
