export const DUBLIN_TIME_ZONE = "Europe/Dublin";

const MONTH_DAYS = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const TIME_VALUE_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const DAY_IN_MILLISECONDS = 86_400_000;

type DateParts = Readonly<{
  year: number;
  month: number;
  day: number;
}>;

type DublinDateTimeParts = DateParts & Readonly<{
  hour: number;
  minute: number;
}>;

const dublinDateTimeFormatter = new Intl.DateTimeFormat("sv-SE", {
  timeZone: DUBLIN_TIME_ZONE,
  calendar: "gregory",
  numberingSystem: "latn",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const dublinHourOffsetCache = new Map<number, number>();
const formatDublinFormatterCache = new Map<string, Intl.DateTimeFormat>();
const formatDublinOutputCache = new Map<string, string>();
const DEFAULT_DATE_FORMAT_OPTIONS: Intl.DateTimeFormatOptions = { weekday: "long", day: "numeric", month: "short" };

function utcTimestamp(parts: DublinDateTimeParts): number {
  if (parts.year >= 100) {
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0, 0);
  }
  const date = new Date(0);
  date.setUTCFullYear(parts.year, parts.month - 1, parts.day);
  date.setUTCHours(parts.hour, parts.minute, 0, 0);
  return date.getTime();
}

export function digitPair(value: string, index: number): number {
  const tens = value.charCodeAt(index);
  const ones = value.charCodeAt(index + 1);
  if (tens < 48 || tens > 57 || ones < 48 || ones > 57) return -1;
  return (tens - 48) * 10 + (ones - 48);
}

export function validDateParts(year: number, month: number, day: number): boolean {
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = month === 2 && year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return day <= (leap ? 29 : MONTH_DAYS[month]!);
}

function parseDateKey(value: string): DateParts | null {
  if (value.length !== 10 || value.charCodeAt(4) !== 45 || value.charCodeAt(7) !== 45) return null;
  const hi = digitPair(value, 0);
  const lo = digitPair(value, 2);
  const month = digitPair(value, 5);
  const day = digitPair(value, 8);
  if (hi < 0 || lo < 0 || month < 0 || day < 0) return null;
  const year = hi * 100 + lo;
  return validDateParts(year, month, day) ? { year, month, day } : null;
}

function dublinOffsetMsForHour(bucket: number): number {
  let offset = dublinHourOffsetCache.get(bucket);
  if (offset === undefined) {
    const startMs = bucket * 3_600_000;
    const text = dublinDateTimeFormatter.format(new Date(startMs));
    const localMs = Date.UTC(
      Number(text.slice(0, 4)),
      Number(text.slice(5, 7)) - 1,
      Number(text.slice(8, 10)),
      Number(text.slice(11, 13)),
      Number(text.slice(14, 16)),
    );
    offset = localMs - startMs;
    if (dublinHourOffsetCache.size >= 4096) dublinHourOffsetCache.clear();
    dublinHourOffsetCache.set(bucket, offset);
  }
  return offset;
}

function dublinParts(date: Date): DublinDateTimeParts | null {
  const ms = date.getTime();
  if (!Number.isFinite(ms)) return null;
  if (ms >= 0) {
    const shifted = new Date(ms + dublinOffsetMsForHour(Math.floor(ms / 3_600_000)));
    return {
      year: shifted.getUTCFullYear(),
      month: shifted.getUTCMonth() + 1,
      day: shifted.getUTCDate(),
      hour: shifted.getUTCHours(),
      minute: shifted.getUTCMinutes(),
    };
  }
  const text = dublinDateTimeFormatter.format(date);
  return {
    year: Number(text.slice(0, 4)),
    month: Number(text.slice(5, 7)),
    day: Number(text.slice(8, 10)),
    hour: Number(text.slice(11, 13)),
    minute: Number(text.slice(14, 16)),
  };
}

function formatDateParts({ year, month, day }: DateParts): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function assertDateKey(value: string): DateParts {
  const parts = parseDateKey(value);
  if (parts === null) throw new RangeError(`Invalid calendar date: ${value}`);
  return parts;
}

function assertNonNegativeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} must be a non-negative integer`);
}

export function isDateKey(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 10 || value.charCodeAt(4) !== 45 || value.charCodeAt(7) !== 45) return false;
  const hi = digitPair(value, 0);
  const lo = digitPair(value, 2);
  const month = digitPair(value, 5);
  const day = digitPair(value, 8);
  return hi >= 0 && lo >= 0 && month >= 0 && day >= 0 && validDateParts(hi * 100 + lo, month, day);
}

export function isTimeValue(value: unknown): value is string {
  return typeof value === "string" && TIME_VALUE_PATTERN.test(value);
}

export function dublinDateKey(value: Date): string {
  const parts = dublinParts(value);
  if (parts === null) throw new RangeError("Expected a valid instant");
  return formatDateParts(parts);
}

/** Formats a date-only value without allowing the host system time zone to shift its day. */
export function formatDublinDateKey(
  dateKey: string,
  options: Intl.DateTimeFormatOptions = DEFAULT_DATE_FORMAT_OPTIONS,
): string {
  const optionsKey = options === DEFAULT_DATE_FORMAT_OPTIONS ? "default" : JSON.stringify(options);
  const cacheKey = `${optionsKey}\0${dateKey}`;
  const cached = formatDublinOutputCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const parts = assertDateKey(dateKey);
  let formatter = formatDublinFormatterCache.get(optionsKey);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-IE", {
      ...options,
      timeZone: DUBLIN_TIME_ZONE,
      calendar: "gregory",
      numberingSystem: "latn",
    });
    if (formatDublinFormatterCache.size >= 32) formatDublinFormatterCache.clear();
    formatDublinFormatterCache.set(optionsKey, formatter);
  }
  const result = formatter.format(new Date(utcTimestamp({ ...parts, hour: 12, minute: 0 })));
  if (formatDublinOutputCache.size >= 1024) formatDublinOutputCache.clear();
  formatDublinOutputCache.set(cacheKey, result);
  return result;
}

/** Adds whole calendar days rather than fixed 24-hour periods. */
export function addCalendarDays(dateKey: string, delta: number): string {
  const parts = assertDateKey(dateKey);
  if (!Number.isSafeInteger(delta)) throw new RangeError("delta must be an integer");

  const date = new Date(utcTimestamp({ ...parts, hour: 0, minute: 0 }));
  date.setUTCDate(date.getUTCDate() + delta);
  const result = formatDateParts({
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  });
  if (!Number.isFinite(date.getTime()) || !isDateKey(result)) throw new RangeError("Result is outside the supported date range");
  return result;
}

export function calendarDateWindow(dateKey: string, daysBefore: number, daysAfter: number): string[] {
  assertDateKey(dateKey);
  assertNonNegativeInteger(daysBefore, "daysBefore");
  assertNonNegativeInteger(daysAfter, "daysAfter");
  if (!Number.isSafeInteger(daysBefore + daysAfter + 1)) throw new RangeError("Date window is too large");

  const dates: string[] = [];
  for (let offset = -daysBefore; offset <= daysAfter; offset += 1) {
    dates.push(addCalendarDays(dateKey, offset));
  }
  return dates;
}

export function addCalendarMonths(dateKey: string, delta: number): string {
  const parts = assertDateKey(dateKey);
  if (!Number.isSafeInteger(delta)) throw new RangeError("delta must be an integer");

  const date = new Date(utcTimestamp({ ...parts, day: 1, hour: 0, minute: 0 }));
  date.setUTCMonth(date.getUTCMonth() + delta);
  const monthEnd = new Date(date);
  monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1, 0);
  const result = formatDateParts({
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: Math.min(parts.day, monthEnd.getUTCDate()),
  });
  if (!Number.isFinite(date.getTime()) || !isDateKey(result)) throw new RangeError("Result is outside the supported date range");
  return result;
}

// return null for DST gaps and repeated times so callers cannot silently choose an instant
// ADR-0003
export function dublinDateTimeToInstant(dateKey: string, time: string): string | null {
  const date = parseDateKey(dateKey);
  if (date === null || !isTimeValue(time)) return null;

  const [hourText, minuteText] = time.split(":");
  const local = { ...date, hour: Number(hourText), minute: Number(minuteText) };
  const naive = utcTimestamp(local);
  const candidates = new Set<number>();

  for (const sample of [naive - DAY_IN_MILLISECONDS, naive, naive + DAY_IN_MILLISECONDS]) {
    const rendered = dublinParts(new Date(sample));
    if (rendered === null) return null;
    const offset = utcTimestamp(rendered) - sample;
    const candidate = naive - offset;
    const roundTrip = dublinParts(new Date(candidate));
    if (
      roundTrip !== null &&
      roundTrip.year === local.year &&
      roundTrip.month === local.month &&
      roundTrip.day === local.day &&
      roundTrip.hour === local.hour &&
      roundTrip.minute === local.minute
    ) {
      candidates.add(candidate);
    }
  }

  return candidates.size === 1 ? new Date([...candidates][0]).toISOString() : null;
}

export function dublinTimeValue(instant: string | Date): string {
  const date = instant instanceof Date ? instant : new Date(instant);
  const parts = dublinParts(date);
  if (parts === null) throw new RangeError("Expected a valid instant");
  return `${String(parts.hour).padStart(2, "0")}:${String(parts.minute).padStart(2, "0")}`;
}

/** UTC bounds for one Dublin calendar day. Handles 23 and 25 hour DST days. */
export function dublinDayBounds(dateKey: string): { start: string; end: string } | null {
  if (!isDateKey(dateKey)) return null;
  const start = dublinDateTimeToInstant(dateKey, "00:00");
  const end = dublinDateTimeToInstant(addCalendarDays(dateKey, 1), "00:00");
  return start && end ? { start, end } : null;
}

/** Elapsed fraction of a running event, using exact instants across DST changes. */
export function currentEventProgress(startsAt: string, durationMinutes: number, now: Date): number | null {
  const elapsed = now.getTime() - Date.parse(startsAt);
  const duration = durationMinutes * 60_000;
  return Number.isFinite(elapsed) && Number.isFinite(duration) && duration > 0 && elapsed >= 0 && elapsed < duration
    ? elapsed / duration
    : null;
}
