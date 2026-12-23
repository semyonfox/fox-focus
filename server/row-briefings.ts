import type { DatabaseSync } from 'node:sqlite';
import { isDateKey } from '../src/calendar-time.ts';
import { isUtcInstant, type BriefingRow, type BriefingUpsertInput } from '../src/row-model.ts';
import { canonicalHash, canonicalJson } from './canonical-json.ts';
import { prepareCached, rollbackOpenTransaction } from './db-perf.ts';
import { listBriefingsFast } from './row-readers.ts';
import { briefingFromSql, briefingSnapshot } from './row-records.ts';
import { insertChange } from './row-writes.ts';

type BriefingUpsertResult =
  | { outcome: 'created' | 'updated' | 'replayed'; briefing: BriefingRow }
  | { outcome: 'conflict'; current: BriefingRow | null }
  | { outcome: 'expired'; current: BriefingRow | null };

export function createBriefingRows(db: DatabaseSync) {
  function getBriefing(day: string): BriefingRow | null {
    const row = prepareCached(db, 'SELECT * FROM briefings WHERE day=?').get(day) as Record<string, unknown> | undefined;
    return row ? briefingFromSql(row) : null;
  }

  function listBriefings(): BriefingRow[] {
    return listBriefingsFast(db);
  }

  function upsertBriefing(
    day: string,
    input: BriefingUpsertInput,
    now: string,
  ): BriefingUpsertResult {
    if (!isDateKey(day) || !isUtcInstant(input.expiresAt) || !isUtcInstant(now)) {
      throw new Error('Invalid briefing date');
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = getBriefing(day);
      const content = { entries: input.entries, expiresAt: input.expiresAt };
      if (current && canonicalHash({ entries: current.entries, expiresAt: current.expiresAt }) === canonicalHash(content)) {
        db.exec('COMMIT');
        return { outcome: 'replayed', briefing: current };
      }
      if (Date.parse(input.expiresAt) <= Date.parse(now)) {
        db.exec('COMMIT');
        return { outcome: 'expired', current };
      }
      if ((!current && input.expectedVersion !== null) ||
        (current && current.version !== input.expectedVersion)) {
        db.exec('COMMIT');
        return { outcome: 'conflict', current };
      }
      const version = (current?.version ?? 0) + 1;
      if (current) {
        const result = db.prepare(`UPDATE briefings SET version=?, entries_json=?, expires_at=?, updated_at=?
          WHERE day=? AND version=?`).run(
          version, canonicalJson(input.entries), input.expiresAt, now, day, current.version,
        );
        if (result.changes !== 1) throw new Error('Briefing changed during update');
      } else {
        db.prepare(`INSERT INTO briefings (day, version, entries_json, expires_at, created_at, updated_at)
          VALUES (?, 1, ?, ?, ?, ?)`).run(day, canonicalJson(input.entries), input.expiresAt, now, now);
      }
      const briefing = getBriefing(day);
      if (!briefing) throw new Error('Briefing disappeared after upsert');
      insertChange(db, {
        actor: 'hermes', mutationKey: `hermes:briefing:${day}:${version}`, entityKind: 'briefing', entityId: day,
        entityVersion: version, operation: 'upsert', snapshot: briefingSnapshot(briefing),
        details: { expectedVersion: input.expectedVersion }, at: now,
      });
      db.exec('COMMIT');
      return { outcome: current ? 'updated' : 'created', briefing };
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  return { listBriefings, upsertBriefing };
}
