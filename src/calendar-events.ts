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

export type TimedBlock = { event: TimelineEvent; start: number; end: number };

export function upcomingBlocks(events: readonly TimelineEvent[], now: Date) {
  const today = dublinDateKey(now);
  const blocks: TimedBlock[] = [];
  let uncertain = false;
  for (const event of events) {
    const instant = eventStartInstant(event, today);
    if (!instant) {
      // a legacy time in the repeated hour cannot safely be treated as free
      uncertain = true;
      continue;
    }
    const start = Date.parse(instant);
    const end = start + event.duration * 60_000;
    if (end > now.getTime()) blocks.push({ event, start, end });
  }
  return { blocks: blocks.sort((a, b) => a.start - b.start), uncertain };
}

export function nextTaskSlot(blocks: readonly TimedBlock[], now: Date, minutes: number) {
  const today = dublinDateKey(now);
  const bounds = dublinDayBounds(today);
  if (!bounds || !Number.isSafeInteger(minutes) || minutes < 1) return null;
  const step = 5 * 60_000;
  let start = (Math.floor(now.getTime() / step) + 1) * step;
  const duration = minutes * 60_000;
  let before: TimelineEvent | undefined;
  for (const block of blocks) {
    if (block.end <= start) continue;
    if (start + duration + step <= block.start) {
      before = block.event;
      break;
    }
    start = Math.ceil(block.end / step) * step;
  }
  if (start + duration > Date.parse(bounds.end)) return null;
  const time = dublinTimeValue(new Date(start));
  if (dublinDateTimeToInstant(today, time) !== new Date(start).toISOString()) return null;
  return { start, time, end: dublinTimeValue(new Date(start + duration)), before };
}
