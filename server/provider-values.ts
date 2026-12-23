import { isDateKey } from '../src/calendar-time.ts';
import { toUtcInstant } from '../src/instant.ts';

export const INVALID = Symbol("invalid-provider-value");
export type Invalid = typeof INVALID;

export function isNonEmptyText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function asCanonicalDate(value: unknown): string | null {
  return isDateKey(value) ? value : null;
}

export function dateFromProviderDue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const date = value.slice(0, 10);
  if (!isDateKey(date)) return null;
  return value === date || toUtcInstant(value) !== null ? date : null;
}

export function optionalInstant(value: unknown): string | null | Invalid {
  if (value === undefined || value === null) return null;
  return toUtcInstant(value) ?? INVALID;
}

export function optionalText(value: unknown): string | null | Invalid {
  if (value === undefined || value === null) return null;
  return typeof value === "string" ? value : INVALID;
}

export function optionalVersion(value: unknown): string | null | Invalid {
  if (value === undefined || value === null) return null;
  return isNonEmptyText(value) && value.length <= 1_024 && !/[\r\n]/.test(value)
    ? value
    : INVALID;
}

export function optionalBoolean(value: unknown, fallback: boolean): boolean | Invalid {
  if (value === undefined || value === null) return fallback;
  return typeof value === "boolean" ? value : INVALID;
}

export function titleOrFallback(value: string | null, fallback: string): string {
  const title = value?.trim() ?? "";
  return title || fallback;
}

export function pageToken(value: unknown): string | null | Invalid {
  if (value === undefined || value === null) return null;
  return isNonEmptyText(value) ? value : INVALID;
}
