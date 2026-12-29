import type { ActionRow, TaskRow } from "./row-model.ts";

type ProviderTaskRow = TaskRow & { binding: Extract<TaskRow["binding"], { kind: "google" | "todoist" }> };

// google and todoist rows share the checkbox, approval and readback path
export function isProviderTaskRow(row: TaskRow | null | undefined): row is ProviderTaskRow {
  return row?.binding.kind === "google" || row?.binding.kind === "todoist";
}

export function taskOwnerName(row: TaskRow | null | undefined): "Todoist" | "Google Tasks" {
  return row?.binding.kind === "todoist" ? "Todoist" : "Google Tasks";
}

export function actionSource(action: Pick<ActionRow, "payload">): "Todoist" | "Google" {
  return (action.payload.kind === "task-status" || action.payload.kind === "task-create") && action.payload.provider === "todoist" ? "Todoist" : "Google";
}

// a task still waiting for its first Todoist readback belongs on the inbox board, not among local tasks
export function pendingTodoistList(row: TaskRow | null | undefined, action: Pick<ActionRow, "payload"> | null | undefined): string | null {
  return row?.binding.kind === "pending" && action && actionSource(action) === "Todoist" ? row.binding.destination.listId : null;
}

// the text is stored here and the server keeps trying, so this is a wait and not a lost task
export function isWaitingForTodoist(action: Pick<ActionRow, "payload" | "state" | "nextAttemptAt"> | null | undefined): boolean {
  return action?.payload.kind === "task-create" && action.payload.provider === "todoist" &&
    action.state === "failed" && action.nextAttemptAt !== null;
}

export function taskCommandStatus(task: TaskRow, action: ActionRow | null): string {
  if (task.binding.kind === "legacy") return task.observed?.status === "completed" ? "Completed at source" : "Open at source";
  if (isWaitingForTodoist(action)) return "Saved here · waiting for Todoist";
  const source = task.binding.kind === "todoist" ? "Todoist" : task.binding.kind === "pending" && action ? actionSource(action) : "Google";
  if (action?.state === "unknown") return "Outcome unknown · reconciliation required";
  if (action?.state === "conflict") return `${source} changed · review required`;
  if (action?.state === "failed") return `${source} change failed`;
  if (action?.state === "queued" || action?.state === "running") {
    return action.payload.kind === "task-status"
      ? `${action.payload.after === "completed" ? "Completion" : "Reopen"} pending in ${source}`
      : `Creation pending in ${source}`;
  }
  if (task.binding.kind === "pending") return `Awaiting ${source} creation confirmation`;
  return task.observed?.status === "completed" ? `Completed in ${source}` : `Open in ${source}`;
}
