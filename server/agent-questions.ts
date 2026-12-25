import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { isAgentQuestion, isYesNo, NOTE_LIMIT, QUESTION_LIMIT, REASON_LIMIT, type AgentQuestion, type YesNo } from '../src/agent-questions.ts';
import { isRecord } from '../src/model.ts';
import { prepareCached, rollbackOpenTransaction } from './db-perf.ts';
import { readJsonBody } from './json-body.ts';

export const OPEN_CARD_LIMIT = 5;
const ANSWERED_SHOWN = 30;

type NewCard = { question: string; pick: YesNo; reason: string; replaces: string | null };

type AskResult =
  | { outcome: 'posted' | 'already_open'; card: AgentQuestion }
  | { outcome: 'too_many' }
  | { outcome: 'cannot_replace' };

type CollectResult =
  | { outcome: 'answered' | 'waiting' | 'used' | 'withdrawn'; card: AgentQuestion }
  | { outcome: 'not_found' };

function fromSql(row: Record<string, unknown> | undefined): AgentQuestion | null {
  if (!row) return null;
  const card = {
    id: row.id, agent: row.agent, question: row.question, pick: row.pick, reason: row.reason, answer: row.answer, note: row.note,
    createdAt: row.created_at, answeredAt: row.answered_at, usedAt: row.used_at, withdrawnAt: row.withdrawn_at,
  };
  return isAgentQuestion(card) ? card : null;
}

export function createAgentQuestionStore(db: DatabaseSync) {
  // the triggers hold the rule that a tap answers one fixed text, once, whatever the code above them does
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_questions (
      id TEXT PRIMARY KEY,
      agent TEXT NOT NULL CHECK(length(agent) BETWEEN 1 AND 40),
      question TEXT NOT NULL CHECK(length(question) BETWEEN 1 AND ${QUESTION_LIMIT}),
      pick TEXT NOT NULL CHECK(pick IN ('yes', 'no')),
      reason TEXT NOT NULL CHECK(length(reason) BETWEEN 1 AND ${REASON_LIMIT}),
      answer TEXT CHECK(answer IS NULL OR answer IN ('yes', 'no')),
      note TEXT CHECK(note IS NULL OR length(note) BETWEEN 1 AND ${NOTE_LIMIT}),
      created_at TEXT NOT NULL,
      answered_at TEXT,
      used_at TEXT,
      withdrawn_at TEXT,
      CHECK((answer IS NULL)=(answered_at IS NULL)),
      CHECK(note IS NULL OR answer IS NOT NULL),
      CHECK(used_at IS NULL OR answer IS NOT NULL),
      CHECK(withdrawn_at IS NULL OR answer IS NULL)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS agent_questions_open
      ON agent_questions(agent, created_at) WHERE answer IS NULL AND withdrawn_at IS NULL;
    CREATE INDEX IF NOT EXISTS agent_questions_answered ON agent_questions(answered_at) WHERE answered_at IS NOT NULL;
    CREATE TRIGGER IF NOT EXISTS agent_questions_text_fixed BEFORE UPDATE ON agent_questions
    WHEN OLD.id<>NEW.id OR OLD.agent<>NEW.agent OR OLD.question<>NEW.question OR OLD.pick<>NEW.pick OR
      OLD.reason<>NEW.reason OR OLD.created_at<>NEW.created_at
    BEGIN SELECT RAISE(ABORT, 'a posted question cannot change'); END;
    CREATE TRIGGER IF NOT EXISTS agent_questions_answer_fixed BEFORE UPDATE ON agent_questions
    WHEN (OLD.answer IS NOT NULL AND (OLD.answer IS NOT NEW.answer OR OLD.note IS NOT NEW.note OR OLD.answered_at IS NOT NEW.answered_at)) OR
      (OLD.used_at IS NOT NULL AND OLD.used_at IS NOT NEW.used_at) OR
      (OLD.withdrawn_at IS NOT NULL AND OLD.withdrawn_at IS NOT NEW.withdrawn_at)
    BEGIN SELECT RAISE(ABORT, 'an answer cannot change'); END;
    CREATE TRIGGER IF NOT EXISTS agent_questions_kept BEFORE DELETE ON agent_questions
    BEGIN SELECT RAISE(ABORT, 'question history is retained'); END;
  `);

  function get(id: string): AgentQuestion | null {
    return fromSql(prepareCached(db, 'SELECT * FROM agent_questions WHERE id=?').get(id) as Record<string, unknown> | undefined);
  }

  function ask(agent: string, input: NewCard, now: string): AskResult {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = post(agent, input, now);
      db.exec(result.outcome === 'posted' ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  function post(agent: string, input: NewCard, now: string): AskResult {
    // a retry after a lost response finds the card it already posted
    const same = fromSql(prepareCached(db, `SELECT * FROM agent_questions
      WHERE agent=? AND question=? AND pick=? AND reason=? AND answer IS NULL AND withdrawn_at IS NULL`)
      .get(agent, input.question, input.pick, input.reason) as Record<string, unknown> | undefined);
    if (same) return { outcome: 'already_open', card: same };
    if (input.replaces !== null) {
      const withdrawn = prepareCached(db, `UPDATE agent_questions SET withdrawn_at=?
        WHERE id=? AND agent=? AND answer IS NULL AND withdrawn_at IS NULL`).run(now, input.replaces, agent);
      if (withdrawn.changes !== 1) return { outcome: 'cannot_replace' };
    }
    const open = prepareCached(db, `SELECT count(*) AS open FROM agent_questions
      WHERE agent=? AND answer IS NULL AND withdrawn_at IS NULL`).get(agent) as Record<string, unknown> | undefined;
    if (Number(open?.open) >= OPEN_CARD_LIMIT) return { outcome: 'too_many' };
    const id = randomUUID();
    prepareCached(db, 'INSERT INTO agent_questions (id, agent, question, pick, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, agent, input.question, input.pick, input.reason, now);
    const card = get(id);
    if (!card) throw new Error('The posted question could not be read back');
    return { outcome: 'posted', card };
  }

  // the conditional update hands an answer to one caller only, even when two ask at once
  function collect(agent: string, id: string, now: string): CollectResult {
    const taken = prepareCached(db, 'UPDATE agent_questions SET used_at=? WHERE id=? AND agent=? AND answer IS NOT NULL AND used_at IS NULL')
      .run(now, id, agent);
    const card = get(id);
    if (!card || card.agent !== agent) return { outcome: 'not_found' };
    if (taken.changes === 1) return { outcome: 'answered', card };
    return { outcome: card.usedAt ? 'used' : card.withdrawnAt ? 'withdrawn' : 'waiting', card };
  }

  function answer(id: string, value: YesNo, note: string | null, now: string): { saved: boolean; card: AgentQuestion | null } {
    const result = prepareCached(db, `UPDATE agent_questions SET answer=?, note=?, answered_at=?
      WHERE id=? AND answer IS NULL AND withdrawn_at IS NULL`).run(value, note, now, id);
    return { saved: result.changes === 1, card: get(id) };
  }

  function list(): AgentQuestion[] {
    const rows = [
      ...prepareCached(db, 'SELECT * FROM agent_questions WHERE answer IS NULL AND withdrawn_at IS NULL ORDER BY created_at, id').all(),
      ...prepareCached(db, 'SELECT * FROM agent_questions WHERE answered_at IS NOT NULL ORDER BY answered_at DESC, id LIMIT ?').all(ANSWERED_SHOWN),
    ] as Record<string, unknown>[];
    return rows.flatMap(row => fromSql(row) ?? []);
  }

  return { ask, collect, answer, list };
}

export type AgentQuestionStore = ReturnType<typeof createAgentQuestionStore>;

// mounted under /api, so only the workspace password or a remembered device reaches it
export function questionRoutes(questions: AgentQuestionStore, now: () => Date) {
  const routes = new Hono();
  routes.post('/:id/answer', async (c) => {
    const body = await readJsonBody(c);
    if (body instanceof Response) return body;
    if (!isRecord(body) || !isYesNo(body.answer) || !(body.note === null || typeof body.note === 'string')) {
      return c.json({ error: 'Answer yes or no' }, 400);
    }
    const note = body.note?.trim() || null;
    if (note && note.length > NOTE_LIMIT) return c.json({ error: `Keep the note under ${NOTE_LIMIT} characters` }, 400);
    const { saved, card } = questions.answer(c.req.param('id'), body.answer, note, now().toISOString());
    if (!card) return c.json({ error: 'That question no longer exists' }, 404);
    if (saved) return c.json({ question: card });
    // the same tap sent twice is not a conflict
    if (card.answer === body.answer && card.note === note) return c.json({ question: card });
    return c.json({
      error: card.withdrawnAt
        ? `${card.agent} replaced this question before you answered. Nothing was saved.`
        : 'You already answered this question. The first answer stands.',
      question: card,
    }, 409);
  });
  return routes;
}
