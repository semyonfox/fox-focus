import { apiFetch } from "./api-transport.ts";
import { isRecord } from "./model.ts";
import { isNullableUtcInstant, isUtcInstant } from "./row-model.ts";

export type YesNo = "yes" | "no";

// the question, pick and reason never change after posting. A new wording is a new card
export type AgentQuestion = {
  id: string;
  agent: string;
  question: string;
  pick: YesNo;
  reason: string;
  answer: YesNo | null;
  note: string | null;
  createdAt: string;
  answeredAt: string | null;
  usedAt: string | null;
  withdrawnAt: string | null;
};

export const QUESTION_LIMIT = 500;
export const REASON_LIMIT = 500;
export const NOTE_LIMIT = 500;

export const isYesNo = (value: unknown): value is YesNo => value === "yes" || value === "no";

export function isAgentQuestion(value: unknown): value is AgentQuestion {
  return isRecord(value) && typeof value.id === "string" && typeof value.agent === "string" &&
    typeof value.question === "string" && isYesNo(value.pick) && typeof value.reason === "string" &&
    (value.answer === null || isYesNo(value.answer)) && (value.note === null || typeof value.note === "string") &&
    isUtcInstant(value.createdAt) && isNullableUtcInstant(value.answeredAt) &&
    isNullableUtcInstant(value.usedAt) && isNullableUtcInstant(value.withdrawnAt) &&
    (value.answer === null) === (value.answeredAt === null);
}

// an older server sends no questions at all
export function parseQuestions(value: unknown): AgentQuestion[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(isAgentQuestion)) throw new Error("Could not load agent questions");
  return value;
}

export const openQuestions = (questions: readonly AgentQuestion[]) =>
  questions.filter(question => question.answer === null && question.withdrawnAt === null)
    .sort((first, second) => first.createdAt.localeCompare(second.createdAt) || first.id.localeCompare(second.id));

// an answer stays on its card until the agent collects it, or for a day if it never does
export function questionShelves(questions: readonly AgentQuestion[], now = Date.now()): { cards: AgentQuestion[]; answered: AgentQuestion[] } {
  const done = questions.filter(question => question.answeredAt !== null)
    .sort((first, second) => (second.answeredAt ?? "").localeCompare(first.answeredAt ?? "") || first.id.localeCompare(second.id));
  const waiting = (question: AgentQuestion) => question.usedAt === null && now - Date.parse(question.answeredAt ?? "") < 86_400_000;
  return { cards: [...openQuestions(questions), ...done.filter(waiting)], answered: done.filter(question => !waiting(question)) };
}

export const yesNoLabel = (value: YesNo) => value === "yes" ? "Yes" : "No";

export async function answerQuestion(question: AgentQuestion, answer: YesNo, note: string): Promise<void> {
  const response = await apiFetch(`/api/v1/questions/${encodeURIComponent(question.id)}/answer`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ answer, note: note.trim() || null }),
  });
  if (response.ok) return;
  let value: unknown = null;
  try { value = await response.json(); } catch {}
  throw new Error(isRecord(value) && typeof value.error === "string" ? value.error : "Your answer was not saved. Try again.");
}
