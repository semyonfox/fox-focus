import { Bot, Check, ChevronRight, Circle } from "lucide-react";
import { useId, type ReactNode } from "react";
import { formatDublinDateKey } from "./calendar-time.ts";
import { hermesLabels } from "./hermes-feed.tsx";
import type { HermesTask } from "./hermes-model.ts";
import type { Area, Task } from "./model.ts";
import type { TaskStatusActionRow } from "./row-client.ts";
import type { ActionRow } from "./row-model.ts";
import { actionSource, isWaitingForTodoist } from "./task-command-status.ts";
import { areaClass, formatCreatedAt } from "./workspace-format.ts";

export function actionStateLabel(action: Pick<ActionRow, "state" | "payload" | "nextAttemptAt"> | undefined): string | null {
  if (!action) return null;
  if (isWaitingForTodoist(action)) return "Waiting for Todoist";
  const source = actionSource(action);
  if (action.state === "queued" || action.state === "running") return `${source} pending`;
  if (action.state === "succeeded") return `${source} confirmed`;
  if (action.state === "failed") return `${source} failed`;
  if (action.state === "conflict") return `${source} changed`;
  if (action.state === "unknown") return `${source} unknown`;
  return null;
}

export function TaskRow({
  task,
  onToggle,
  onEdit,
  plannedDate,
  compact = false,
  sourceBadge,
  toggleDisabled = false,
  toggleBusy = false,
  dueLabel,
  latestAction,
  onReviewConflict,
  commandDescription,
}: {
  task: Task;
  onToggle: (task: Task) => void;
  onEdit: (task: Task) => void;
  plannedDate?: string;
  compact?: boolean;
  sourceBadge?: ReactNode;
  toggleDisabled?: boolean;
  toggleBusy?: boolean;
  dueLabel?: string;
  latestAction?: TaskStatusActionRow;
  onReviewConflict?: () => void;
  commandDescription?: string;
}) {
  const descriptionId = useId();
  const createdAt = formatCreatedAt(task.createdAt);
  const planned = (plannedDate || task.scheduledTime) && !task.completed
    ? `${plannedDate ? formatDublinDateKey(plannedDate, { weekday: "short", day: "numeric" }) : ""}${task.scheduledTime ? ` ${task.scheduledTime}` : ""}`.trim()
    : null;

  return (
    <article className={`task-row${compact ? " task-row--compact" : ""}${task.completed ? " task-row--done" : ""}`}>
      <button
        className={`task-check task-check--${areaClass(task.area)}${task.completed ? " task-check--done" : ""}`}
        type="button"
        onClick={() => onToggle(task)}
        disabled={toggleDisabled || toggleBusy}
        aria-busy={toggleBusy || undefined}
        aria-label={`${task.completed ? "Reopen" : "Complete"} ${task.title}`}
        aria-describedby={descriptionId}
      >
        {task.completed ? <Check size={14} strokeWidth={3} /> : <Circle size={16} strokeWidth={2} />}
      </button>
      <button className="task-row-main" type="button" onClick={() => onEdit(task)} aria-label={`Open ${task.title}`} aria-describedby={descriptionId}>
        <span className="task-copy">
          <strong className={task.completed ? "task-title--done" : undefined}>{task.title}</strong>
          <span>
            <i className={`area-dot area-dot--${areaClass(task.area)}`} />
            {task.area} · {task.duration}
            {planned ? <em className="task-sync-chip">Planned {planned}{task.scheduledTime ? " on calendar" : " locally"}</em> : null}
            {task.origin === "inbox" ? <em className="source-chip" title={task.source} aria-label={`From ${task.source ?? "Inbox"}`}>{task.source?.replace(/^Inbox · /, "") ?? "Inbox"}</em> : null}
            {sourceBadge ?? (task.externalLinks?.some((link) => link.provider === "google_tasks") ? <em className="source-chip">Google linked</em> : task.origin === "migration" ? <em className="source-chip">Imported</em> : null)}
            {actionStateLabel(latestAction) ? <em className={`task-action-state task-action-state--${latestAction?.state}`}>{actionStateLabel(latestAction)}</em> : null}
            {!compact && createdAt ? <em className="task-created">Added {createdAt}</em> : null}
          </span>
        </span>
        <time dateTime={task.deadlineDate}>{dueLabel ?? task.due}</time>
        <ChevronRight className="task-row-arrow" size={15} aria-hidden="true" />
      </button>
      <span className="sr-only" id={descriptionId}>{task.area}. {task.duration}. {dueLabel ?? task.due}. {planned ? `Planned ${planned}. ` : ""}{toggleBusy && latestAction ? `Waiting for ${actionSource(latestAction)} confirmation. ` : ""}{commandDescription ?? actionStateLabel(latestAction)}</span>
      {onReviewConflict ? <button className="secondary-action" type="button" onClick={onReviewConflict} aria-label={`Review source change for ${task.title}`}>Review change</button> : null}
    </article>
  );
}

export function HermesTaskRow({ task, area, onAdopt, busy }: { task: HermesTask; area: Area; onAdopt: (task: HermesTask) => void; busy: boolean }) {
  const updatedAt = formatCreatedAt(task.updatedAt);

  return (
    <article className={`task-row hermes-task-row${task.status === "done" ? " hermes-task-row--done" : ""}`}>
      <span className="hermes-task-mark" title="Managed in Hermes" aria-label="Managed in Hermes"><Bot size={16} /></span>
      <div className="task-copy">
        <strong className={task.status === "done" ? "task-title--done" : undefined}>{task.title}</strong>
        <span>
          <span>{area}</span><em className="source-chip source-chip--hermes">Hermes</em>
          <em className={`hermes-task-status hermes-task-status--${task.status}`}>{hermesLabels[task.status]}</em>
          {task.priority > 0 ? <em className="task-created">Priority {task.priority}</em> : null}
          {task.parentTitle ? <em className="task-created" title={`Part of ${task.parentTitle}`}>Part of {task.parentTitle}</em> : null}
        </span>
      </div>
      <time dateTime={task.updatedAt}>{updatedAt ? `Updated ${updatedAt}` : "Updated"}</time>
      <button className="mini-action hermes-adopt-action" type="button" disabled={busy} onClick={() => onAdopt(task)}>{busy ? "Preparing…" : "Adopt"}</button>
    </article>
  );
}
