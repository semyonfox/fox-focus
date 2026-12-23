import { toUtcInstant } from '../src/instant.ts';
import { isRecord } from '../src/model.ts';
import type {
  ImportedCalendar,
  ImportedCalendarEvent,
  ImportedTask,
  ImportedTaskList,
  ImportedTime,
  PaginationPage,
} from './provider-model.ts';
import {
  asCanonicalDate,
  dateFromProviderDue,
  INVALID,
  isNonEmptyText,
  optionalBoolean,
  optionalInstant,
  optionalText,
  optionalVersion,
  pageToken,
  titleOrFallback,
  type Invalid,
} from './provider-values.ts';

function optionalGoogleTaskNotes(value: unknown): string | null | Invalid {
  if (value === undefined || value === null) return null;
  return typeof value === "string" && value.length <= 8_192 ? value : INVALID;
}

function optionalGoogleTaskUrl(value: unknown): string | null | Invalid {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return INVALID;
  try {
    const url = new URL(value);
    return url.origin === "https://tasks.google.com"
      && url.username === ""
      && url.password === ""
      ? url.toString()
      : INVALID;
  } catch {
    return INVALID;
  }
}

export function parseGooglePage<T, M>(
  payload: unknown,
  itemParser: (item: unknown) => T | null,
  metadataParser: (record: Record<string, unknown>) => M | null,
): PaginationPage<T, M> | null {
  if (!isRecord(payload)) return null;
  const rawItems = payload.items;
  if (rawItems !== undefined && !Array.isArray(rawItems)) return null;
  const records: T[] = [];
  for (const item of rawItems ?? []) {
    const parsed = itemParser(item);
    if (parsed === null) return null;
    records.push(parsed);
  }
  const nextCursor = pageToken(payload.nextPageToken);
  if (nextCursor === INVALID) return null;
  const metadata = metadataParser(payload);
  if (metadata === null) return null;
  return { records, nextCursor, metadata };
}

export function parseGoogleCalendar(value: unknown): ImportedCalendar | null {
  if (!isRecord(value) || !isNonEmptyText(value.id)) return null;
  const title = optionalText(value.summary);
  const primary = optionalBoolean(value.primary, false);
  if (title === INVALID || primary === INVALID) return null;
  return {
    provider: "google",
    externalId: value.id,
    title: titleOrFallback(title, "Untitled calendar"),
    isPrimary: primary,
  };
}

function parseGoogleTime(value: unknown): ImportedTime | null {
  if (!isRecord(value)) return null;
  const date = value.date;
  const dateTime = value.dateTime;
  const timeZone = value.timeZone;
  if (timeZone !== undefined && timeZone !== null && typeof timeZone !== "string") return null;
  if (date !== undefined && date !== null) {
    if (dateTime !== undefined && dateTime !== null) return null;
    const parsed = asCanonicalDate(date);
    return parsed === null ? null : { kind: "date", value: parsed };
  }
  const parsed = toUtcInstant(dateTime);
  return parsed === null ? null : { kind: "instant", value: parsed };
}

export function parseGoogleCalendarEvent(calendarId: string, value: unknown): ImportedCalendarEvent | null {
  if (!isRecord(value) || !isNonEmptyText(value.id) || typeof value.status !== "string") return null;
  const title = optionalText(value.summary);
  const updatedAt = optionalInstant(value.updated);
  if (title === INVALID || updatedAt === INVALID) return null;

  if (value.status === "cancelled") {
    return {
      provider: "google",
      calendarId,
      externalId: value.id,
      title: titleOrFallback(title, "Cancelled event"),
      state: "cancelled",
      start: null,
      end: null,
      isAllDay: null,
      updatedAt,
    };
  }
  if (value.status !== "confirmed" && value.status !== "tentative") return null;

  const start = parseGoogleTime(value.start);
  const end = parseGoogleTime(value.end);
  if (start === null || end === null || start.kind !== end.kind) return null;
  return {
    provider: "google",
    calendarId,
    externalId: value.id,
    title: titleOrFallback(title, "Untitled event"),
    state: "active",
    start,
    end,
    isAllDay: start.kind === "date",
    updatedAt,
  };
}

export function parseGoogleTaskList(value: unknown): ImportedTaskList | null {
  if (!isRecord(value) || !isNonEmptyText(value.id)) return null;
  const title = optionalText(value.title);
  if (title === INVALID) return null;
  return {
    provider: "google",
    externalId: value.id,
    title: titleOrFallback(title, "Untitled task list"),
  };
}

export function parseGoogleTask(taskListId: string, value: unknown): ImportedTask | null {
  if (!isRecord(value) || !isNonEmptyText(value.id)) return null;
  const isDeleted = optionalBoolean(value.deleted, false);
  if (isDeleted === INVALID) return null;
  const sourceState = value.status === undefined || value.status === null
    ? isDeleted ? "deleted" : null
    : typeof value.status === "string" ? value.status : null;
  if (sourceState === null || (sourceState !== "needsAction" && sourceState !== "completed" && sourceState !== "deleted")) {
    return null;
  }
  if (!isDeleted && sourceState === "deleted") return null;
  const title = optionalText(value.title);
  const notes = optionalGoogleTaskNotes(value.notes);
  const parentId = optionalVersion(value.parent);
  const position = optionalVersion(value.position);
  const sourceUrl = optionalGoogleTaskUrl(value.webViewLink);
  const due = optionalText(value.due);
  const completedAt = optionalInstant(value.completed);
  const updatedAt = optionalInstant(value.updated);
  const version = optionalVersion(value.etag);
  const isAssigned = value.assignmentInfo !== undefined && value.assignmentInfo !== null;
  if (
    title === INVALID
    || notes === INVALID
    || parentId === INVALID
    || position === INVALID
    || sourceUrl === INVALID
    || due === INVALID
    || completedAt === INVALID
    || updatedAt === INVALID
    || version === INVALID
    || (isAssigned && !isRecord(value.assignmentInfo))
  ) return null;
  const dueDate = due === null ? null : dateFromProviderDue(due);
  if (due !== null && dueDate === null) return null;
  return {
    provider: "google",
    taskListId,
    externalId: value.id,
    title: titleOrFallback(title, "Untitled task"),
    notes,
    parentId,
    position,
    sourceUrl,
    state: sourceState === "completed" ? "completed" : "open",
    sourceState,
    dueDate,
    completedAt,
    updatedAt,
    version,
    isDeleted,
    ...(isAssigned ? { completionWritable: false } : {}),
  };
}
