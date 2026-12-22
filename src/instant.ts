import { isDateKey } from "./calendar-time.ts";

const monthDays = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function pair(value: string, index: number): number {
  const tens = value.charCodeAt(index);
  const ones = value.charCodeAt(index + 1);
  if (tens < 48 || tens > 57 || ones < 48 || ones > 57) return -1;
  return (tens - 48) * 10 + (ones - 48);
}

function yearOf(value: string): number {
  const hi = pair(value, 0);
  const lo = pair(value, 2);
  return hi < 0 || lo < 0 ? -1 : hi * 100 + lo;
}

function validCalendar(year: number, month: number, day: number): boolean {
  if (year < 100 || month < 1 || month > 12 || day < 1) return false;
  const leap = month === 2 && year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return day <= (leap ? 29 : monthDays[month]!);
}

function validClock(hour: number, minute: number, second: number, fractionZero: boolean): boolean {
  if (minute > 59 || second > 59 || hour < 0) return false;
  if (hour === 24) return minute === 0 && second === 0 && fractionZero;
  return hour <= 23;
}

function separators(value: string): boolean {
  return value.charCodeAt(4) === 45 && value.charCodeAt(7) === 45 && value.charCodeAt(10) === 84 &&
    value.charCodeAt(13) === 58 && value.charCodeAt(16) === 58;
}

function isoMillisZ(value: string): boolean {
  if (!separators(value)) return false;
  const year = yearOf(value);
  const month = pair(value, 5);
  const day = pair(value, 8);
  const hour = pair(value, 11);
  const minute = pair(value, 14);
  const second = pair(value, 17);
  const ms1 = value.charCodeAt(20);
  const ms2 = value.charCodeAt(21);
  const ms3 = value.charCodeAt(22);
  if (year < 0 || minute < 0 || second < 0 || ms1 < 48 || ms1 > 57 || ms2 < 48 || ms2 > 57 || ms3 < 48 || ms3 > 57) return false;
  if (!validCalendar(year, month, day)) return false;
  return validClock(hour, minute, second, ms1 === 48 && ms2 === 48 && ms3 === 48);
}

function isoGeneral(value: string): boolean {
  const length = value.length;
  if (!separators(value)) return false;
  const year = yearOf(value);
  const month = pair(value, 5);
  const day = pair(value, 8);
  const hour = pair(value, 11);
  const minute = pair(value, 14);
  const second = pair(value, 17);
  if (year < 0 || minute < 0 || second < 0) return false;
  if (!validCalendar(year, month, day)) return false;
  let index = 19;
  let fractionZero = true;
  if (value.charCodeAt(19) === 46) {
    let digits = 0;
    index = 20;
    while (digits < 3) {
      const code = value.charCodeAt(index);
      if (code < 48 || code > 57) break;
      if (code !== 48) fractionZero = false;
      digits += 1;
      index += 1;
    }
    if (digits === 0 || (value.charCodeAt(index) >= 48 && value.charCodeAt(index) <= 57)) return false;
  }
  if (!validClock(hour, minute, second, fractionZero)) return false;
  const zone = value.charCodeAt(index);
  if (zone === 90) return index === length - 1;
  if ((zone !== 43 && zone !== 45) || length - index !== 6 || value.charCodeAt(index + 3) !== 58) return false;
  const offsetHour = pair(value, index + 1);
  const offsetMinute = pair(value, index + 4);
  return offsetHour >= 0 && offsetHour <= 23 && offsetMinute >= 0 && offsetMinute <= 59;
}

export function isIsoInstant(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const length = value.length;
  if (length < 20 || length > 29) return false;
  if (length === 24 && value.charCodeAt(23) === 90 && value.charCodeAt(19) === 46) return isoMillisZ(value);
  return isoGeneral(value);
}

const zonedInstant = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

export function toUtcInstant(value: unknown): string | null {
  if (typeof value !== "string") return null;
  // Date.parse moves 30 February to 2 March, so the day is checked first
  if (!isDateKey(zonedInstant.exec(value)?.[1])) return null;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) ? new Date(milliseconds).toISOString() : null;
}
