import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isOneLineJobText, type AssistantId, type Job, type JobOutcome, type JobUpdate } from '../src/row-model.ts';
import { canonicalHash } from './canonical-json.ts';
import { prepareCached, rollbackOpenTransaction } from './db-perf.ts';
import { createInboxRows } from './row-inbox.ts';
import { listJobsFast, listJobUpdatesFast } from './row-readers.ts';
import { jobFromSql, jobMessageFromSql, jobSnapshot, jsonRecordValue, type JobMessageRow } from './row-records.ts';
import { createTaskRows } from './row-tasks.ts';
import { insertChange } from './row-writes.ts';

export function createJobRows(db: DatabaseSync) {
  const { getInboxItem } = createInboxRows(db);
  const { getTask } = createTaskRows(db);

  function listJobs(includeSettled = true): Job[] {
    return listJobsFast(db, includeSettled);
  }

  function getJob(id: string): Job | null {
    const row = prepareCached(db, 'SELECT * FROM jobs WHERE id=?').get(id) as Record<string, unknown> | undefined;
    return row ? jobFromSql(row) : null;
  }

  function listJobUpdates(jobId?: string): JobUpdate[] {
    return listJobUpdatesFast(db, jobId);
  }

  function addJobUpdate(
    jobId: string,
    author: JobUpdate['author'],
    kind: JobUpdate['kind'],
    text: string,
    url: string | null,
    at: string,
  ): JobUpdate {
    const result = db.prepare(`INSERT INTO job_updates (job_id, author, kind, text, url, at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(jobId, author, kind, text, url, at);
    return { seq: Number(result.lastInsertRowid), jobId, author, kind, text, url, at };
  }

  function createJob(
    input: { title: string; instruction: string; taskId: string | null; inboxId: string | null; assistant?: AssistantId },
    now: string,
    idempotencyKey: string = randomUUID(),
  ):
    | { outcome: 'created'; job: Job }
    | { outcome: 'replayed'; job: Job }
    | { outcome: 'idempotency_conflict'; job: Job }
    | { outcome: 'active_job'; job: Job }
    | { outcome: 'missing_task' | 'missing_inbox'; job: null } {
    const assistant = input.assistant ?? 'hermes';
    // Hermes requests keep their original hash so pre-upgrade retries still replay
    const requestHash = canonicalHash(assistant === 'hermes'
      ? { title: input.title, instruction: input.instruction, taskId: input.taskId, inboxId: input.inboxId }
      : { ...input, assistant });
    const mutationKey = `owner:job-create:${createHash('sha256').update(idempotencyKey).digest('base64url')}`;
    db.exec('BEGIN IMMEDIATE');
    try {
      const replay = db.prepare('SELECT mutation_hash, entity_id FROM changes WHERE mutation_key=?')
        .get(mutationKey) as Record<string, unknown> | undefined;
      if (replay) {
        const job = typeof replay.entity_id === 'string' ? getJob(replay.entity_id) : null;
        if (!job) throw new Error('Job creation replay points to a missing job');
        db.exec('COMMIT');
        return replay.mutation_hash === requestHash
          ? { outcome: 'replayed', job }
          : { outcome: 'idempotency_conflict', job };
      }
      if (input.taskId && !getTask(input.taskId)) {
        db.exec('COMMIT');
        return { outcome: 'missing_task', job: null };
      }
      if (input.inboxId && !getInboxItem(input.inboxId)) {
        db.exec('COMMIT');
        return { outcome: 'missing_inbox', job: null };
      }
      if (input.taskId || input.inboxId) {
        const activeRow = db.prepare(`SELECT * FROM jobs
          WHERE state!='settled' AND ((? IS NOT NULL AND task_id=?) OR (? IS NOT NULL AND inbox_id=?))
          ORDER BY created_at DESC, id DESC LIMIT 1`).get(
          input.taskId, input.taskId, input.inboxId, input.inboxId,
        ) as Record<string, unknown> | undefined;
        const activeJob = activeRow ? jobFromSql(activeRow) : null;
        if (activeJob) {
          db.exec('COMMIT');
          return { outcome: 'active_job', job: activeJob };
        }
      }
      const job: Job = {
        id: `job-${randomUUID()}`,
        version: 1,
        title: input.title,
        instruction: input.instruction,
        taskId: input.taskId,
        inboxId: input.inboxId,
        assistant,
        state: 'queued',
        outcome: null,
        question: null,
        prompt: null,
        resultKind: null,
        resultNote: null,
        claimId: null,
        leaseUntil: null,
        snoozedUntil: null,
        snoozedAt: null,
        attentionAt: null,
        createdAt: now,
        updatedAt: now,
      };
      db.prepare(`INSERT INTO jobs (
        id, version, title, instruction, task_id, inbox_id, assistant, state, outcome, question,
        claim_id, lease_until, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)`).run(
        job.id, job.version, job.title, job.instruction, job.taskId, job.inboxId, job.assistant, job.state,
        job.createdAt, job.updatedAt,
      );
      if (assistant !== 'hermes') insertJobMessage(job.id, 'user', [{ type: 'text', text: input.instruction }], null, null, now);
      insertChange(db, {
        actor: 'owner', mutationKey, mutationHash: requestHash, entityKind: 'job', entityId: job.id,
        entityVersion: 1, operation: 'upsert', snapshot: jobSnapshot(job),
        details: { idempotency: true }, at: now,
      });
      db.exec('COMMIT');
      return { outcome: 'created', job };
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  function insertJobMessage(
    jobId: string,
    role: JobMessageRow['role'],
    content: unknown[],
    usage: Record<string, unknown> | null,
    model: string | null,
    at: string,
  ): JobMessageRow {
    const result = db.prepare(`INSERT INTO job_messages (job_id, role, content_json, usage_json, model, at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(jobId, role, JSON.stringify(content), usage ? JSON.stringify(usage) : null, model, at);
    return { seq: Number(result.lastInsertRowid), jobId, role, content, usage, model, at };
  }

  function listJobMessages(jobId: string): JobMessageRow[] {
    return (db.prepare('SELECT * FROM job_messages WHERE job_id=? ORDER BY seq').all(jobId) as Record<string, unknown>[])
      .flatMap(row => {
        const message = jobMessageFromSql(row);
        return message ? [message] : [];
      });
  }

  // a lost response retried with the same text must not look like a conflict
  function ownerReplay(mutationKey: string, requestHash: string, id: string):
    | { outcome: 'replayed'; job: Job }
    | { outcome: 'idempotency_conflict'; job: Job }
    | null {
    const replay = db.prepare('SELECT mutation_hash FROM changes WHERE mutation_key=?')
      .get(mutationKey) as Record<string, unknown> | undefined;
    if (!replay) return null;
    const job = getJob(id);
    if (!job) throw new Error('Job replay points to a missing job');
    return replay.mutation_hash === requestHash
      ? { outcome: 'replayed', job }
      : { outcome: 'idempotency_conflict', job };
  }

  function answerJob(id: string, expectedVersion: number, text: string, now: string):
    | { outcome: 'updated'; job: Job; update: JobUpdate | null }
    | { outcome: 'replayed'; job: Job }
    | { outcome: 'not_found'; job: null }
    | { outcome: 'conflict' | 'invalid_state' | 'invalid_input' | 'idempotency_conflict'; job: Job } {
    const mutationKey = `owner:job-answer:${id}:${expectedVersion + 1}`;
    const requestHash = canonicalHash({ text });
    db.exec('BEGIN IMMEDIATE');
    try {
      const replay = ownerReplay(mutationKey, requestHash, id);
      if (replay) {
        db.exec('COMMIT');
        return replay;
      }
      const current = getJob(id);
      if (!current) {
        db.exec('COMMIT');
        return { outcome: 'not_found', job: null };
      }
      if (current.version !== expectedVersion) {
        db.exec('COMMIT');
        return { outcome: 'conflict', job: current };
      }
      if (current.state !== 'needs_you') {
        db.exec('COMMIT');
        return { outcome: 'invalid_state', job: current };
      }
      if (current.assistant === 'hermes' ? !isOneLineJobText(text) : current.prompt === null) {
        db.exec('COMMIT');
        return { outcome: 'invalid_input', job: current };
      }
      const version = current.version + 1;
      // Hermes reclaims an answered job from working; the in-process worker picks up queued jobs
      const nextState = current.assistant === 'hermes' ? 'working' : 'queued';
      db.prepare(`UPDATE jobs SET version=?, state=?, question=NULL, prompt_json=NULL, claim_id=NULL,
        lease_until=NULL, updated_at=? WHERE id=? AND version=?`).run(version, nextState, now, id, current.version);
      const job = getJob(id);
      if (!job) throw new Error('Answered job disappeared');
      let update: JobUpdate | null = null;
      if (current.assistant === 'hermes') {
        update = addJobUpdate(id, 'owner', 'answer', text, null, now);
      } else if (current.prompt) {
        insertJobMessage(id, 'user', [{ type: 'tool_result', tool_use_id: current.prompt.toolUseId, content: text }], null, null, now);
      }
      insertChange(db, {
        actor: 'owner', mutationKey, mutationHash: requestHash, entityKind: 'job', entityId: id,
        entityVersion: version, operation: 'transition', snapshot: jobSnapshot(job),
        details: { before: 'needs_you', after: nextState, update }, at: now,
      });
      db.exec('COMMIT');
      return { outcome: 'updated', job, update };
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  function sendBackJob(id: string, expectedVersion: number, text: string, now: string):
    | { outcome: 'updated'; job: Job; update: JobUpdate | null }
    | { outcome: 'replayed'; job: Job }
    | { outcome: 'not_found'; job: null }
    | { outcome: 'conflict' | 'invalid_state' | 'invalid_input' | 'idempotency_conflict'; job: Job } {
    const mutationKey = `owner:job-send-back:${id}:${expectedVersion + 1}`;
    const requestHash = canonicalHash({ text });
    db.exec('BEGIN IMMEDIATE');
    try {
      const replay = ownerReplay(mutationKey, requestHash, id);
      if (replay) {
        db.exec('COMMIT');
        return replay;
      }
      const current = getJob(id);
      if (!current) {
        db.exec('COMMIT');
        return { outcome: 'not_found', job: null };
      }
      if (current.version !== expectedVersion) {
        db.exec('COMMIT');
        return { outcome: 'conflict', job: current };
      }
      if (current.state !== 'review' && current.state !== 'settled') {
        db.exec('COMMIT');
        return { outcome: 'invalid_state', job: current };
      }
      if (current.assistant === 'hermes' && !isOneLineJobText(text)) {
        db.exec('COMMIT');
        return { outcome: 'invalid_input', job: current };
      }
      if (current.state === 'settled' && (current.taskId || current.inboxId)) {
        const activeRow = db.prepare(`SELECT 1 FROM jobs WHERE id<>? AND state<>'settled' AND
          ((? IS NOT NULL AND task_id=?) OR (? IS NOT NULL AND inbox_id=?)) LIMIT 1`).get(
          id, current.taskId, current.taskId, current.inboxId, current.inboxId,
        );
        if (activeRow) {
          db.exec('COMMIT');
          return { outcome: 'invalid_state', job: current };
        }
      }
      const version = current.version + 1;
      db.prepare(`UPDATE jobs SET version=?, state='queued', outcome=NULL, question=NULL, prompt_json=NULL,
        result_kind=NULL, result_note=NULL, claim_id=NULL, lease_until=NULL, snoozed_until=NULL, snoozed_at=NULL,
        updated_at=? WHERE id=? AND version=?`).run(version, now, id, current.version);
      const job = getJob(id);
      if (!job) throw new Error('Returned job disappeared');
      let update: JobUpdate | null = null;
      if (current.assistant === 'hermes') {
        update = addJobUpdate(id, 'owner', 'sent_back', text, null, now);
      } else {
        // a run that stopped mid-tool-call left tool_use blocks with no result; the API needs them answered first
        const last = listJobMessages(id).at(-1);
        const unanswered = last?.role === 'assistant'
          ? last.content.flatMap(block => {
            const record = jsonRecordValue(block);
            return record?.type === 'tool_use' && typeof record.id === 'string'
              ? [{ type: 'tool_result', tool_use_id: record.id, is_error: true, content: 'Not run.' }]
              : [];
          })
          : [];
        insertJobMessage(id, 'user', [...unanswered, { type: 'text', text }], null, null, now);
      }
      insertChange(db, {
        actor: 'owner', mutationKey, mutationHash: requestHash, entityKind: 'job', entityId: id,
        entityVersion: version, operation: 'transition', snapshot: jobSnapshot(job),
        details: { before: current.state, after: 'queued', update }, at: now,
      });
      db.exec('COMMIT');
      return { outcome: 'updated', job, update };
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  // settle means done and dealt with; it never writes to a provider
  function settleJob(id: string, expectedVersion: number, outcome: JobOutcome, now: string):
    | { outcome: 'settled'; job: Job; update: JobUpdate }
    | { outcome: 'not_found'; job: null }
    | { outcome: 'conflict' | 'invalid_state'; job: Job } {
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = getJob(id);
      if (!current) {
        db.exec('COMMIT');
        return { outcome: 'not_found', job: null };
      }
      if (current.version !== expectedVersion) {
        db.exec('COMMIT');
        return { outcome: 'conflict', job: current };
      }
      if (current.state !== 'review') {
        db.exec('COMMIT');
        return { outcome: 'invalid_state', job: current };
      }
      const version = current.version + 1;
      db.prepare(`UPDATE jobs SET version=?, state='settled', outcome=?, question=NULL, prompt_json=NULL,
        claim_id=NULL, lease_until=NULL, snoozed_until=NULL, snoozed_at=NULL, updated_at=?
        WHERE id=? AND version=?`).run(version, outcome, now, id, current.version);
      const job = getJob(id);
      if (!job) throw new Error('Settled job disappeared');
      const update = addJobUpdate(id, 'owner', 'settled', outcome === 'accepted' ? 'Settled' : 'Dropped', null, now);
      insertChange(db, {
        actor: 'owner', mutationKey: `owner:job-settle:${id}:${version}`, entityKind: 'job', entityId: id,
        entityVersion: version, operation: 'transition', snapshot: jobSnapshot(job),
        details: { before: current.state, after: 'settled', outcome, update }, at: now,
      });
      db.exec('COMMIT');
      return { outcome: 'settled', job, update };
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  // snooze only hides a thread; it never pauses the agent working on it
  function snoozeJob(id: string, expectedVersion: number, snoozedUntil: string | null, now: string):
    | { outcome: 'updated'; job: Job }
    | { outcome: 'not_found'; job: null }
    | { outcome: 'conflict' | 'invalid_state'; job: Job } {
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = getJob(id);
      if (!current) {
        db.exec('COMMIT');
        return { outcome: 'not_found', job: null };
      }
      if (current.version !== expectedVersion) {
        db.exec('COMMIT');
        return { outcome: 'conflict', job: current };
      }
      if (current.state === 'settled' || (snoozedUntil !== null && Date.parse(snoozedUntil) <= Date.parse(now))) {
        db.exec('COMMIT');
        return { outcome: 'invalid_state', job: current };
      }
      const version = current.version + 1;
      db.prepare(`UPDATE jobs SET version=?, snoozed_until=?, snoozed_at=?, updated_at=? WHERE id=? AND version=?`)
        .run(version, snoozedUntil, snoozedUntil === null ? null : now, now, id, current.version);
      const job = getJob(id);
      if (!job) throw new Error('Snoozed job disappeared');
      insertChange(db, {
        actor: 'owner', mutationKey: `owner:job-snooze:${id}:${version}`, entityKind: 'job', entityId: id,
        entityVersion: version, operation: 'transition', snapshot: jobSnapshot(job),
        details: { snoozedUntil }, at: now,
      });
      db.exec('COMMIT');
      return { outcome: 'updated', job };
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  return {
    listJobs,
    getJob,
    listJobUpdates,
    addJobUpdate,
    createJob,
    insertJobMessage,
    listJobMessages,
    answerJob,
    sendBackJob,
    settleJob,
    snoozeJob,
  };
}
