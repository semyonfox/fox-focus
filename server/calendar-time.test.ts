import assert from "node:assert/strict";
import { test } from "node:test";
import type { Task, TimelineEvent } from "../src/model.ts";
import { suggestTask } from "../src/today-suggestion.ts";
import {
  DUBLIN_TIME_ZONE,
  addCalendarDays,
  addCalendarMonths,
  calendarDateWindow,
  currentEventProgress,
  dublinDateKey,
  dublinDayBounds,
  dublinDateTimeToInstant,
  dublinTimeValue,
  formatDublinDateKey,
  isDateKey,
  isTimeValue,
} from "../src/calendar-time.ts";

test("validates strict calendar dates and time values", () => {
  assert.equal(DUBLIN_TIME_ZONE, "Europe/Dublin");
  assert.equal(isDateKey("2024-02-29"), true);
  assert.equal(isDateKey("2026-02-29"), false);
  assert.equal(isDateKey("2026-13-01"), false);
  assert.equal(isDateKey("2026-9-11"), false);
  assert.equal(isDateKey("0000-01-01"), false);
  assert.equal(isTimeValue("00:00"), true);
  assert.equal(isTimeValue("23:59"), true);
  assert.equal(isTimeValue("24:00"), false);
  assert.equal(isTimeValue("9:30"), false);
});

test("adds calendar days across month, leap-year, and year boundaries", () => {
  assert.equal(addCalendarDays("2026-01-31", 1), "2026-02-01");
  assert.equal(addCalendarDays("2024-03-01", -1), "2024-02-29");
  assert.equal(addCalendarDays("2026-12-31", 1), "2027-01-01");
});

test("month and year navigation clamps to the destination month's last day", () => {
  assert.equal(addCalendarMonths("2026-01-31", 1), "2026-02-28");
  assert.equal(addCalendarMonths("2024-01-31", 1), "2024-02-29");
  assert.equal(addCalendarMonths("2026-03-31", -1), "2026-02-28");
  assert.equal(addCalendarMonths("2024-02-29", 12), "2025-02-28");
  assert.equal(addCalendarMonths("2024-02-29", -12), "2023-02-28");
  assert.equal(addCalendarMonths("2026-12-31", 1), "2027-01-31");
  assert.equal(addCalendarMonths("2026-01-31", -1), "2025-12-31");
  assert.equal(addCalendarMonths("2026-09-25", 1), "2026-10-25");
});

test("month navigation rejects invalid input and dates outside the supported range", () => {
  assert.throws(() => addCalendarMonths("2026-02-30", 1), RangeError);
  assert.throws(() => addCalendarMonths("2026-01-01", 1.5), RangeError);
  assert.throws(() => addCalendarMonths("0001-01-01", -1), RangeError);
  assert.throws(() => addCalendarMonths("9999-12-31", 1), RangeError);
});

test("builds a seven-day window centred on the selected date", () => {
  assert.deepEqual(calendarDateWindow("2026-09-11", 3, 3), [
    "2026-09-08",
    "2026-09-09",
    "2026-09-10",
    "2026-09-11",
    "2026-09-12",
    "2026-09-13",
    "2026-09-14",
  ]);
});

test("formats Dublin date keys and converts instants back to Dublin day and time", () => {
  const instant = new Date("2026-09-11T23:30:00.000Z");
  assert.equal(dublinDateKey(instant), "2026-09-12");
  assert.equal(dublinTimeValue(instant), "00:30");
  assert.equal(formatDublinDateKey("2026-03-29"), "Sunday, 29 Mar");
  assert.equal(formatDublinDateKey("2026-03-29", { weekday: "short", day: "numeric" }), "Sun 29");
});

test("resolves valid Dublin wall times and rejects the spring-forward gap", () => {
  assert.equal(dublinDateTimeToInstant("2026-03-29", "00:30"), "2026-03-29T00:30:00.000Z");
  assert.equal(dublinDateTimeToInstant("2026-03-29", "01:30"), null);
  assert.equal(dublinDateTimeToInstant("2026-03-29", "02:30"), "2026-03-29T01:30:00.000Z");
});

test("does not guess between duplicate fall-back times", () => {
  assert.equal(dublinDateTimeToInstant("2026-10-25", "00:30"), "2026-10-24T23:30:00.000Z");
  assert.equal(dublinDateTimeToInstant("2026-10-25", "01:30"), null);
  assert.equal(dublinDateTimeToInstant("2026-10-25", "02:30"), "2026-10-25T02:30:00.000Z");
});

test("rejects malformed wall times without creating an instant", () => {
  assert.equal(dublinDateTimeToInstant("2026-02-29", "09:00"), null);
  assert.equal(dublinDateTimeToInstant("2026-09-11", "24:00"), null);
});

test("returns exact Dublin day bounds across DST changes", () => {
  const spring = dublinDayBounds("2026-03-29");
  const autumn = dublinDayBounds("2026-10-25");
  assert.ok(spring);
  assert.ok(autumn);
  assert.equal(Date.parse(spring.end) - Date.parse(spring.start), 23 * 60 * 60 * 1000);
  assert.equal(Date.parse(autumn.end) - Date.parse(autumn.start), 25 * 60 * 60 * 1000);
  assert.equal(dublinDayBounds("2026-02-29"), null);
});

test("current events include their start and exclude their end", () => {
  const start = "2026-09-15T09:00:00.000Z";
  assert.equal(currentEventProgress(start, 60, new Date("2026-09-15T08:59:59.999Z")), null);
  assert.equal(currentEventProgress(start, 60, new Date(start)), 0);
  assert.equal(currentEventProgress(start, 60, new Date("2026-09-15T09:30:00.000Z")), 0.5);
  assert.equal(currentEventProgress(start, 60, new Date("2026-09-15T10:00:00.000Z")), null);
  assert.equal(currentEventProgress("invalid", 60, new Date(start)), null);
  assert.equal(currentEventProgress(start, 0, new Date(start)), null);
});

test("current event progress uses elapsed instants through Dublin DST transitions", () => {
  assert.equal(currentEventProgress("2026-03-29T00:30:00.000Z", 120, new Date("2026-03-29T01:30:00.000Z")), 0.5);
  assert.equal(currentEventProgress("2026-10-25T00:30:00.000Z", 120, new Date("2026-10-25T01:30:00.000Z")), 0.5);
});

test("Today only suggests a task that needs time today, in the first gap it fits", () => {
  const now = new Date("2026-10-14T09:12:00Z");
  const task = (id: string, dueOn: string, more: Partial<Task> = {}): Task => ({
    id, title: id, area: "University", due: "No deadline", dueOn, priority: "medium", duration: "30 min",
    state: "up-next", completed: false, origin: "manual", scheduledTime: null, ...more,
  });
  const block = (startsAt: string, duration: number): TimelineEvent => ({
    id: startsAt, title: "Lab", area: "University", subtitle: "", editable: false, origin: "imported", startsAt, duration,
  });
  const lab = [block("2026-10-14T10:30:00Z", 42), block("2026-10-14T09:45:00Z", 60)];
  const pick = (tasks: Task[], events = lab, at = now) => {
    const found = suggestTask(tasks, events, at);
    return found && `${found.time} ${found.task.id}`;
  };
  assert.equal(pick([task("late", "2026-10-01"), task("today", "2026-10-14")]), "10:15 late");
  assert.equal(pick([task("fifteen-days", "2026-09-29"), task("fourteen-days", "2026-09-30")]), "10:15 fourteen-days");
  assert.equal(pick([task("fifteen-days", "2026-09-29"), task("last-year", "2025-10-14")]), null);
  assert.equal(pick([task("new-plan", "2026-09-01", { scheduledDate: "2026-10-14" })]), "10:15 new-plan");
  const afterDublinMidnight = new Date("2026-10-13T23:30:00Z");
  assert.equal(pick([task("fifteen-days", "2026-09-29"), task("fourteen-days", "2026-09-30")], [], afterDublinMidnight), "08:00 fourteen-days");
  assert.equal(pick([task("long", "2026-10-14", { duration: "40 min" })]), "12:15 long");
  assert.equal(pick([
    task("waiting", "2026-10-14", { state: "waiting" }), task("tomorrow", "2026-10-15"),
    task("timed", "2026-10-14", { scheduledDate: "2026-10-14", scheduledTime: "15:00" }),
    task("moved", "2026-10-14", { scheduledDate: "2026-10-16" }),
  ]), null);
  assert.equal(pick([task("today", "2026-10-14")], [block("2026-10-14T07:00:00Z", 14 * 60)]), null);
  assert.equal(pick([task("early", "2026-10-14")], [], new Date("2026-10-14T00:20:00Z")), "08:00 early");
  assert.equal(pick([task("night", "2026-10-14")], [], new Date("2026-10-14T20:40:00Z")), null);
});
