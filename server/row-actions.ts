import type { DatabaseSync } from 'node:sqlite';
import type { ActionRow } from '../src/row-model.ts';
import { canonicalJson } from './canonical-json.ts';
import { prepareCached } from './db-perf.ts';
import { actionFromSql } from './row-action-records.ts';

export function createActionRows(db: DatabaseSync) {
  function listActions(states?: readonly ActionRow['state'][]): ActionRow[] {
    if (states && states.length === 0) return [];
    const rows = (states
      ? prepareCached(db, `SELECT * FROM actions WHERE state IN (${states.map(() => '?').join(',')}) ORDER BY created_at, id`).all(...states)
      : prepareCached(db, 'SELECT * FROM actions ORDER BY created_at, id').all()) as Record<string, unknown>[];
    const out: ActionRow[] = [];
    for (let i = 0; i < rows.length; i += 1) {
      const action = actionFromSql(rows[i]!);
      if (action) out.push(action);
    }
    return out;
  }

  function getAction(id: string): ActionRow | null {
    const row = prepareCached(db, 'SELECT * FROM actions WHERE id=?').get(id) as Record<string, unknown> | undefined;
    return row ? actionFromSql(row) : null;
  }

  function unsettledEmailSend(inboxId: string): ActionRow | null {
    const row = prepareCached(db, `SELECT * FROM actions
      WHERE kind='email-send' AND inbox_id=? AND state IN ('queued', 'running', 'unknown')
      ORDER BY created_at DESC, id DESC LIMIT 1`).get(inboxId) as Record<string, unknown> | undefined;
    const action = row ? actionFromSql(row) : null;
    return action?.payload.kind === 'email-send' ? action : null;
  }

  function insertApprovedAction(action: ActionRow): void {
    db.prepare(`INSERT INTO actions (
      id, version, kind, task_id, inbox_id, operation_key, request_hash, payload_json, approval_json,
      state, attempt_count, next_attempt_at, claim_id, lease_until, receipt_json, error, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      action.id,
      action.version,
      action.payload.kind,
      'taskId' in action.payload ? action.payload.taskId : null,
      'inboxId' in action.payload ? action.payload.inboxId : null,
      action.operationKey,
      action.requestHash,
      canonicalJson(action.payload),
      canonicalJson(action.approval),
      action.state,
      action.attemptCount,
      action.nextAttemptAt,
      action.claimId,
      action.leaseUntil,
      action.receipt ? canonicalJson(action.receipt) : null,
      action.error,
      action.createdAt,
      action.updatedAt,
    );
  }

  return { listActions, getAction, unsettledEmailSend, insertApprovedAction };
}
