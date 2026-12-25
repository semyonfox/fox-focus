import { useId, useState } from "react";
import { ChevronDown } from "lucide-react";
import { answerQuestion, NOTE_LIMIT, questionShelves, yesNoLabel, type AgentQuestion, type YesNo } from "./agent-questions.ts";
import { relativeTime } from "./work-threads.ts";
import "./agent-questions.css";

function Feedback({ question }: { question: AgentQuestion }) {
  if (!question.answer || !question.answeredAt) return null;
  return <div className="question-feedback" role="status">
    <p><strong>You said {yesNoLabel(question.answer)}</strong>{question.note ? <span>{question.note}</span> : null}</p>
    <small>{question.usedAt ? `${question.agent} has your answer` : `Waiting for ${question.agent} to pick it up`} · {relativeTime(question.answeredAt)}</small>
  </div>;
}

function QuestionCard({ question, onAnswered }: { question: AgentQuestion; onAnswered: () => Promise<void> }) {
  const [note, setNote] = useState("");
  const [sending, setSending] = useState<YesNo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const noteId = useId();

  async function answer(value: YesNo) {
    if (sending) return;
    setSending(value);
    setError(null);
    try {
      await answerQuestion(question, value, note);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Your answer was not saved. Try again.");
    }
    // the next poll catches up if this refresh fails
    try { await onAnswered(); } catch {}
    setSending(null);
  }

  return <article className="question-card" id={`question-${question.id}`} aria-label={`Question from ${question.agent}`}>
    <header><span>{question.agent}</span><time dateTime={question.createdAt}>{relativeTime(question.createdAt)}</time></header>
    <h3>{question.question}</h3>
    <p className="question-reason"><strong>Suggests {yesNoLabel(question.pick)}.</strong> {question.reason}</p>
    {question.answer ? <Feedback question={question} /> : <>
      {error ? <p className="question-error" role="alert">{error}</p> : null}
      <div className="question-controls">
        <label className="sr-only" htmlFor={noteId}>Note for {question.agent}</label>
        <input id={noteId} value={note} maxLength={NOTE_LIMIT} disabled={sending !== null} placeholder="Add a note (optional)" autoComplete="off" onChange={event => setNote(event.target.value)} />
        {(["no", "yes"] as const).map(value => <button key={value} type="button" disabled={sending !== null}
          className="secondary-action" onClick={() => { void answer(value); }}>{sending === value ? "Saving" : yesNoLabel(value)}</button>)}
      </div>
    </>}
  </article>;
}

export function AgentQuestions({ questions, onAnswered }: { questions: AgentQuestion[]; onAnswered: () => Promise<void> }) {
  const [showAnswered, setShowAnswered] = useState(false);
  const { cards, answered } = questionShelves(questions);
  if (!cards.length && !answered.length) return null;
  return <section className="agent-questions" id="agent-questions" aria-label="Questions from your agents">
    {cards.map(question => <QuestionCard key={question.id} question={question} onAnswered={onAnswered} />)}
    {answered.length ? <button className="question-shelf" type="button" aria-expanded={showAnswered} onClick={() => setShowAnswered(shown => !shown)}>
      Earlier answers ({answered.length}) <ChevronDown size={12} aria-hidden />
    </button> : null}
    {showAnswered ? answered.map(question => <QuestionCard key={question.id} question={question} onAnswered={onAnswered} />) : null}
  </section>;
}
