import type { Task } from "./model.ts";
import { formatDublinDateKey } from "./calendar-time.ts";

export function TodayHeading({ date, suggestion, onReview }: {
  date: string;
  suggestion: { task: Task; time: string } | null;
  onReview: (task: Task, time: string) => void;
}) {
  return <header className="workspace-heading today-heading">
    <div>
      <p className="eyebrow">{formatDublinDateKey(date, { weekday: "long", day: "numeric", month: "long" })}</p>
      <h1 id="today-heading">Today</h1>
      {suggestion ? <p className="today-suggestion">
        <b>{suggestion.time}</b> <strong title={suggestion.task.title}>{suggestion.task.title}</strong> <span aria-hidden="true">·</span>{" "}
        <button type="button" onClick={() => onReview(suggestion.task, suggestion.time)}>Review plan</button>
      </p> : <p>A short view of what needs your attention now.</p>}
    </div>
  </header>;
}
