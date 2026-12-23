import { isDateKey } from '../src/calendar-time.ts';
import { toUtcInstant } from '../src/instant.ts';
import { isRecord } from '../src/model.ts';
import type {
  ImportedCalendar,
  ImportedCalendarEvent,
  ImportedTask,
  ImportedTaskList,
  PaginationPage,
} from './provider-model.ts';
import {
  INVALID,
  isNonEmptyText,
  optionalBoolean,
  optionalInstant,
  optionalText,
  pageToken,
  titleOrFallback,
} from './provider-values.ts';

export const MICROSOFT_DUBLIN_TIME_ZONE = "GMT Standard Time";
export function parseGraphPage<T, M>(
  payload: unknown,
  itemParser: (item: unknown) => T | null,
  metadataParser: (record: Record<string, unknown>) => M | null,
): PaginationPage<T, M> | null {
  if (!isRecord(payload) || !Array.isArray(payload.value)) return null;
  const records: T[] = [];
  for (const item of payload.value) {
    const parsed = itemParser(item);
    if (parsed === null) return null;
    records.push(parsed);
  }
  const nextCursor = pageToken(payload["@odata.nextLink"]);
  if (nextCursor === INVALID) return null;
  const metadata = metadataParser(payload);
  if (metadata === null) return null;
  return { records, nextCursor, metadata };
}

export function parseMicrosoftCalendar(value: unknown): ImportedCalendar | null {
  if (!isRecord(value) || !isNonEmptyText(value.id)) return null;
  const title = optionalText(value.name);
  const primary = optionalBoolean(value.isDefaultCalendar, false);
  if (title === INVALID || primary === INVALID) return null;
  return {
    provider: "microsoft",
    externalId: value.id,
    title: titleOrFallback(title, "Untitled calendar"),
    isPrimary: primary,
  };
}

function parseMicrosoftDateTime(value: unknown): { readonly dateTime: string; readonly timeZone: string } | null {
  if (!isRecord(value) || typeof value.dateTime !== "string" || !isNonEmptyText(value.timeZone)) return null;
  const date = value.dateTime.slice(0, 10);
  if (!isDateKey(date) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?$/.test(value.dateTime)) {
    return null;
  }
  return { dateTime: value.dateTime, timeZone: value.timeZone };
}

type DublinDateTimeParts = Readonly<{
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
}>;

const dublinFormatter = new Intl.DateTimeFormat("en-IE", {
  timeZone: "Europe/Dublin",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function dublinPartNumber(parts: Intl.DateTimeFormatPart[], type: Intl.DateTimeFormatPartTypes): number | null {
  const value = parts.find(part => part.type === type)?.value;
  return value !== undefined && /^\d+$/.test(value) ? Number(value) : null;
}

function dublinPartsAt(instant: number): Omit<DublinDateTimeParts, "millisecond"> | null {
  const parts = dublinFormatter.formatToParts(new Date(instant));
  const year = dublinPartNumber(parts, "year");
  const month = dublinPartNumber(parts, "month");
  const day = dublinPartNumber(parts, "day");
  const hour = dublinPartNumber(parts, "hour");
  const minute = dublinPartNumber(parts, "minute");
  const second = dublinPartNumber(parts, "second");
  return year === null || month === null || day === null || hour === null || minute === null || second === null
    ? null
    : { year, month, day, hour, minute, second };
}

function parseDublinLocalDateTime(value: string): DublinDateTimeParts | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?$/.exec(value);
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  const millisecond = match[7] === undefined ? 0 : Number(match[7].slice(0, 3).padEnd(3, "0"));
  if (![year, month, day, hour, minute, second, millisecond].every(Number.isSafeInteger)) return null;
  const date = `${match[1]}-${match[2]}-${match[3]}`;
  if (!isDateKey(date) || hour > 23 || minute > 59 || second > 59 || millisecond > 999) return null;
  return { year, month, day, hour, minute, second, millisecond };
}

function dublinLocalInstant(value: string): string | null {
  const local = parseDublinLocalDateTime(value);
  if (local === null) return null;
  const naive = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second, local.millisecond);
  const candidates = new Set<number>();
  for (const sample of [naive - 86_400_000, naive, naive + 86_400_000]) {
    const rendered = dublinPartsAt(sample);
    if (rendered === null) return null;
    const wholeSecond = Math.floor(sample / 1_000) * 1_000;
    const offset = Date.UTC(rendered.year, rendered.month - 1, rendered.day, rendered.hour, rendered.minute, rendered.second) - wholeSecond;
    const candidate = naive - offset;
    const check = dublinPartsAt(candidate);
    if (
      check !== null && check.year === local.year && check.month === local.month && check.day === local.day &&
      check.hour === local.hour && check.minute === local.minute && check.second === local.second
    ) candidates.add(candidate);
  }
  if (candidates.size !== 1) return null;
  return new Date([...candidates][0]).toISOString();
}

function parseMicrosoftInstant(value: unknown): string | null {
  const dateTime = parseMicrosoftDateTime(value);
  if (dateTime === null) return null;
  if (/(?:Z|[+-]\d{2}:\d{2})$/.test(dateTime.dateTime)) return toUtcInstant(dateTime.dateTime);
  if (dateTime.timeZone === "UTC") return toUtcInstant(`${dateTime.dateTime}Z`);
  return dateTime.timeZone === MICROSOFT_DUBLIN_TIME_ZONE ? dublinLocalInstant(dateTime.dateTime) : null;
}

// keep To Do due dates in the provider's local zone to avoid shifting the date
// calendarView supplies Dublin all-day values, so callers must check that zone
function parseMicrosoftDate(value: unknown, expectedTimeZone?: string): string | null {
  const dateTime = parseMicrosoftDateTime(value);
  if (dateTime === null || (expectedTimeZone !== undefined && dateTime.timeZone !== expectedTimeZone)) return null;
  return /^\d{4}-\d{2}-\d{2}T00:00:00(?:\.\d+)?$/.test(dateTime.dateTime)
    ? dateTime.dateTime.slice(0, 10)
    : null;
}

export function parseMicrosoftCalendarEvent(calendarId: string, value: unknown): ImportedCalendarEvent | null {
  if (!isRecord(value) || !isNonEmptyText(value.id)) return null;
  const title = optionalText(value.subject);
  const cancelled = optionalBoolean(value.isCancelled, false);
  if (title === INVALID || cancelled === INVALID) return null;

  if (cancelled) {
    return {
      provider: "microsoft",
      calendarId,
      externalId: value.id,
      title: titleOrFallback(title, "Cancelled event"),
      state: "cancelled",
      start: null,
      end: null,
      isAllDay: null,
      updatedAt: null,
    };
  }

  if (typeof value.isAllDay !== "boolean") return null;
  const start = value.isAllDay
    ? parseMicrosoftDate(value.start, MICROSOFT_DUBLIN_TIME_ZONE)
    : parseMicrosoftInstant(value.start);
  const end = value.isAllDay
    ? parseMicrosoftDate(value.end, MICROSOFT_DUBLIN_TIME_ZONE)
    : parseMicrosoftInstant(value.end);
  if (start === null || end === null) return null;
  return {
    provider: "microsoft",
    calendarId,
    externalId: value.id,
    title: titleOrFallback(title, "Untitled event"),
    state: "active",
    start: value.isAllDay ? { kind: "date", value: start } : { kind: "instant", value: start },
    end: value.isAllDay ? { kind: "date", value: end } : { kind: "instant", value: end },
    isAllDay: value.isAllDay,
    updatedAt: null,
  };
}

export function parseMicrosoftTaskList(value: unknown): ImportedTaskList | null {
  if (!isRecord(value) || !isNonEmptyText(value.id)) return null;
  const title = optionalText(value.displayName);
  if (title === INVALID) return null;
  return {
    provider: "microsoft",
    externalId: value.id,
    title: titleOrFallback(title, "Untitled task list"),
  };
}

const microsoftTaskStates = new Set([
  "notStarted",
  "inProgress",
  "completed",
  "waitingOnOthers",
  "deferred",
  "unknownFutureValue",
]);

export function parseMicrosoftTask(taskListId: string, value: unknown): ImportedTask | null {
  if (
    !isRecord(value)
    || !isNonEmptyText(value.id)
    || typeof value.status !== "string"
    || !microsoftTaskStates.has(value.status)
  ) return null;
  const title = optionalText(value.title);
  let dueDate: string | null = null;
  if (value.dueDateTime !== undefined && value.dueDateTime !== null) {
    dueDate = parseMicrosoftDate(value.dueDateTime);
    if (dueDate === null) return null;
  }
  const updatedAt = optionalInstant(value.lastModifiedDateTime);
  if (title === INVALID || updatedAt === INVALID) return null;
  return {
    provider: "microsoft",
    taskListId,
    externalId: value.id,
    title: titleOrFallback(title, "Untitled task"),
    notes: null,
    parentId: null,
    position: null,
    sourceUrl: null,
    state: value.status === "completed" ? "completed" : "open",
    sourceState: value.status,
    dueDate,
    completedAt: null,
    updatedAt,
    version: null,
    isDeleted: false,
  };
}
