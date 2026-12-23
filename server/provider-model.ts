
export type Provider = "google" | "microsoft";

export type ProviderOperation =
  | "google.calendar-list"
  | "google.calendar-events"
  | "google.calendar-snapshot"
  | "google.calendar-changes"
  | "google.task-lists"
  | "google.tasks"
  | "google.task-create"
  | "google.task-create-reconcile"
  | "google.task-status-update"
  | "microsoft.calendar-list"
  | "microsoft.calendar-view"
  | "microsoft.todo-lists"
  | "microsoft.todo-tasks";

export type ProviderReadFailureStatus =
  | "invalid-request"
  | "reauthorization-required"
  | "permission-denied"
  | "not-found"
  | "resync-required"
  | "rate-limited"
  | "remote-error"
  | "invalid-response"
  | "network-error";

export interface ProviderReadFailure {
  readonly status: ProviderReadFailureStatus;
  readonly provider: Provider;
  readonly operation: ProviderOperation;
  readonly httpStatus?: number;
  readonly retryAfterSeconds?: number;
}

interface ProviderReadSuccess<T> {
  readonly status: "ok";
  readonly provider: Provider;
  readonly operation: ProviderOperation;
  readonly pageCount: number;
  readonly value: T;
}

export type ProviderReadResult<T> = ProviderReadSuccess<T> | ProviderReadFailure;

type ProviderWriteFailureStatus =
  | ProviderReadFailureStatus
  | "conflict"
  | "verification-failed";

export type ProviderWritePhase = "preflight" | "update" | "readback";

export interface ProviderWriteFailure {
  readonly status: ProviderWriteFailureStatus;
  readonly provider: Provider;
  readonly operation: ProviderOperation;
  readonly phase: ProviderWritePhase;
  readonly httpStatus?: number;
  readonly retryAfterSeconds?: number;
  readonly currentTask?: ImportedTask;
}

export interface ProviderWriteSuccess<T> {
  readonly status: "ok";
  readonly provider: Provider;
  readonly operation: ProviderOperation;
  readonly value: T;
}

export type ProviderWriteResult<T> = ProviderWriteSuccess<T> | ProviderWriteFailure;

export type ImportedTime =
  | { readonly kind: "date"; readonly value: string }
  | { readonly kind: "instant"; readonly value: string };

export interface ImportedCalendar {
  readonly provider: Provider;
  readonly externalId: string;
  readonly title: string;
  readonly isPrimary: boolean;
}

interface ImportedCalendarEventBase {
  readonly provider: Provider;
  readonly calendarId: string;
  readonly externalId: string;
  readonly title: string;
  readonly updatedAt: string | null;
}

interface ImportedActiveCalendarEvent extends ImportedCalendarEventBase {
  readonly state: "active";
  readonly start: ImportedTime;
  readonly end: ImportedTime;
  readonly isAllDay: boolean;
}

/** Cancelled event tombstones can legally omit event timing and title fields. */
interface ImportedCancelledCalendarEvent extends ImportedCalendarEventBase {
  readonly state: "cancelled";
  readonly start: null;
  readonly end: null;
  readonly isAllDay: null;
}

export type ImportedCalendarEvent =
  | ImportedActiveCalendarEvent
  | ImportedCancelledCalendarEvent;

export interface ImportedTaskList {
  readonly provider: Provider;
  readonly externalId: string;
  readonly title: string;
}

export interface ImportedTask {
  readonly provider: Provider;
  readonly taskListId: string;
  readonly externalId: string;
  readonly title: string;
  readonly notes: string | null;
  readonly parentId: string | null;
  readonly position: string | null;
  readonly sourceUrl: string | null;
  readonly state: "open" | "completed";
  readonly sourceState: string;
  /** A date-only due value. Neither provider supplies a reliable due instant. */
  readonly dueDate: string | null;
  readonly completedAt: string | null;
  readonly updatedAt: string | null;
  readonly version: string | null;
  /** Google supplies task tombstones; Microsoft polling does not. */
  readonly isDeleted: boolean;
  /** False for provider-owned assignments that this app must not mutate. */
  readonly completionWritable?: boolean;
}

export type PaginationPage<T, M> = {
  readonly records: readonly T[];
  readonly nextCursor: string | null;
  readonly metadata: M;
};

export function failure(
  status: ProviderReadFailureStatus,
  provider: Provider,
  operation: ProviderOperation,
  extras: Pick<ProviderReadFailure, "httpStatus" | "retryAfterSeconds"> = {},
): ProviderReadFailure {
  return { status, provider, operation, ...extras };
}

export function success<T>(
  provider: Provider,
  operation: ProviderOperation,
  pageCount: number,
  value: T,
): ProviderReadSuccess<T> {
  return { status: "ok", provider, operation, pageCount, value };
}

export function writeFailure(
  status: ProviderWriteFailureStatus,
  provider: Provider,
  operation: ProviderOperation,
  phase: ProviderWritePhase,
  extras: Pick<ProviderWriteFailure, "httpStatus" | "retryAfterSeconds" | "currentTask"> = {},
): ProviderWriteFailure {
  return { status, provider, operation, phase, ...extras };
}

export function writeSuccess<T>(
  provider: Provider,
  operation: ProviderOperation,
  value: T,
): ProviderWriteSuccess<T> {
  return { status: "ok", provider, operation, value };
}
