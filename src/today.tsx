import { PaneHeader } from "./workspace-shell.tsx";
import { ArrowRightLeft, Bell, CalendarDays, CalendarPlus, ChevronDown, ChevronRight, Clock3, ListTodo, Newspaper } from "lucide-react";
import { useState } from "react";
import { eventTimeValue, nextTaskSlot, type TimedBlock } from "./calendar-events.ts";
import { dublinDateKey, dublinTimeValue } from "./calendar-time.ts";
import { taskDueDate, type Task, type TimelineEvent } from "./model.ts";
import type { BriefingEntry, BriefingRow } from "./row-model.ts";
import { relativeTime } from "./work-threads.ts";
import { areaClass, formatDublinInstant, parseDuration } from "./workspace-format.ts";

export function TodayPlan({ now, tasks, events, loading, unavailable, onReview, onCalendar, onTasks, onRetry }: {
  now: Date;
  tasks: Task[];
  events: TimedBlock[];
  loading: boolean;
  unavailable: boolean;
  onReview: (task: Task, time: string) => void;
  onCalendar: () => void;
  onTasks: () => void;
  onRetry: () => void;
}) {
  const [picked, setPicked] = useState<string>();
  const today = dublinDateKey(now);
  const choices = loading || unavailable ? [] : tasks.flatMap(task => {
    if (task.state === "waiting" || task.scheduledTime || task.linkedEventId ||
      (task.scheduledDate ? task.scheduledDate !== today : (taskDueDate(task, today) ?? today) > today)) return [];
    const slot = nextTaskSlot(events, now, parseDuration(task.duration));
    return slot ? [{ task, slot }] : [];
  }).sort((a, b) => a.slot.start - b.slot.start);
  const index = Math.max(0, choices.findIndex(choice => choice.task.id === picked));
  const choice = choices[index];
  const [next] = events;

  return <section className="today-plan" aria-label="Daily plan">
    <div className="today-plan-copy">
      {unavailable ? <>
        <h2>Suggestions paused</h2>
        <p>We couldn’t verify the whole schedule. Check Sources before planning.</p>
        <button type="button" onClick={onRetry}>Try again</button>
      </> : loading ? <p role="status">Checking tasks and calendar…</p> : choice ? <>
        <div aria-live="polite" aria-atomic="true">
          <p className="today-plan-time"><Clock3 size={16} /> Suggested time <strong>{choice.slot.time}–{choice.slot.end}</strong></p>
          <h2>{choice.task.title}</h2>
          <p>{choice.task.duration}{choice.slot.before ? <> · Then <strong>{choice.slot.before.title}</strong> at {eventTimeValue(choice.slot.before)}</> : " · No later timed events"}</p>
        </div>
        <div className="today-plan-actions">
          <button type="button" onClick={() => onReview(choice.task, choice.slot.time)}><CalendarPlus size={17} /> Review plan</button>
          {choices.length > 1 ? <button type="button" onClick={() => setPicked(choices[(index + 1) % choices.length].task.id)}><ArrowRightLeft size={16} /> Another task</button> : null}
        </div>
      </> : next ? <>
        <p className="today-plan-time"><Clock3 size={16} /> {next.start <= now.getTime() ? "Happening now" : `Next at ${eventTimeValue(next.event)}`}</p>
        <h2>{next.event.title}</h2>
        <p>{next.event.subtitle || next.event.source}</p>
        <button type="button" onClick={onCalendar}>View calendar <ChevronRight size={16} /></button>
      </> : <>
        <h2>No more timed events today</h2>
        <p>Open a task to choose a time for it.</p>
        <button type="button" onClick={onTasks}>View tasks <ChevronRight size={16} /></button>
      </>}
    </div>
  </section>;
}

export function TodayAgenda({ now, events, loading, unavailable, onOpen, onEvent }: {
  now: Date;
  events: TimedBlock[];
  loading: boolean;
  unavailable: boolean;
  onOpen: () => void;
  onEvent: (event: TimelineEvent) => void;
}) {
  const today = dublinDateKey(now);
  return <section>
    <PaneHeader title="Schedule" action={<button className="pane-link" type="button" onClick={onOpen}>Full calendar <ChevronRight size={14} /></button>} />
    <div className="today-event-list">
      {events.slice(0, 3).map(({ event, start, end }) => {
        const current = start <= now.getTime();
        const finish = new Date(end);
        return <button className={`today-event-row${current ? " today-event-row--now" : ""}`} type="button" key={event.id} onClick={() => onEvent(event)}>
          <time dateTime={new Date(start).toISOString()}>
            <strong>{current ? "Now" : eventTimeValue(event)}</strong>
            <span>{dublinDateKey(finish) === today ? dublinTimeValue(finish) : "Next day"}</span>
          </time>
          <i className={`area-dot area-dot--${areaClass(event.area)}`} />
          <span><strong>{event.title}</strong><small>{event.subtitle || event.source}</small></span>
        </button>;
      })}
      {!events.length ? <div className="today-empty"><CalendarDays size={18} /><span><strong>{unavailable ? "Calendar unavailable" : loading ? "Loading schedule…" : "No upcoming events"}</strong></span></div> : null}
    </div>
  </section>;
}

export function TodayBriefing({ briefing, onTask }: {
  briefing: BriefingRow;
  onTask: (entry: BriefingEntry, withReminder: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const news = briefing.entries.filter(entry => entry.kind === "news").length;
  const events = briefing.entries.length - news;
  return <article className={`today-briefing${open ? " today-briefing--open" : ""}`}>
    <button className="today-briefing-toggle" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
      <span className="today-briefing-title"><Newspaper size={16} /><strong>Briefing</strong><small>{relativeTime(briefing.updatedAt)}</small></span>
      <span className="today-briefing-counts">{[
        news ? `${news} news` : "",
        events ? `${events} event${events === 1 ? "" : "s"}` : "",
      ].filter(Boolean).join(" · ")}</span>
      <ChevronDown size={16} />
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
          <button type="button" onClick={() => onTask(entry, false)}><ListTodo size={14} /> Save as task</button>
          <button type="button" onClick={() => onTask(entry, true)}><Bell size={14} /> Remind me</button>
        </div>
      </article>)}
      {!briefing.entries.length ? <p className="empty-line">No briefing items.</p> : null}
    </div> : null}
  </article>;
}
