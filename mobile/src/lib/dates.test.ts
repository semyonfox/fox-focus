import assert from "node:assert/strict";
import { test } from "node:test";
import { addDays, dayLabel, dublinDateKey, timeLabel, tomorrowMorning, whenLabel } from "./dates.ts";

test("day arithmetic stays on the civil date across months, leap day and New Year", () => {
  assert.equal(addDays("2026-01-31", 1), "2026-02-01");
  assert.equal(addDays("2024-02-28", 1), "2024-02-29");
  assert.equal(addDays("2024-02-29", 1), "2024-03-01");
  assert.equal(addDays("2026-02-28", 1), "2026-03-01");
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(addDays("2027-01-01", -1), "2026-12-31");
});

test("day labels use Today, Tomorrow and Yesterday, then a weekday, then a date", () => {
  const today = "2026-12-18";
  assert.equal(dayLabel(today, today), "Today");
  assert.equal(dayLabel("2026-12-19", today), "Tomorrow");
  assert.equal(dayLabel("2026-12-17", today), "Yesterday");
  assert.equal(dayLabel("2026-12-24", today), "Thu");
  assert.equal(dayLabel("2026-12-25", today), "25 Dec");
  assert.equal(dayLabel("2027-01-01", "2026-12-31"), "Tomorrow");
  assert.equal(dayLabel("2025-12-18", today).includes("2025"), true);
});

test("clock labels use the Dublin wall time, including midnight after a summer evening", () => {
  assert.equal(timeLabel("2026-01-15T23:30:00.000Z"), "23:30");
  assert.equal(timeLabel("2026-07-15T23:30:00.000Z"), "00:30");
  assert.equal(dublinDateKey(new Date("2026-07-15T23:30:00.000Z")), "2026-07-16");
  assert.equal(whenLabel("2026-07-15T23:30:00.000Z"), `${dayLabel("2026-07-16")} 00:30`);
});

test("tomorrow morning is 09:00 Dublin in both offsets, on both clock-change days and across New Year", () => {
  assert.equal(tomorrowMorning(new Date("2026-03-28T23:30:00.000Z")), "2026-03-29T08:00:00.000Z");
  assert.equal(tomorrowMorning(new Date("2026-07-15T23:30:00.000Z")), "2026-07-17T08:00:00.000Z");
  assert.equal(tomorrowMorning(new Date("2026-10-24T22:30:00.000Z")), "2026-10-25T09:00:00.000Z");
  assert.equal(tomorrowMorning(new Date("2026-01-15T23:30:00.000Z")), "2026-01-16T09:00:00.000Z");
  assert.equal(tomorrowMorning(new Date("2026-12-31T23:30:00.000Z")), "2027-01-01T09:00:00.000Z");
});
