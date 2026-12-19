import assert from "node:assert/strict";
import { test } from "node:test";
import { filterCalendarContextByDateRange, sortTodayCalendarContext, todayLinearIssues, type ImportedRecord } from "../src/integration-model.ts";

test("a date-only start wins, an invalid date does not, and equal instants sort by title", () => {
  const items = [
    { title: "Zulu", startsAt: "2026-06-10T10:00:00.000Z", startsOn: "2026-02-30", allDay: false },
    { title: "Bravo", startsAt: "2026-06-10T09:00:00.000Z", startsOn: null, allDay: true },
    { title: "Charlie", startsAt: "2026-06-10T09:00:00.000Z", startsOn: null, allDay: false },
    { title: "Alpha", startsAt: "2026-06-10T09:00:00.000Z", startsOn: null, allDay: false },
  ];
  assert.deepEqual(filterCalendarContextByDateRange(items, "2026-06-10", "2026-06-10").map(item => item.title), [
    "Bravo", "Alpha", "Charlie", "Zulu",
  ]);
  assert.deepEqual(filterCalendarContextByDateRange(items, "2026-06-10", "2026-06-31"), []);
  assert.deepEqual(filterCalendarContextByDateRange(items, "2026-02-30", "2026-06-10"), []);
  assert.deepEqual(filterCalendarContextByDateRange(items, "not-a-date", "2026-06-10"), []);
  assert.deepEqual(filterCalendarContextByDateRange(items, "2026-06-12", "2026-06-10"), []);
});

test("today stays with the current day when the comparison is only the boundary", () => {
  const ordered = sortTodayCalendarContext([
    { title: "Today late", startsAt: "2026-09-11T16:00:00.000Z", startsOn: null },
    { title: "Tomorrow", startsAt: "2026-09-12T08:00:00.000Z", startsOn: null },
    { title: "Today early", startsAt: "2026-09-11T08:00:00.000Z", startsOn: null },
  ], new Date("2026-09-11T10:00:00.000Z"));
  assert.deepEqual(ordered.map(item => item.title), ["Today early", "Today late", "Tomorrow"]);
});

function issue(fields: Partial<ImportedRecord>): ImportedRecord {
  return {
    id: 1, provider: "linear", connectionId: "viewer", kind: "task", containerId: "team", containerName: "Fox",
    externalId: "FOX-1", title: "Issue", status: "open", startsAt: null, endsAt: null, startsOn: null, endsOn: null,
    dueOn: null, allDay: false, adoptedTaskId: null, priority: 1, ...fields,
  };
}

test("today's Linear list keeps started work, dated open work, and urgent items first", () => {
  const issues = todayLinearIssues([
    issue({ externalId: "low", title: "Low", dueOn: "2026-09-11", priority: 1 }),
    issue({ externalId: "urgent", title: "Urgent", dueOn: "2026-09-11", priority: 4 }),
    issue({ externalId: "future", title: "Future", dueOn: "2026-12-01", priority: 4 }),
    issue({ externalId: "started", title: "Started", status: "started", dueOn: "2026-12-01", priority: 2 }),
    issue({ externalId: "none", title: "No due", status: "started", dueOn: null, priority: 4 }),
    issue({ externalId: "google", title: "Google", provider: "google", dueOn: "2026-09-11", priority: 4 }),
    issue({ id: 2, externalId: "overdue", title: "Overdue", dueOn: "2026-09-01", priority: 2 }),
  ], "2026-09-11");
  assert.deepEqual(issues.map(item => item.title), ["Overdue", "Urgent", "Low", "Started", "No due"]);
});
