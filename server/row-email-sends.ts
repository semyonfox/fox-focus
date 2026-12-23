import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  ActionRow,
  DraftRevision,
  EmailSendPayload,
  EmailSendReceiptInput,
  InboxItemRow,
} from '../src/row-model.ts';
import { canonicalHash, canonicalJson, emailSendPayloadHash } from './canonical-json.ts';
import { rollbackOpenTransaction } from './db-perf.ts';
import { createActionRows } from './row-actions.ts';
import { createInboxRows } from './row-inbox.ts';
import { actionFromSql, actionSnapshot } from './row-action-records.ts';
import { inboxSnapshot } from './row-records.ts';
import { replyMatchesInboxSource } from './row-setup.ts';
import { insertChange } from './row-writes.ts';

type EmailSendAction = ActionRow & { payload: EmailSendPayload };

type EmailSendQueueResult =
  | { outcome: 'queued' | 'replayed'; action: EmailSendAction; item: InboxItemRow }
  | { outcome: 'not_found'; item: null }
  | { outcome: 'conflict' | 'not_email' | 'invalid_draft' | 'unavailable'; item: InboxItemRow };

type EmailSendClaimResult =
  | { outcome: 'claimed'; action: EmailSendAction; mode: 'send' | 'reconcile'; claimId: string }
  | { outcome: 'not_found'; action: null }
  | { outcome: 'disabled' | 'unavailable'; action: EmailSendAction };

type EmailSendSettlementResult =
  | { outcome: 'settled' | 'replayed'; action: EmailSendAction; item: InboxItemRow }
  | { outcome: 'not_found'; action: null }
  | { outcome: 'invalid_claim' | 'hash_mismatch' | 'receipt_conflict' | 'invalid_receipt'; action: EmailSendAction };

export function createEmailSendRows(db: DatabaseSync) {
  const { getAction, insertApprovedAction, unsettledEmailSend } = createActionRows(db);
  const { getDraft, getInboxItem } = createInboxRows(db);

  function emailSendApprovalText(draft: DraftRevision, payloadHash: string): string {
    const reply = draft.reply;
    const list = (values: string[]) => values.length ? values.map(value => `  - ${value}`).join('\n') : '  - none';
    return [
      `Send approved email draft ${draft.id} (revision ${draft.revision}).`,
      `Payload hash: ${payloadHash}`,
      `Account: ${reply.accountId}`,
      `Thread: ${reply.threadId}`,
      `Reply-to message: ${reply.replyToMessageId}`,
      `In-Reply-To: ${reply.inReplyTo}`,
      'References:',
      list(reply.references),
      `From: ${reply.from}`,
      'To:',
      list(reply.to),
      'Cc:',
      list(reply.cc),
      'Bcc:',
      list(reply.bcc),
      `Subject: ${reply.subject}`,
      'Body:',
      reply.bodyText,
    ].join('\n');
  }

  function queueEmailSendAction(
    inboxId: string,
    expectedVersion: number,
    draftId: string,
    now: string,
  ): EmailSendQueueResult {
    db.exec('BEGIN IMMEDIATE');
    try {
      const item = getInboxItem(inboxId);
      if (!item) {
        db.exec('COMMIT');
        return { outcome: 'not_found', item: null };
      }
      const operationKey = `email-send:${draftId}`;
      const replayRow = db.prepare('SELECT * FROM actions WHERE operation_key=?').get(operationKey) as
        Record<string, unknown> | undefined;
      const replay = replayRow ? actionFromSql(replayRow) : null;
      if (replay?.payload.kind === 'email-send' && replay.payload.inboxId === inboxId && replay.payload.draftId === draftId) {
        db.exec('COMMIT');
        return { outcome: 'replayed', action: replay as EmailSendAction, item };
      }
      if (replay) {
        db.exec('COMMIT');
        return { outcome: 'unavailable', item };
      }
      if (item.version !== expectedVersion || item.state === 'resolved') {
        db.exec('COMMIT');
        return { outcome: 'conflict', item };
      }
      if (item.source.kind !== 'email') {
        db.exec('COMMIT');
        return { outcome: 'not_email', item };
      }
      const draft = item.currentDraftId === draftId ? getDraft(draftId) : null;
      if (!draft || draft.inboxId !== item.id || !replyMatchesInboxSource(draft.reply, item.source) ||
        draft.reply.to.length + draft.reply.cc.length + draft.reply.bcc.length === 0) {
        db.exec('COMMIT');
        return { outcome: 'invalid_draft', item };
      }
      if (unsettledEmailSend(inboxId)) {
        db.exec('COMMIT');
        return { outcome: 'unavailable', item };
      }
      const payloadHash = emailSendPayloadHash({ inboxId, draftId, reply: draft.reply });
      const payload: EmailSendPayload = { kind: 'email-send', inboxId, draftId, reply: draft.reply, payloadHash };
      const action: EmailSendAction = {
        id: randomUUID(),
        version: 1,
        payload,
        operationKey,
        requestHash: canonicalHash(payload),
        approval: { actor: 'owner', at: now, previewText: emailSendApprovalText(draft, payloadHash) },
        state: 'queued',
        attemptCount: 0,
        nextAttemptAt: null,
        claimId: null,
        leaseUntil: null,
        receipt: null,
        error: null,
        createdAt: now,
        updatedAt: now,
      };
      insertApprovedAction(action);
      insertChange(db, {
        actor: 'owner', mutationKey: `owner:action:${action.id}:1`, entityKind: 'action', entityId: action.id,
        entityVersion: 1, operation: 'upsert', snapshot: actionSnapshot(action),
        details: { inboxId, draftId, payloadHash, exactEnvelopeApproval: true }, at: now,
      });
      db.exec('COMMIT');
      return { outcome: 'queued', action, item };
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  function markEmailSendUnknown(action: EmailSendAction, now: string): EmailSendAction {
    const version = action.version + 1;
    const result = db.prepare(`UPDATE actions SET version=?, state='unknown', next_attempt_at=NULL, claim_id=NULL,
      lease_until=NULL, error=?, updated_at=? WHERE id=? AND version=? AND state='running'`).run(
      version,
      'The send lease expired after dispatch may have begun. Reconciliation is required and sending again is forbidden.',
      now,
      action.id,
      action.version,
    );
    if (result.changes !== 1) throw new Error('Email send changed while its expired lease was being recovered');
    const next = getAction(action.id);
    if (!next || next.payload.kind !== 'email-send') throw new Error('Recovered email send disappeared');
    insertChange(db, {
      actor: 'system', mutationKey: `system:email-send-expired:${action.id}:${version}`, entityKind: 'action',
      entityId: action.id, entityVersion: version, operation: 'transition', snapshot: actionSnapshot(next),
      details: { before: 'running', after: 'unknown', recovery: 'expired-lease', resendAllowed: false }, at: now,
    });
    return next as EmailSendAction;
  }

  function recoverExpiredEmailSendActions(now: string): number {
    db.exec('BEGIN IMMEDIATE');
    try {
      const rows = db.prepare(`SELECT * FROM actions WHERE kind='email-send' AND state='running'
        AND lease_until IS NOT NULL AND lease_until<=?`).all(now) as Record<string, unknown>[];
      let recovered = 0;
      for (const row of rows) {
        const action = actionFromSql(row);
        if (!action || action.payload.kind !== 'email-send') continue;
        markEmailSendUnknown(action as EmailSendAction, now);
        recovered += 1;
      }
      db.exec('COMMIT');
      return recovered;
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  function claimEmailSendAction(
    id: string,
    now: string,
    leaseMilliseconds: number,
    sendingEnabled: boolean,
  ): EmailSendClaimResult {
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = getAction(id);
      if (!current || current.payload.kind !== 'email-send') {
        db.exec('COMMIT');
        return { outcome: 'not_found', action: null };
      }
      let action = current as EmailSendAction;
      if (action.state === 'running' && action.leaseUntil !== null && action.leaseUntil <= now) {
        action = markEmailSendUnknown(action, now);
        db.exec('COMMIT');
        return { outcome: 'unavailable', action };
      }
      if (action.state === 'queued' && !sendingEnabled) {
        db.exec('COMMIT');
        return { outcome: 'disabled', action };
      }
      if (action.state !== 'queued' && action.state !== 'unknown') {
        db.exec('COMMIT');
        return { outcome: 'unavailable', action };
      }
      const mode = action.state === 'unknown' ? 'reconcile' as const : 'send' as const;
      const claimId = randomUUID();
      const leaseUntil = new Date(Date.parse(now) + leaseMilliseconds).toISOString();
      const version = action.version + 1;
      const result = db.prepare(`UPDATE actions SET version=?, state='running', attempt_count=attempt_count+1,
        next_attempt_at=NULL, claim_id=?, lease_until=?, error=NULL, updated_at=?
        WHERE id=? AND version=? AND state=?`).run(
        version, claimId, leaseUntil, now, action.id, action.version, action.state,
      );
      if (result.changes !== 1) throw new Error('Email send changed while Hermes was claiming it');
      const claimed = getAction(action.id);
      if (!claimed || claimed.payload.kind !== 'email-send') throw new Error('Claimed email send disappeared');
      insertChange(db, {
        actor: 'hermes', mutationKey: `hermes:email-send-claim:${action.id}:${claimId}`, entityKind: 'action',
        entityId: action.id, entityVersion: version, operation: 'transition', snapshot: actionSnapshot(claimed),
        details: { before: action.state, after: 'running', mode, attempt: claimed.attemptCount }, at: now,
      });
      db.exec('COMMIT');
      return { outcome: 'claimed', action: claimed as EmailSendAction, mode, claimId };
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  function settleEmailSendAction(
    id: string,
    claimId: string,
    input: EmailSendReceiptInput,
    now: string,
  ): EmailSendSettlementResult {
    const resultHash = canonicalHash(input);
    const mutationKey = `hermes:email-send-result:${id}:${claimId}`;
    db.exec('BEGIN IMMEDIATE');
    try {
      const replay = db.prepare('SELECT mutation_hash FROM changes WHERE mutation_key=?').get(mutationKey) as
        Record<string, unknown> | undefined;
      const current = getAction(id);
      if (!current || current.payload.kind !== 'email-send') {
        db.exec('COMMIT');
        return { outcome: 'not_found', action: null };
      }
      let action = current as EmailSendAction;
      if (replay) {
        if (replay.mutation_hash !== resultHash) {
          db.exec('COMMIT');
          return { outcome: 'receipt_conflict', action };
        }
        const item = getInboxItem(action.payload.inboxId);
        if (!item) throw new Error('Email receipt replay points to a missing Inbox item');
        db.exec('COMMIT');
        return { outcome: 'replayed', action, item };
      }
      if (action.state === 'running' && action.leaseUntil !== null && action.leaseUntil <= now) {
        action = markEmailSendUnknown(action, now);
        db.exec('COMMIT');
        return { outcome: 'invalid_claim', action };
      }
      if (action.state !== 'running' || action.claimId !== claimId || action.leaseUntil === null) {
        db.exec('COMMIT');
        return { outcome: 'invalid_claim', action };
      }
      if (input.payloadHash !== action.payload.payloadHash) {
        db.exec('COMMIT');
        return { outcome: 'hash_mismatch', action };
      }
      if (input.providerThreadId !== action.payload.reply.threadId ||
        input.providerMessageId === action.payload.reply.replyToMessageId) {
        db.exec('COMMIT');
        return { outcome: 'invalid_receipt', action };
      }
      const item = getInboxItem(action.payload.inboxId);
      if (!item) throw new Error('Email send points to a missing Inbox item');
      const actionVersion = action.version + 1;
      const receipt = { ...input, receivedAt: now };
      const actionResult = db.prepare(`UPDATE actions SET version=?, state='succeeded', next_attempt_at=NULL,
        claim_id=NULL, lease_until=NULL, receipt_json=?, error=NULL, updated_at=?
        WHERE id=? AND version=? AND state='running' AND claim_id=?`).run(
        actionVersion, canonicalJson(receipt), now, action.id, action.version, claimId,
      );
      if (actionResult.changes !== 1) throw new Error('Email send changed while its receipt was being stored');
      const settled = getAction(action.id);
      if (!settled || settled.payload.kind !== 'email-send') throw new Error('Settled email send disappeared');
      const inboxVersion = item.version + 1;
      const inboxResult = db.prepare(`UPDATE inbox_items SET version=?, state='resolved', outcome='sent',
        snoozed_until=NULL, updated_at=? WHERE id=? AND version=?`).run(inboxVersion, now, item.id, item.version);
      if (inboxResult.changes !== 1) throw new Error('Inbox item changed while its email receipt was being stored');
      const resolved = getInboxItem(item.id);
      if (!resolved) throw new Error('Sent Inbox item disappeared');
      insertChange(db, {
        actor: 'hermes', mutationKey, mutationHash: resultHash, entityKind: 'action', entityId: action.id,
        entityVersion: actionVersion, operation: 'transition', snapshot: actionSnapshot(settled),
        details: {
          before: 'running', after: 'succeeded', inboxId: item.id, inboxVersion,
          payloadHash: action.payload.payloadHash, providerMessageId: input.providerMessageId,
        }, at: now,
      });
      insertChange(db, {
        actor: 'hermes', mutationKey: `hermes:inbox-sent:${action.id}:${inboxVersion}`, entityKind: 'inbox',
        entityId: item.id, entityVersion: inboxVersion, operation: 'transition', snapshot: inboxSnapshot(resolved),
        details: { before: item.state, after: 'resolved', outcome: 'sent', actionId: action.id }, at: now,
      });
      db.exec('COMMIT');
      return { outcome: 'settled', action: settled as EmailSendAction, item: resolved };
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  return { queueEmailSendAction, recoverExpiredEmailSendActions, claimEmailSendAction, settleEmailSendAction };
}
