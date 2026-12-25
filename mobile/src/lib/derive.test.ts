import assert from "node:assert/strict";
import { test } from "node:test";
import type { Rows } from "./api.ts";
import { doneTasks, groupByWhen, openTasks, whenKey } from "./derive.ts";
import type { TaskPlanRow, TaskRow } from "@shared/row-model";

const instant = "2026-12-01T12:00:00.000Z";
const today = "2026-12-18";

function task(id: string, fields: Partial<TaskRow> = {}): TaskRow {
  return {
    id, version: 1,
    binding: { kind: "google", ref: { accountId: "acc", listId: "list", externalId: id } },
    observed: {
      title: id, notes: null, status: "open", completedAt: null, doOn: null, parentId: null, position: null,
      sourceUrl: null, etag: null, observedAt: instant, completionWritable: true,
    },
    unavailableAt: null, intentVersion: 0, originInboxId: null, createdAt: instant, updatedAt: instant,
    ...fields,
  };
}

function plan(taskId: string, fields: Partial<TaskPlanRow> = {}): TaskPlanRow {
  return {
    taskId, version: 1, priority: "medium", waiting: false, deadlineOn: null, plannedOn: null, plannedAt: null,
    estimateMinutes: null, createdAt: instant, updatedAt: instant, ...fields,
  };
}

function rows(tasks: TaskRow[], taskPlans: TaskPlanRow[] = []): Rows {
  return {
    inbox: [], questions: [], drafts: [], jobs: [], jobUpdates: [], actions: [], reminders: [], briefings: [],
    capabilities: { emailSendEnabled: false, assistants: [] },
    tasks, taskPlans, destinations: [], listNames: {}, failedScopes: [], taskRecords: [],
  };
}

test("open tasks sort by the earliest date, then priority, then title", () => {
  const later = task("later", { observed: { ...task("later").observed!, doOn: "2026-12-20", title: "Later" } });
  const high = task("high", { observed: { ...task("high").observed!, doOn: today, title: "Zebra" } });
  const low = task("low", { observed: { ...task("low").observed!, doOn: today, title: "Alpha" } });
  const plain = task("plain", { observed: { ...task("plain").observed!, doOn: today, title: "Middle" } });
  const gone = task("gone", { unavailableAt: instant });
  const done = task("done", { observed: { ...task("done").observed!, status: "completed", completedAt: instant } });
  const data = rows(
    [later, low, plain, high, gone, done],
    [plan("high", { priority: "high" }), plan("low", { priority: "low" })],
  );
  assert.deepEqual(openTasks(data).map(item => item.id), ["high", "plain", "low", "later"]);
});

test("the soonest of plan, do-on and deadline decides the group, and day 7 stays in this week", () => {
  const overdue = task("overdue", { observed: { ...task("overdue").observed!, doOn: "2026-12-17" } });
  const current = task("today", { observed: { ...task("today").observed!, doOn: "2026-12-20" } });
  const soon = task("soon", { observed: { ...task("soon").observed!, doOn: "2026-12-24" } });
  const edge = task("edge", { observed: { ...task("edge").observed!, doOn: "2026-12-25" } });
  const later = task("later", { observed: { ...task("later").observed!, doOn: "2026-12-26" } });
  const undated = task("none");
  const data = rows(
    [undated, later, edge, soon, current, overdue],
    [plan("today", { deadlineOn: today, plannedOn: "2026-12-28" })],
  );
  assert.equal(whenKey(data, current), today);
  assert.deepEqual(groupByWhen(data, data.tasks, today).map(group => [group.title, group.data.map(item => item.id)]), [
    ["Overdue", ["overdue"]],
    ["Today", ["today"]],
    ["This week", ["edge", "soon"]],
    ["Later", ["later"]],
    ["No date", ["none"]],
  ]);
});

test("completed tasks sort newest completion first and keep an unknown completion last", () => {
  const older = task("older", { observed: { ...task("older").observed!, status: "completed", completedAt: "2026-12-01T00:00:00.000Z" } });
  const newer = task("newer", { observed: { ...task("newer").observed!, status: "completed", completedAt: "2026-12-02T00:00:00.000Z" } });
  const unknown = task("unknown", { observed: { ...task("unknown").observed!, status: "completed", completedAt: null } });
  assert.deepEqual(doneTasks(rows([older, unknown, newer])).map(item => item.id), ["newer", "older", "unknown"]);
});
