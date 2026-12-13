import type { ActionRow, TaskRow } from "./row-model.ts";

type ProviderTaskRow = TaskRow & { binding: Extract<TaskRow["binding"], { kind: "google" | "todoist" }> };

// google and todoist rows share the checkbox, approval and readback path
export function isProviderTaskRow(row: TaskRow | null | undefined): row is ProviderTaskRow {
  return row?.binding.kind === "google" || row?.binding.kind === "todoist";
}

export function actionSource(action: Pick<ActionRow, "payload">): "Todoist" | "Google" {
  return action.payload.kind === "task-status" && action.payload.provider === "todoist" ? "Todoist" : "Google";
}

export function taskCommandStatus(task: TaskRow, action: ActionRow | null): string {
  if (task.binding.kind === "legacy") return task.observed?.status === "completed" ? "Completed at source" : "Open at source";
  const source = task.binding.kind === "todoist" ? "Todoist" : "Google";
  if (action?.state === "unknown") return "Outcome unknown · reconciliation required";
  if (action?.state === "conflict") return `${source} changed · review required`;
  if (action?.state === "failed") return `${source} change failed`;
  if (action?.state === "queued" || action?.state === "running") {
    return action.payload.kind === "task-status"
      ? `${action.payload.after === "completed" ? "Completion" : "Reopen"} pending in ${source}`
      : "Creation pending in Google";
  }
  if (task.binding.kind === "pending") return "Awaiting Google creation confirmation";
  return task.observed?.status === "completed" ? `Completed in ${source}` : `Open in ${source}`;
}
