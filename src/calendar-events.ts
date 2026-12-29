import {
  currentEventProgress,
  dublinDateKey,
  dublinDateTimeToInstant,
  dublinDayBounds,
  dublinTimeValue,
  isDateKey,
} from "./calendar-time.ts";
import type { TimelineEvent } from "./model.ts";

export function eventDateKey(event: TimelineEvent, legacyDate: string): string {
  if (typeof event.startsAt === "string") return dublinDateKey(new Date(event.startsAt));
  return event.date && isDateKey(event.date) ? event.date : legacyDate;
}

export function eventTimeValue(event: TimelineEvent): string {
  return typeof event.startsAt === "string" ? dublinTimeValue(event.startsAt) : event.start;
}

export function compareCalendarEvents(first: TimelineEvent, second: TimelineEvent, legacyDate: string): number {
  return eventDateKey(first, legacyDate).localeCompare(eventDateKey(second, legacyDate)) ||
    eventTimeValue(first).localeCompare(eventTimeValue(second)) ||
    first.title.localeCompare(second.title);
}

export function eventStartInstant(event: TimelineEvent, legacyDate: string): string | null {
  if (typeof event.startsAt === "string") {
    return Number.isFinite(Date.parse(event.startsAt)) ? event.startsAt : null;
  }
  return dublinDateTimeToInstant(eventDateKey(event, legacyDate), eventTimeValue(event));
}

export function eventIsCurrentAt(event: TimelineEvent, now: Date, legacyDate: string): boolean {
  const start = eventStartInstant(event, legacyDate);
  return start !== null && currentEventProgress(start, event.duration, now) !== null;
}

export function eventOccursOnDate(event: TimelineEvent, date: string, legacyDate: string): boolean {
  const start = eventStartInstant(event, legacyDate);
  const bounds = dublinDayBounds(date);
  // Legacy wall times can be ambiguous during the repeated Dublin hour.
  // Keep those rows on their stored day even though they cannot be labelled
  // as current until the owner saves an exact instant.
  // ADR-0003
  if (!start) return eventDateKey(event, legacyDate) === date;
  if (!bounds) return false;
  const startTime = Date.parse(start);
  const endTime = startTime + event.duration * 60_000;
  return startTime < Date.parse(bounds.end) && endTime > Date.parse(bounds.start);
}
