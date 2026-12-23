import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  isUtcInstant,
  type DraftRevision,
  type HermesInboxUpsertInput,
  type InboxItemRow,
  type InboxOutcome,
  type InboxState,
  type ReplyEnvelope,
} from '../src/row-model.ts';
import { canonicalJson } from './canonical-json.ts';
import { prepareCached, rollbackOpenTransaction } from './db-perf.ts';
import { createActionRows } from './row-actions.ts';
import { listDraftsFast, listInboxItemsFast } from './row-readers.ts';
import { draftFromSql, draftSnapshot, inboxRowFromSql, inboxSnapshot } from './row-records.ts';
import { replyMatchesInboxSource } from './row-setup.ts';
import { insertChange, insertDraft, insertInbox } from './row-writes.ts';
import { jsonRecord } from './sql-values.ts';

export function createInboxRows(db: DatabaseSync) {
  const { unsettledEmailSend } = createActionRows(db);

  function listInboxItems(): InboxItemRow[] {
    return listInboxItemsFast(db);
  }

  function getInboxItem(id: string): InboxItemRow | null {
    const row = prepareCached(db, 'SELECT * FROM inbox_items WHERE id=?').get(id) as Record<string, unknown> | undefined;
    return row ? inboxRowFromSql(row) : null;
  }

  function wakeDueInboxItems(now: string): number {
    db.exec('BEGIN IMMEDIATE');
    try {
      const rows = db.prepare(`SELECT * FROM inbox_items
        WHERE state='waiting' AND outcome IS NULL AND snoozed_until IS NOT NULL AND snoozed_until<=?
        ORDER BY snoozed_until, id`).all(now) as Record<string, unknown>[];
      let count = 0;
      for (const row of rows) {
        const item = inboxRowFromSql(row);
        if (!item) continue;
        const version = item.version + 1;
        db.prepare(`UPDATE inbox_items SET version=?, state='open', snoozed_until=NULL, updated_at=?
          WHERE id=? AND version=?`).run(version, now, item.id, item.version);
        const next = getInboxItem(item.id);
        if (!next) throw new Error('Woken Inbox item disappeared');
        insertChange(db, {
          actor: 'system', mutationKey: `system:inbox-wake:${item.id}:${version}`, entityKind: 'inbox',
          entityId: item.id, entityVersion: version, operation: 'transition', snapshot: inboxSnapshot(next),
          details: { before: 'waiting', after: 'open', snoozedUntil: item.snoozedUntil }, at: now,
        });
        count += 1;
      }
      db.exec('COMMIT');
      return count;
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  function listDrafts(inboxId?: string): DraftRevision[] {
    return listDraftsFast(db, inboxId);
  }

  function getDraft(id: string): DraftRevision | null {
    const row = prepareCached(db, 'SELECT * FROM reply_drafts WHERE id=?').get(id) as Record<string, unknown> | undefined;
    return row ? draftFromSql(row) : null;
  }

  function updateInboxDecision(
    id: string,
    expectedVersion: number,
    input: { state: InboxState; outcome: InboxOutcome | null; snoozedUntil: string | null },
    now: string,
  ): InboxItemRow | null {
    if (input.outcome === 'sent' || input.outcome === 'task') return null;
    const snoozeIsValid = input.state === 'waiting'
      ? isUtcInstant(input.snoozedUntil) && Date.parse(input.snoozedUntil) > Date.parse(now)
      : input.snoozedUntil === null;
    if (!snoozeIsValid) return null;
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = getInboxItem(id);
      if (!current || current.version !== expectedVersion) {
        db.exec('ROLLBACK');
        return null;
      }
      if (current.outcome === 'sent' || unsettledEmailSend(id)) {
        db.exec('ROLLBACK');
        return null;
      }
      const version = current.version + 1;
      const result = db.prepare(`UPDATE inbox_items SET version=?, state=?, outcome=?, snoozed_until=?, updated_at=?
        WHERE id=? AND version=?`).run(version, input.state, input.outcome, input.snoozedUntil, now, id, expectedVersion);
      if (result.changes !== 1) {
        db.exec('ROLLBACK');
        return null;
      }
      const next = getInboxItem(id);
      if (!next) throw new Error('Inbox item disappeared');
      insertChange(db, {
        actor: 'owner', mutationKey: `owner:inbox:${id}:${version}`, entityKind: 'inbox', entityId: id,
        entityVersion: version, operation: 'transition', snapshot: inboxSnapshot(next),
        details: { before: { state: current.state, outcome: current.outcome }, after: { state: next.state, outcome: next.outcome } }, at: now,
      });
      db.exec('COMMIT');
      return getInboxItem(id);
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  function appendCaptureInbox(item: InboxItemRow, mutationKey: string, actor: 'owner' | 'hermes', now: string): { created: boolean; item: InboxItemRow } {
    db.exec('BEGIN IMMEDIATE');
    try {
      const existingChange = db.prepare('SELECT entity_id FROM changes WHERE mutation_key=?').get(mutationKey) as Record<string, unknown> | undefined;
      if (typeof existingChange?.entity_id === 'string') {
        const existing = getInboxItem(existingChange.entity_id);
        if (!existing) throw new Error('Inbox mutation points to a missing item');
        db.exec('COMMIT');
        return { created: false, item: existing };
      }
      insertInbox(db, item);
      insertChange(db, {
        actor, mutationKey, entityKind: 'inbox', entityId: item.id, entityVersion: item.version,
        operation: 'upsert', snapshot: inboxSnapshot(item), details: null, at: now,
      });
      db.exec('COMMIT');
      return { created: true, item };
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  type HermesInboxUpsertResult =
    | {
        outcome: 'created' | 'updated' | 'replayed';
        item: InboxItemRow;
        draft: DraftRevision | null;
        draftOutcome: 'created' | 'updated' | 'unchanged' | 'kept_owner' | 'kept_approved' | 'none';
      }
    | { outcome: 'conflict'; reason: 'idempotency' | 'version' | 'source'; item: InboxItemRow | null }
    | { outcome: 'invalid_draft'; item: InboxItemRow | null };

  function upsertHermesInbox(
    proposalKey: string,
    requestHash: string,
    input: HermesInboxUpsertInput,
    now: string,
  ): HermesInboxUpsertResult {
    const proposalMutationKey = `hermes:inbox:proposal:${proposalKey}`;
    const draftMutationKey = `hermes:inbox:draft:${proposalKey}`;
    db.exec('BEGIN IMMEDIATE');
    try {
      const replay = db.prepare('SELECT mutation_hash, entity_id, details_json FROM changes WHERE mutation_key=?')
        .get(proposalMutationKey) as Record<string, unknown> | undefined;
      if (replay) {
        const item = typeof replay.entity_id === 'string' ? getInboxItem(replay.entity_id) : null;
        if (!item) throw new Error('Inbox upsert points to a missing item');
        if (replay.mutation_hash !== requestHash) {
          db.exec('COMMIT');
          return { outcome: 'conflict', reason: 'idempotency', item };
        }
        const details = jsonRecord(replay.details_json);
        const storedDraftOutcome = details?.draftOutcome;
        const draft = item.currentDraftId ? getDraft(item.currentDraftId) : null;
        const draftOutcome = input.draft && (item.outcome === 'sent' || unsettledEmailSend(item.id))
          ? 'kept_approved'
          : input.draft && draft?.author === 'owner'
            ? 'kept_owner'
            : storedDraftOutcome === 'created' || storedDraftOutcome === 'updated' || storedDraftOutcome === 'unchanged' ||
                storedDraftOutcome === 'kept_owner' || storedDraftOutcome === 'kept_approved'
              ? storedDraftOutcome
              : 'none';
        db.exec('COMMIT');
        return {
          outcome: 'replayed',
          item,
          draft,
          draftOutcome,
        };
      }

      const source = input.source;
      const sourceRow = source.kind === 'email'
        ? db.prepare("SELECT * FROM inbox_items WHERE source_kind='email' AND account_id=? AND message_id=?")
            .get(source.accountId, source.messageId)
        : db.prepare("SELECT * FROM inbox_items WHERE source_kind='hermes' AND source_reference=?")
            .get(source.reference);
      const current = sourceRow ? inboxRowFromSql(sourceRow as Record<string, unknown>) : null;
      if (current?.source.kind === 'email' && source.kind === 'email' && current.source.threadId !== source.threadId) {
        db.exec('COMMIT');
        return { outcome: 'conflict', reason: 'source', item: current };
      }
      if ((current === null) !== (input.expectedVersion === null) ||
        (current !== null && current.version !== input.expectedVersion)) {
        db.exec('COMMIT');
        return { outcome: 'conflict', reason: 'version', item: current };
      }
      if (input.draft && !replyMatchesInboxSource(input.draft, source)) {
        db.exec('COMMIT');
        return { outcome: 'invalid_draft', item: current };
      }

      const id = current?.id ?? `inbox-${randomUUID()}`;
      const previousDraft = current?.currentDraftId ? getDraft(current.currentDraftId) : null;
      let draft: DraftRevision | null = previousDraft;
      let draftOutcome: 'created' | 'updated' | 'unchanged' | 'kept_owner' | 'kept_approved' | 'none' = 'none';
      if (input.draft) {
        if (current && (current.outcome === 'sent' || unsettledEmailSend(current.id))) {
          draftOutcome = 'kept_approved';
        } else if (previousDraft?.author === 'owner') {
          draftOutcome = 'kept_owner';
        } else if (previousDraft && canonicalJson(previousDraft.reply) === canonicalJson(input.draft)) {
          draftOutcome = 'unchanged';
        } else {
          const revisionRow = db.prepare('SELECT COALESCE(MAX(revision), 0) AS revision FROM reply_drafts WHERE inbox_id=?')
            .get(id) as Record<string, unknown>;
          const revision = typeof revisionRow.revision === 'number' ? revisionRow.revision + 1 : 1;
          draft = {
            id: `draft-${randomUUID()}`,
            inboxId: id,
            revision,
            author: 'hermes',
            reply: input.draft,
            createdAt: now,
          };
          draftOutcome = current ? 'updated' : 'created';
        }
      }

      const item: InboxItemRow = current
        ? {
            ...current,
            version: current.version + 1,
            title: input.title,
            summary: input.summary,
            likelyNoise: input.likelyNoise,
            currentDraftId: draft?.id ?? current.currentDraftId,
            updatedAt: now,
          }
        : {
            id,
            version: 1,
            source,
            title: input.title,
            summary: input.summary,
            state: 'open',
            outcome: null,
            taskId: null,
            currentDraftId: draft?.id ?? null,
            likelyNoise: input.likelyNoise,
            snoozedUntil: null,
            createdAt: now,
            updatedAt: now,
          };

      if (current) {
        db.prepare(`UPDATE inbox_items SET version=?, title=?, summary=?, current_draft_id=?, likely_noise=?, updated_at=?
          WHERE id=? AND version=?`).run(
          item.version,
          item.title,
          item.summary,
          item.currentDraftId,
          item.likelyNoise ? 1 : 0,
          item.updatedAt,
          item.id,
          current.version,
        );
      } else {
        insertInbox(db, item);
      }
      if (draft && draft.id !== previousDraft?.id) {
        insertDraft(db, draft);
        insertChange(db, {
          actor: 'hermes', mutationKey: draftMutationKey, entityKind: 'draft', entityId: draft.id,
          entityVersion: draft.revision, operation: 'upsert', snapshot: draftSnapshot(draft),
          details: { inboxId: item.id }, at: now,
        });
      }
      insertChange(db, {
        actor: 'hermes', mutationKey: proposalMutationKey, mutationHash: requestHash, entityKind: 'inbox', entityId: item.id,
        entityVersion: item.version, operation: current ? 'transition' : 'upsert', snapshot: inboxSnapshot(item),
        details: { proposalKey, draftOutcome }, at: now,
      });
      db.exec('COMMIT');
      return { outcome: current ? 'updated' : 'created', item, draft, draftOutcome };
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  function appendOwnerDraft(
    inboxId: string,
    expectedVersion: number,
    reply: ReplyEnvelope,
    now: string,
  ):
    | { outcome: 'updated'; item: InboxItemRow; draft: DraftRevision }
    | { outcome: 'not_found'; item: null }
    | { outcome: 'conflict' | 'not_email'; item: InboxItemRow } {
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = getInboxItem(inboxId);
      if (!current) {
        db.exec('COMMIT');
        return { outcome: 'not_found', item: null };
      }
      if (current.version !== expectedVersion) {
        db.exec('COMMIT');
        return { outcome: 'conflict', item: current };
      }
      if (current.state === 'resolved' || unsettledEmailSend(inboxId)) {
        db.exec('COMMIT');
        return { outcome: 'conflict', item: current };
      }
      if (!replyMatchesInboxSource(reply, current.source)) {
        db.exec('COMMIT');
        return { outcome: 'not_email', item: current };
      }
      const revisionRow = db.prepare('SELECT COALESCE(MAX(revision), 0) AS revision FROM reply_drafts WHERE inbox_id=?')
        .get(inboxId) as Record<string, unknown>;
      const revision = typeof revisionRow.revision === 'number' ? revisionRow.revision + 1 : 1;
      const draft: DraftRevision = {
        id: `draft-${randomUUID()}`,
        inboxId,
        revision,
        author: 'owner',
        reply,
        createdAt: now,
      };
      insertDraft(db, draft);
      const version = current.version + 1;
      db.prepare('UPDATE inbox_items SET version=?, current_draft_id=?, updated_at=? WHERE id=? AND version=?')
        .run(version, draft.id, now, inboxId, expectedVersion);
      const item = getInboxItem(inboxId);
      if (!item) throw new Error('Inbox item disappeared after draft update');
      insertChange(db, {
        actor: 'owner', mutationKey: `owner:draft:${draft.id}`, entityKind: 'draft', entityId: draft.id,
        entityVersion: draft.revision, operation: 'upsert', snapshot: draftSnapshot(draft),
        details: { inboxId }, at: now,
      });
      insertChange(db, {
        actor: 'owner', mutationKey: `owner:inbox-draft:${inboxId}:${version}`, entityKind: 'inbox', entityId: inboxId,
        entityVersion: version, operation: 'transition', snapshot: inboxSnapshot(item),
        details: { beforeDraftId: current.currentDraftId, afterDraftId: draft.id }, at: now,
      });
      db.exec('COMMIT');
      return { outcome: 'updated', item, draft };
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  function addLegacyProposal(
    idempotencyKey: string,
    requestHash: string,
    item: InboxItemRow,
    now: string,
  ): { created: boolean; conflict: boolean; item: InboxItemRow } {
    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = db.prepare('SELECT inbox_item_id, request_hash FROM agent_proposals WHERE idempotency_key=?')
        .get(idempotencyKey) as Record<string, unknown> | undefined;
      if (typeof existing?.inbox_item_id === 'string') {
        const current = getInboxItem(existing.inbox_item_id);
        if (!current) throw new Error('Proposal points to a missing Inbox item');
        db.exec('COMMIT');
        return { created: false, conflict: existing.request_hash !== requestHash, item: current };
      }
      insertInbox(db, item);
      db.prepare('INSERT INTO agent_proposals (idempotency_key, request_hash, inbox_item_id, created_at) VALUES (?, ?, ?, ?)')
        .run(idempotencyKey, requestHash, item.id, now);
      insertChange(db, {
        actor: 'hermes', mutationKey: `legacy-proposal:${idempotencyKey}`, entityKind: 'inbox',
        entityId: item.id, entityVersion: item.version, operation: 'upsert', snapshot: inboxSnapshot(item),
        details: { requestHash }, at: now,
      });
      db.exec('COMMIT');
      return { created: true, conflict: false, item };
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  return {
    listInboxItems,
    getInboxItem,
    wakeDueInboxItems,
    listDrafts,
    getDraft,
    updateInboxDecision,
    appendCaptureInbox,
    upsertHermesInbox,
    appendOwnerDraft,
    addLegacyProposal,
  };
}
