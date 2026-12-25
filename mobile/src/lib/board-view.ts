import type { ImportedRecord } from "@shared/integration-model";
import { projectBoards, type ProjectBoard } from "@shared/task-boards";
import { pendingTodoistList, taskCommandStatus } from "@shared/task-command-status";
import type { TaskRow } from "@shared/row-model";
import type { Rows } from "./api";
import { dublinDateKey } from "./dates";
import { canTick, dueLabel, isDone, latestTaskAction, listName, planFor, taskSource, taskTitle } from "./derive";

function externalId(task: TaskRow): string | null {
  return "ref" in task.binding ? task.binding.ref.externalId : null;
}

function joined(parts: Array<string | null | false | undefined>): string {
  return parts.filter((part): part is string => Boolean(part)).join(" · ");
}

export function boardsFor(
  rows: Rows,
  records: readonly ImportedRecord[],
  needle: string,
  view: "open" | "done",
  today = dublinDateKey(),
): ProjectBoard[] {
  const query = needle.trim().toLowerCase();
  const titled = (title: string, extra: string) => !query || title.toLowerCase().includes(query) || extra.toLowerCase().includes(query);
  return projectBoards({
    places: records,
    tasks: rows.tasks.flatMap(task => {
      const title = taskTitle(rows, task);
      const list = listName(rows, task);
      const done = isDone(task);
      const source = taskSource(task);
      const action = latestTaskAction(rows, task.id);
      const pendingList = pendingTodoistList(task, action);
      const priority = planFor(rows, task.id)?.priority;
      const priorityLabel = priority === "high" ? "High" : priority === "low" ? "Low" : priority === "medium" ? "Medium" : null;
      const overdue = !done && Boolean(task.observed?.doOn && task.observed.doOn < today);
      if (done !== (view === "done") || task.unavailableAt || !titled(title, `${list} ${source}`)) return [];
      return [{
        id: task.id,
        provider: pendingList ? "todoist" : task.binding.kind === "todoist" || task.binding.kind === "google" ? task.binding.kind : "fox",
        externalId: externalId(task),
        listId: pendingList ?? ("ref" in task.binding ? task.binding.ref.listId : null),
        title,
        detail: joined([pendingList ? taskCommandStatus(task, action) : source, priorityLabel, overdue ? "Overdue" : null, list, dueLabel(rows, task)]),
        done,
        overdue,
        area: pendingList ? "Inbox" : list,
        canToggle: canTick(task),
      }];
    }),
    imports: records.flatMap(record => {
      if ((record.provider !== "linear" && record.provider !== "microsoft") || record.adoptedTaskId) return [];
      const done = record.status === "completed" || record.status === "canceled";
      const source = record.provider === "linear" ? "Linear" : "Microsoft";
      const overdue = !done && record.dueOn !== null && record.dueOn < today;
      if (done !== (view === "done") || !titled(record.title, `${record.containerName} ${source}`)) return [];
      return [{
        provider: record.provider, externalId: record.externalId, title: record.title,
        detail: joined([source, overdue ? "Overdue" : null, record.sectionName, record.dueOn]),
        done, overdue, project: record.containerName, column: record.sectionName ?? "", href: record.sourceUrl ?? null,
      }];
    }),
    hermes: [],
  });
}
