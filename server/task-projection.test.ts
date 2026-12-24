import assert from "node:assert/strict";
import { test } from "node:test";
import type { TaskCreateActionRow } from "../src/inbox-client.ts";
import { compareTasksByDue, type Task } from "../src/model.ts";
import type { TaskPlanRow, TaskRow } from "../src/row-model.ts";
import { closedTaskReminderIds, deadlineDateLabel, rowTaskProjection } from "../src/task-projection.ts";

const instant = "2026-09-01T12:00:00.000Z";
const today = "2026-09-01";

function observed(fields: Partial<NonNullable<TaskRow["observed"]>> = {}): NonNullable<TaskRow["observed"]> {
  return {
    title: "Ship the note", notes: null, status: "open", completedAt: null, doOn: null,
    parentId: null, position: null, sourceUrl: null, etag: null, observedAt: instant, completionWritable: true,
    ...fields,
  };
}

function row(fields: Partial<TaskRow> = {}): TaskRow {
  return {
    id: "task-1", version: 1,
    binding: { kind: "google", ref: { accountId: "acc", listId: "list", externalId: "ext" } },
    observed: observed(), unavailableAt: null, intentVersion: 0, originInboxId: null,
    createdAt: instant, updatedAt: instant, ...fields,
  };
}

function plan(fields: Partial<TaskPlanRow> = {}): TaskPlanRow {
  return {
    taskId: "task-1", version: 1, priority: "medium", waiting: false, deadlineOn: null,
    plannedOn: null, plannedAt: null, estimateMinutes: null, createdAt: instant, updatedAt: instant, ...fields,
  };
}

function legacy(fields: Partial<Task> = {}): Task {
  return {
    id: "task-1", title: "Legacy", area: "Personal", state: "up-next", duration: "45 min", due: "No deadline",
    priority: "low", completed: false, scheduledTime: null, origin: "manual", ...fields,
  };
}

test("deadline labels stay on the civil day across the Dublin clock change", () => {
  assert.equal(deadlineDateLabel("2026-09-01", today), "Today");
  assert.equal(deadlineDateLabel("2026-09-02", today), "Tomorrow");
  assert.equal(deadlineDateLabel("2026-09-11", today), "11 Sept");
  assert.equal(deadlineDateLabel("2026-03-29", "2026-03-01"), "29 Mar");
  assert.equal(deadlineDateLabel("2026-10-25", "2026-10-01"), "25 Oct");
});

test("provider rows take status from completion, then waiting, then a planned date", () => {
  const open = rowTaskProjection(row(), undefined, undefined, "Work", today);
  assert.equal(open?.state, "up-next");
  assert.equal(open?.due, "No deadline");
  assert.equal(open?.source, "Google Tasks");
  assert.equal(open?.duration, "30 min");
  assert.equal(open?.priority, "medium");

  const scheduled = rowTaskProjection(row(), plan({ plannedOn: "2026-09-03", priority: "high", estimateMinutes: 90 }), undefined, "Work", today);
  assert.equal(scheduled?.state, "scheduled");
  assert.equal(scheduled?.scheduledDate, "2026-09-03");
  assert.equal(scheduled?.scheduledTime, null);
  assert.equal(scheduled?.priority, "high");
  assert.equal(scheduled?.duration, "90 min");

  const waiting = rowTaskProjection(
    row({ observed: observed({ doOn: "2026-09-11" }) }),
    plan({ waiting: true, plannedAt: "2026-09-11T08:00:00.000Z", deadlineOn: "2026-09-12" }),
    undefined, "Work", today,
  );
  assert.equal(waiting?.state, "waiting");
  assert.equal(waiting?.due, "11 Sept");
  assert.equal(waiting?.deadlineDate, "2026-09-12");
  assert.equal(waiting?.scheduledDate, "2026-09-11");
  assert.equal(waiting?.scheduledTime, "09:00");

  const done = rowTaskProjection(
    row({ observed: observed({ status: "completed", completedAt: instant, doOn: today }) }),
    plan({ waiting: true, plannedOn: today }),
    undefined, "Work", today,
  );
  assert.equal(done?.state, "done");
  assert.equal(done?.completed, true);
  assert.equal(done?.due, "Today");
  assert.equal(done?.completedAt, instant);
});

test("a Dublin planned instant survives the spring-forward morning", () => {
  const projected = rowTaskProjection(
    row(),
    plan({ plannedAt: "2026-03-29T01:30:00.000Z" }),
    undefined, "Personal", "2026-03-29",
  );
  assert.equal(projected?.scheduledDate, "2026-03-29");
  assert.equal(projected?.scheduledTime, "02:30");
  assert.equal(projected?.state, "scheduled");
});

test("an unreadable planned instant falls back to the date-only plan", () => {
  const projected = rowTaskProjection(
    row(),
    plan({ plannedAt: "not-an-instant", plannedOn: "2026-09-04" }),
    undefined, "Personal", today,
  );
  assert.equal(projected?.scheduledDate, "2026-09-04");
  assert.equal(projected?.scheduledTime, null);
});

test("Todoist rows and inbox-created rows keep their source, and a missing row does not invent a task", () => {
  const todoist = rowTaskProjection(row({
    binding: { kind: "todoist", ref: { accountId: "acc", listId: "project", externalId: "td" } },
    originInboxId: "inbox-1",
  }), undefined, legacy({ origin: "manual", source: "Kept" }), "Personal", today);
  assert.equal(todoist?.source, "Kept");
  assert.equal(todoist?.origin, "manual");

  const synced = rowTaskProjection(row({
    binding: { kind: "todoist", ref: { accountId: "acc", listId: "project", externalId: "td" } },
  }), undefined, undefined, "Personal", today);
  assert.equal(synced?.source, "Todoist");
  assert.equal(synced?.origin, "migration");
  assert.equal(rowTaskProjection(row({ observed: null }), undefined, undefined, "Personal", today), null);
});

test("a task deleted at its provider leaves the open list but stays in history when completed", () => {
  assert.equal(rowTaskProjection(row({ unavailableAt: instant }), undefined, undefined, "Personal", today), null);
  const finished = row({ unavailableAt: instant, observed: observed({ status: "completed", completedAt: instant }) });
  assert.equal(rowTaskProjection(finished, undefined, undefined, "Personal", today)?.completed, true);
});

test("reminders of finished or deleted tasks are closed, and an event sharing a task ID is not", () => {
  const reminder = (id: string, targetId: string, kind: "task" | "local-event" = "task") => ({
    id, version: 1, target: { kind, id: targetId }, fireAt: instant, state: "scheduled" as const, createdAt: instant, updatedAt: instant,
  });
  const tasks = [
    row({ id: "open" }),
    row({ id: "done", observed: observed({ status: "completed", completedAt: instant }) }),
    row({ id: "deleted", unavailableAt: instant }),
    row({ id: "legacy", binding: { kind: "legacy", source: legacy({ completed: true }) }, observed: null }),
  ];
  const reminders = [...tasks.map((task) => reminder(`r-${task.id}`, task.id)), reminder("r-event", "done", "local-event")];
  assert.deepEqual([...closedTaskReminderIds(reminders, tasks)], ["r-done", "r-deleted", "r-legacy"]);
});

test("a pending create shows the approved fields and stays manual until a legacy row says otherwise", () => {
  const create: TaskCreateActionRow = {
    id: "action-1", version: 1,
    payload: {
      kind: "task-create", taskId: "task-1", destination: { accountId: "acc", listId: "list" },
      nonce: "nonce", title: "Approved title", notes: "", doOn: "2026-09-02",
    },
    operationKey: "task-create:nonce", requestHash: "hash",
    approval: { actor: "owner", at: instant, previewText: "Create" },
    state: "queued", attemptCount: 0, nextAttemptAt: null, claimId: null, leaseUntil: null,
    receipt: null, error: null, createdAt: instant, updatedAt: instant,
  };
  const pending = row({
    observed: null, originInboxId: "inbox-9",
    binding: { kind: "pending", destination: { accountId: "acc", listId: "list" }, createActionId: "action-1" },
  });
  const projected = rowTaskProjection(pending, plan({ waiting: true }), undefined, "University", today, create);
  assert.equal(projected?.title, "Approved title");
  assert.equal(projected?.completed, false);
  assert.equal(projected?.due, "Tomorrow");
  assert.equal(projected?.state, "waiting");
  assert.equal(projected?.origin, "inbox");
  assert.equal(projected?.source, "Google Tasks · pending");
  assert.equal(rowTaskProjection(pending, undefined, undefined, "University", today), null);
});

test("legacy rows keep completion over waiting and fall back to the planned day for an unreadable instant", () => {
  const binding = { kind: "legacy" as const, source: legacy({ title: "Old", priority: "low" }) };
  const planned = rowTaskProjection(row({ binding }), plan({ plannedAt: "not-an-instant", plannedOn: "2026-09-04", priority: "high" }), undefined, "Personal", today);
  assert.equal(planned?.title, "Old");
  assert.equal(planned?.state, "scheduled");
  assert.equal(planned?.scheduledDate, "2026-09-04");
  assert.equal(planned?.scheduledTime, null);
  assert.equal(planned?.priority, "high");

  const timed = rowTaskProjection(row({ binding }), plan({ plannedAt: "2026-03-29T01:30:00.000Z" }), undefined, "Personal", today);
  assert.equal(timed?.scheduledDate, "2026-03-29");
  assert.equal(timed?.scheduledTime, "02:30");

  const done = rowTaskProjection(row({ binding: { kind: "legacy", source: legacy({ completed: true }) } }), plan({ waiting: true }), undefined, "Personal", today);
  assert.equal(done?.state, "done");
  assert.equal(rowTaskProjection(row({ binding: { kind: "legacy", source: {} } }), undefined, undefined, "Personal", today), null);
});

test("Due first puts provider tasks in date order, overdue first", () => {
  const tasks = ["2026-10-01", "2026-09-11", today, "2026-08-20"].map((doOn, index) =>
    rowTaskProjection(row({ id: doOn, observed: observed({ doOn }), createdAt: `2026-08-1${index}T12:00:00.000Z` }), undefined, undefined, "Work", today));
  const order = tasks.flatMap(task => task ?? []).sort((first, second) => compareTasksByDue(first, second, today)).map(task => task.id);
  assert.deepEqual(order, ["2026-08-20", today, "2026-09-11", "2026-10-01"]);
});
