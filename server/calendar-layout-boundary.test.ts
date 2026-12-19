import assert from "node:assert/strict";
import { test } from "node:test";
import { calendarEntries, daySegment, layoutDay } from "../src/calendar-layout.ts";
import type { ImportedRecord } from "../src/integration-model.ts";
import type { TimelineEvent } from "../src/model.ts";

const date = "2026-10-07";

function record(fields: Partial<ImportedRecord>): ImportedRecord {
  return {
    id: 1, provider: "google", connectionId: "conn", kind: "calendar_event", containerId: "cal",
    containerName: "University", externalId: "evt", title: "Lecture", status: "confirmed",
    startsAt: "2026-10-07T14:00:00.000Z", endsAt: "2026-10-07T15:00:00.000Z", startsOn: null, endsOn: null,
    dueOn: null, allDay: false, adoptedTaskId: null, ...fields,
  };
}

test("an event that already ended does not paint, and a later start stays in start order", () => {
  const early = { id: "early", date, time: "10:00", duration: 30 };
  const later = { id: "later", date, time: "10:15", duration: 120 };
  assert.equal(daySegment({ id: "yesterday", date: "2026-10-06", time: "09:00", duration: 30 }, date), null);
  assert.deepEqual(layoutDay([later, early], date).map(row => row.entry.id), ["early", "later"]);
  assert.deepEqual(layoutDay([
    { id: "b", date, time: "11:00", duration: 30 },
    { id: "a", date, time: "11:00", duration: 30 },
  ], date).map(row => [row.entry.id, row.column]), [["a", 0], ["b", 1]]);
});

test("a column frees when the painted block ends even if another column is still running", () => {
  const rows = layoutDay([
    { id: "short", date, time: "10:00", duration: 60 },
    { id: "long", date, time: "10:30", duration: 120 },
    { id: "next", date, time: "11:00", duration: 30 },
  ], date);
  assert.deepEqual(rows.map(row => [row.entry.id, row.column, row.columns]), [
    ["short", 0, 2],
    ["long", 1, 2],
    ["next", 0, 2],
  ]);
});

test("an event inside the repeated autumn hour still paints forward", () => {
  // 01:30 IST to 01:15 GMT is 45 minutes, but the wall clock runs backwards
  assert.deepEqual(daySegment({ id: "repeat", date: "2026-10-25", time: "01:30", duration: 45, startsAt: "2026-10-25T00:30:00.000Z" }, "2026-10-25"), { start: 90, end: 91 });
});

test("a ten minute block still reserves the minimum painted column", () => {
  const rows = layoutDay([
    { id: "blip", date, time: "15:00", duration: 10 },
    { id: "follow", date, time: "15:15", duration: 15 },
  ], date);
  assert.deepEqual(rows.map(row => [row.entry.id, row.column]), [["blip", 0], ["follow", 1]]);
});

test("calendar entries keep provider days and mark a record without an end as a short block", () => {
  const timed: TimelineEvent = {
    id: "timed", title: "Block", subtitle: "Local", area: "Personal", duration: 30, editable: true,
    origin: "local", startsAt: "2026-10-07T14:30:00.000Z",
  };
  const entries = calendarEntries(
    [timed],
    [
      record({ externalId: "timed", title: "Timed" }),
      record({ externalId: "marker", title: "Marker", endsAt: null }),
      record({ externalId: "all-day", title: "Away", startsAt: null, endsAt: null, startsOn: "2026-10-07", endsOn: "2026-10-09", allDay: false }),
      record({ externalId: "flagged", title: "Flagged", allDay: true }),
      record({ externalId: "cancelled", title: "Cancelled", status: "cancelled" }),
      record({ externalId: "task", title: "Task", kind: "task" }),
      record({ externalId: "blank", title: "Blank", startsAt: null, endsAt: null, startsOn: null }),
    ],
    date,
  );
  assert.deepEqual(entries.map(entry => [entry.title, entry.date, entry.time, entry.duration, entry.allDay]), [
    ["Block", "2026-10-07", "15:30", 30, false],
    ["Timed", "2026-10-07", "15:00", 60, false],
    ["Marker", "2026-10-07", "15:00", 15, false],
    ["Away", "2026-10-07", "00:00", 15, true],
    ["Flagged", "2026-10-07", "15:00", 60, true],
  ]);
  assert.equal(entries.find(entry => entry.title === "Away")?.endDate, "2026-10-09");
  assert.equal(entries.find(entry => entry.title === "Timed")?.area, "University");
});
