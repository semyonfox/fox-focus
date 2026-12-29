import { Bell, ChevronDown, ListTodo, Newspaper } from "lucide-react";
import type { BriefingEntry, BriefingRow } from "./row-model.ts";
import { relativeTime } from "./work-threads.ts";
import { formatDublinInstant } from "./workspace-format.ts";

export function TodayBriefing({ briefing, open, onToggle, onTask }: {
  briefing: BriefingRow;
  open: boolean;
  onToggle: () => void;
  onTask: (entry: BriefingEntry, withReminder: boolean) => void;
}) {
  const news = briefing.entries.filter((entry) => entry.kind === "news").length;
  const events = briefing.entries.filter((entry) => entry.kind === "event").length;
  return <article className={`pane today-briefing${open ? " today-briefing--open" : ""}`}>
    <button className="today-briefing-toggle" type="button" aria-expanded={open} onClick={onToggle}>
      <span className="today-briefing-title"><Newspaper size={14} /><strong>Briefing</strong><small>{relativeTime(briefing.updatedAt)}</small></span>
      <span className="today-briefing-counts">{[
        news ? `${news} news` : "",
        events ? `${events} event${events === 1 ? "" : "s"}` : "",
      ].filter(Boolean).join(" · ")}</span>
      <ChevronDown size={14} />
    </button>
    {open ? <div className="today-briefing-entries">
      {briefing.entries.map((entry, index) => <article className="today-briefing-entry" key={`${entry.kind}:${entry.title}:${index}`}>
        <i className={`inbox-thread-dot inbox-thread-dot--${entry.kind === "event" ? "working" : "settled"}`} />
        <div className="today-briefing-copy">
          <header><span>{entry.kind}</span>{entry.startsAt ? <time dateTime={entry.startsAt}>{formatDublinInstant(entry.startsAt)}</time> : null}</header>
          <strong>{entry.url ? <a href={entry.url} target="_blank" rel="noreferrer">{entry.title}</a> : entry.title}</strong>
          {entry.summary ? <p>{entry.summary}</p> : null}
        </div>
        <div className="today-briefing-actions">
          <button type="button" onClick={() => onTask(entry, false)}><ListTodo size={12} /> Save as task</button>
          <button type="button" onClick={() => onTask(entry, true)}><Bell size={12} /> Remind me</button>
        </div>
      </article>)}
      {!briefing.entries.length ? <p className="empty-line">No briefing items.</p> : null}
    </div> : null}
  </article>;
}
