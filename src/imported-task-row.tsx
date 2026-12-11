import { formatDublinDateKey } from "./calendar-time.ts";
import type { ImportedRecord } from "./integration-model.ts";
import type { Area } from "./model.ts";
import { providerLabel } from "./overview.ts";

export function ImportedTaskRow({ task, area, today }: { task: ImportedRecord; area: Area; today?: string }) {
  const completed = task.status === "completed";
  const overdue = !completed && today !== undefined && task.dueOn !== null && task.dueOn < today;
  const due = task.dueOn ? formatDublinDateKey(task.dueOn, { weekday: "short", day: "numeric", month: "short" }) : "";
  const status = completed ? "Completed" : [due, task.dueTime].filter(Boolean).join(" ");
  const container = task.sectionName ? `${task.containerName} / ${task.sectionName}` : task.containerName;
  const source = `${providerLabel(task.provider)} · ${container}`;

  return (
    <article className={`task-row imported-task-row${completed ? " imported-task-row--done" : ""}`}>
      <span className="imported-task-mark" title="Read-only, managed by the provider"><i className={`area-dot area-dot--${area.toLowerCase()}`} /></span>
      <div className="task-copy">
        <strong className={completed ? "task-title--done" : undefined}>{task.sourceUrl ? <a href={task.sourceUrl} target="_blank" rel="noreferrer">{task.title}</a> : task.title}</strong>
        <span>{area}<em className="source-chip" title={source}>{source}</em>{task.priority && task.priority > 1 ? <em className="source-chip">P{5 - task.priority}</em> : null}{task.labels?.map(label => <em className="source-chip" key={label}>@{label}</em>)}</span>
      </div>
      <time className={overdue ? "imported-task-overdue" : undefined} dateTime={task.dueOn ?? undefined}>{overdue ? `Overdue · ${status}` : status}</time>
    </article>
  );
}
