import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AssistantId, Job, JobPrompt, JobUpdate } from '../src/row-model.ts';
import { canonicalHash } from './canonical-json.ts';
import { rollbackOpenTransaction } from './db-perf.ts';
import { createJobRows } from './row-jobs.ts';
import { jobFromSql, jobSnapshot, jobUpdateFromSql, questionSummary, type JobMessageRow } from './row-records.ts';
import { insertChange } from './row-writes.ts';
import { jsonRecord, stringOrNull } from './sql-values.ts';

export function createJobRunRows(db: DatabaseSync) {
  const { addJobUpdate, getJob, insertJobMessage } = createJobRows(db);

  function claimJob(id: string, now: string, leaseMilliseconds: number, claimRequestKey?: string):
    | { outcome: 'claimed'; job: Job; claimId: string }
    | { outcome: 'not_found'; job: null }
    | { outcome: 'unavailable'; job: Job } {
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = getJob(id);
      if (!current || current.assistant !== 'hermes') {
        db.exec('COMMIT');
        return { outcome: 'not_found', job: null };
      }
      const claimRequestMutationKey = claimRequestKey
        ? `hermes:job-claim-request:${id}:${createHash('sha256').update(claimRequestKey).digest('base64url')}`
        : null;
      if (claimRequestMutationKey) {
        const replay = db.prepare('SELECT details_json FROM changes WHERE mutation_key=?')
          .get(claimRequestMutationKey) as Record<string, unknown> | undefined;
        if (replay) {
          const details = jsonRecord(replay.details_json);
          const priorClaimId = typeof details?.claimId === 'string' ? details.claimId : null;
          if (!priorClaimId) throw new Error('Job claim replay is missing its claim ID');
          if (current.state === 'working' && current.claimId === priorClaimId &&
            current.leaseUntil !== null && current.leaseUntil > now) {
            db.exec('COMMIT');
            return { outcome: 'claimed', job: current, claimId: priorClaimId };
          }
          db.exec('COMMIT');
          return { outcome: 'unavailable', job: current };
        }
      }
      const reclaimable = current.state === 'working' && (
        current.claimId === null || current.leaseUntil === null || current.leaseUntil <= now
      );
      if (current.state !== 'queued' && !reclaimable) {
        db.exec('COMMIT');
        return { outcome: 'unavailable', job: current };
      }
      const claimId = randomUUID();
      const leaseUntil = new Date(Date.parse(now) + leaseMilliseconds).toISOString();
      const version = current.version + 1;
      db.prepare(`UPDATE jobs SET version=?, state='working', claim_id=?, lease_until=?, updated_at=?
        WHERE id=? AND version=?`).run(version, claimId, leaseUntil, now, id, current.version);
      const job = getJob(id);
      if (!job) throw new Error('Claimed job disappeared');
      insertChange(db, {
        actor: 'hermes', mutationKey: claimRequestMutationKey ?? `hermes:job-claim:${id}:${claimId}:${version}`,
        entityKind: 'job', entityId: id,
        entityVersion: version, operation: 'transition', snapshot: jobSnapshot(job),
        details: { before: current.state, after: 'working', reclaimed: reclaimable, claimId }, at: now,
      });
      db.exec('COMMIT');
      return { outcome: 'claimed', job, claimId };
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  function postJobResult(
    id: string,
    claimId: string,
    input: { kind: 'progress' | 'question' | 'result'; text: string; url: string | null },
    now: string,
    leaseMilliseconds: number,
  ):
    | { outcome: 'updated' | 'replayed'; job: Job; update: JobUpdate }
    | { outcome: 'not_found'; job: null }
    | { outcome: 'invalid_claim' | 'invalid_state'; job: Job } {
    const requestHash = canonicalHash(input);
    const mutationKey = `hermes:job-result:${id}:${claimId}:${requestHash}`;
    db.exec('BEGIN IMMEDIATE');
    try {
      const replay = db.prepare('SELECT details_json FROM changes WHERE mutation_key=?').get(mutationKey) as Record<string, unknown> | undefined;
      if (replay) {
        const details = jsonRecord(replay.details_json);
        const updateDetails = details?.update;
        const updateRecord = typeof updateDetails === 'object' && updateDetails !== null && !Array.isArray(updateDetails)
          ? updateDetails as Record<string, unknown>
          : null;
        const seq = typeof updateRecord?.seq === 'number' ? updateRecord.seq : null;
        const updateRow = seq === null ? undefined : db.prepare('SELECT * FROM job_updates WHERE seq=?').get(seq) as Record<string, unknown> | undefined;
        const update = updateRow ? jobUpdateFromSql(updateRow) : null;
        const job = getJob(id);
        if (!update || !job) throw new Error('Job result replay points to missing rows');
        db.exec('COMMIT');
        return { outcome: 'replayed', job, update };
      }
      const current = getJob(id);
      if (!current || current.assistant !== 'hermes') {
        db.exec('COMMIT');
        return { outcome: 'not_found', job: null };
      }
      if (current.state !== 'working') {
        db.exec('COMMIT');
        return { outcome: 'invalid_state', job: current };
      }
      if (current.claimId !== claimId || current.leaseUntil === null || current.leaseUntil <= now) {
        db.exec('COMMIT');
        return { outcome: 'invalid_claim', job: current };
      }
      const version = current.version + 1;
      const state = input.kind === 'question' ? 'needs_you' : input.kind === 'result' ? 'review' : 'working';
      const question = input.kind === 'question' ? input.text : null;
      const releasesClaim = input.kind === 'question' || input.kind === 'result';
      const leaseUntil = releasesClaim ? null : new Date(Date.parse(now) + leaseMilliseconds).toISOString();
      const nextClaimId = releasesClaim ? null : claimId;
      const attentionAt = releasesClaim ? now : current.attentionAt;
      const resultKind = input.kind === 'result' ? 'complete' : current.resultKind;
      db.prepare(`UPDATE jobs SET version=?, state=?, question=?, claim_id=?, lease_until=?, attention_at=?,
        result_kind=?, updated_at=? WHERE id=? AND version=?`).run(
        version, state, question, nextClaimId, leaseUntil, attentionAt, resultKind, now, id, current.version,
      );
      const job = getJob(id);
      if (!job) throw new Error('Updated job disappeared');
      const update = addJobUpdate(id, 'hermes', input.kind, input.text, input.url, now);
      insertChange(db, {
        actor: 'hermes', mutationKey, mutationHash: requestHash, entityKind: 'job', entityId: id,
        entityVersion: version, operation: 'transition', snapshot: jobSnapshot(job),
        details: { before: current.state, after: state, update }, at: now,
      });
      db.exec('COMMIT');
      return { outcome: 'updated', job, update };
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  // claims the oldest runnable request for the in-process worker, including one whose worker crashed
  function claimNextAgentJob(assistant: AssistantId, now: string, leaseMilliseconds: number): { job: Job; claimId: string } | null {
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare(`SELECT * FROM jobs WHERE assistant=? AND (state='queued' OR
        (state='working' AND (claim_id IS NULL OR lease_until IS NULL OR lease_until<=?)))
        ORDER BY updated_at, id LIMIT 1`).get(assistant, now) as Record<string, unknown> | undefined;
      const current = row ? jobFromSql(row) : null;
      if (!current) {
        db.exec('COMMIT');
        return null;
      }
      const claimId = randomUUID();
      const leaseUntil = new Date(Date.parse(now) + leaseMilliseconds).toISOString();
      const version = current.version + 1;
      db.prepare(`UPDATE jobs SET version=?, state='working', claim_id=?, lease_until=?, updated_at=?
        WHERE id=? AND version=?`).run(version, claimId, leaseUntil, now, current.id, current.version);
      const job = getJob(current.id);
      if (!job) throw new Error('Claimed agent job disappeared');
      insertChange(db, {
        actor: 'system', mutationKey: `agent:job-claim:${current.id}:${claimId}`, entityKind: 'job', entityId: current.id,
        entityVersion: version, operation: 'transition', snapshot: jobSnapshot(job),
        details: { agent: assistant, before: current.state, after: 'working', claimId }, at: now,
      });
      db.exec('COMMIT');
      return { job, claimId };
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  function holdsAgentClaim(id: string, claimId: string, now: string): Job | null {
    const current = getJob(id);
    return current && current.state === 'working' && current.claimId === claimId &&
      current.leaseUntil !== null && current.leaseUntil > now ? current : null;
  }

  // every write by the worker is fenced on its claim so a stale run cannot overwrite a newer one
  function appendAgentMessage(
    id: string,
    claimId: string,
    message: { role: JobMessageRow['role']; content: unknown[]; usage: Record<string, unknown> | null; model: string | null },
    now: string,
    leaseMilliseconds: number,
  ): JobMessageRow | null {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!holdsAgentClaim(id, claimId, now)) {
        db.exec('COMMIT');
        return null;
      }
      const leaseUntil = new Date(Date.parse(now) + leaseMilliseconds).toISOString();
      db.prepare('UPDATE jobs SET lease_until=? WHERE id=? AND claim_id=?').run(leaseUntil, id, claimId);
      const inserted = insertJobMessage(id, message.role, message.content, message.usage, message.model, now);
      db.exec('COMMIT');
      return inserted;
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  type AgentRunEnd =
    | { kind: 'ask'; prompt: JobPrompt }
    | { kind: 'complete' }
    | { kind: 'failed'; note: string }
    | { kind: 'settle' };

  function finishAgentRun(id: string, claimId: string, end: AgentRunEnd, now: string): Job | null {
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = holdsAgentClaim(id, claimId, now);
      if (!current) {
        db.exec('COMMIT');
        return null;
      }
      const version = current.version + 1;
      if (end.kind === 'ask') {
        db.prepare(`UPDATE jobs SET version=?, state='needs_you', question=?, prompt_json=?, claim_id=NULL,
          lease_until=NULL, attention_at=?, updated_at=? WHERE id=? AND version=?`).run(
          version, questionSummary(end.prompt.question), JSON.stringify(end.prompt), now, now, id, current.version,
        );
      } else if (end.kind === 'settle') {
        db.prepare(`UPDATE jobs SET version=?, state='settled', outcome='accepted', result_kind='complete',
          claim_id=NULL, lease_until=NULL, snoozed_until=NULL, snoozed_at=NULL, updated_at=?
          WHERE id=? AND version=?`).run(version, now, id, current.version);
      } else {
        const note = end.kind === 'failed' ? end.note.slice(0, 500) : null;
        db.prepare(`UPDATE jobs SET version=?, state='review', result_kind=?, result_note=?, claim_id=NULL,
          lease_until=NULL, attention_at=?, updated_at=? WHERE id=? AND version=?`).run(
          version, end.kind, note, now, now, id, current.version,
        );
      }
      const job = getJob(id);
      if (!job) throw new Error('Finished agent job disappeared');
      insertChange(db, {
        actor: 'system', mutationKey: `agent:job-finish:${id}:${version}`, entityKind: 'job', entityId: id,
        entityVersion: version, operation: 'transition', snapshot: jobSnapshot(job),
        details: { agent: current.assistant, before: 'working', after: job.state, end: end.kind }, at: now,
      });
      db.exec('COMMIT');
      return job;
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  function listAgentUsageSince(since: string): Array<{ model: string | null; usage: Record<string, unknown> }> {
    return (db.prepare(`SELECT job_messages.model AS model, job_messages.usage_json AS usage_json FROM job_messages
      JOIN jobs ON jobs.id=job_messages.job_id
      WHERE job_messages.role='assistant' AND jobs.assistant<>'hermes' AND job_messages.at>=?`).all(since) as Record<string, unknown>[])
      .flatMap(row => {
        const usage = jsonRecord(row.usage_json);
        return usage ? [{ model: stringOrNull(row.model), usage }] : [];
      });
  }

  return { claimJob, postJobResult, claimNextAgentJob, appendAgentMessage, finishAgentRun, listAgentUsageSince };
}
