import assert from "node:assert/strict";
import { test } from "node:test";
import { filterCalendarContextByDateRange, isOverview, sortTodayCalendarContext, todayLinearIssues, type ImportedRecord } from "../src/integration-model.ts";
import { openStore } from "./store.ts";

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

test("the context calendar includes events already under way, drops ones that ended, and the browser accepts them all", () => {
  const store = openStore(":memory:");
  const event = (title: string, span: { startsOn?: string; endsOn?: string; startsAt?: string; endsAt?: string }) => ({
    provider: "google" as const, kind: "calendar_event" as const, accountId: "a", containerId: "c", containerName: "Cal", externalId: title, title,
    status: "confirmed", startsAt: span.startsAt ?? null, endsAt: span.endsAt ?? null, startsOn: span.startsOn ?? null, endsOn: span.endsOn ?? null,
    allDay: span.startsOn !== undefined, dueOn: null, completedAt: null, sourceUpdatedAt: null, sourceVersion: "v", completionWritable: false,
    notes: null, parentId: null, position: null, sourceUrl: null, sourceTimeZone: null,
  });
  try {
    store.publishProviderScope({
      provider: "google", resourceKind: "calendar", accountId: "a", connectionGeneration: "a", containerId: "c", containerName: "Cal",
      records: [
        event("Trip", { startsOn: "2026-07-01", endsOn: "2026-07-20" }),
        event("Trip that ended yesterday", { startsOn: "2026-07-08", endsOn: "2026-07-10" }),
        event("Night shift", { startsAt: "2026-07-09T21:00:00.000Z", endsAt: "2026-07-10T05:00:00.000Z" }),
        event("Ends at Dublin midnight", { startsAt: "2026-07-09T21:00:00.000Z", endsAt: "2026-07-09T23:00:00.000Z" }),
        event("Starts tomorrow", { startsOn: "2026-07-11", endsOn: "2026-07-12" }),
      ],
      coverageFrom: null, coverageTo: null, fetchedAt: "2026-07-09T20:00:00.000Z",
    });
    assert.deepEqual(store.readContext("2026-07-10", "2026-07-10").calendar.map(item => item.title), ["Trip", "Night shift"]);
    assert.ok(isOverview({ providers: [], records: store.listProviderRecords(10).map(record => ({ ...record, adoptedTaskId: null })) }));
  } finally { store.close(); }
});
