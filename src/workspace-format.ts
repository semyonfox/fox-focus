import { addCalendarDays, dublinDateKey, dublinDateTimeToInstant } from "./calendar-time.ts";
import type { Area, InboxStatus, Reminder, ReminderMode, ReminderState, Task } from "./model.ts";
import { deadlineDateLabel } from "./task-projection.ts";

export function areaClass(area: Area): string {
  return area.toLowerCase();
}

export function formatDuration(duration: number): string {
  return `${duration} min`;
}

export function parseDuration(value: string, fallback = 30): number {
  const match = value.match(/\d+/);
  const parsed = match ? Number.parseInt(match[0], 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function isValidTime(value: string): boolean {
  return /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
}

export function formatStatus(status: InboxStatus): string {
  if (status === "draft-ready") return "Draft ready";
  if (status === "waiting-on-agent") return "Saved locally";
  if (status === "handled") return "Handled";
  return "New";
}

function formatReminderMode(mode: ReminderMode): string {
  if (mode === "one-hour") return "1 hour before";
  if (mode === "morning") return "09:00 on the day";
  return "No reminder";
}

export function formatCreatedAt(createdAt: string | undefined): string | null {
  if (!createdAt) return null;
  return new Intl.DateTimeFormat("en-IE", {
    day: "numeric",
    month: "short",
    timeZone: "Europe/Dublin",
  }).format(new Date(createdAt));
}

export function formatDublinInstant(value: string | null): string {
  if (!value) return "Unknown time";
  const instant = new Date(value);
  if (Number.isNaN(instant.getTime())) return "Unknown time";
  return new Intl.DateTimeFormat("en-IE", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Dublin",
  }).format(instant);
}

export function reminderTimingLabel(reminder: DisplayReminder, now = Date.now()): string {
  if (reminder.firedAt) return "fired";
  if (!reminder.fireAt) return "needs a planned time";
  return Date.parse(reminder.fireAt) <= now ? "past" : "scheduled";
}

export function legacyDeadlineDate(due: string, today: string): string {
  if (due === "Today") return today;
  if (due === "Tomorrow") return addCalendarDays(today, 1);
  if (due !== "Friday") return "";
  const day = new Date(`${today}T12:00:00Z`).getUTCDay();
  return addCalendarDays(today, (5 - day + 7) % 7);
}

export function taskDeadlineLabel(task: Task, today: string): string {
  return task.deadlineDate ? deadlineDateLabel(task.deadlineDate, today) : task.due;
}

export function updateReminder(
  reminders: Reminder[],
  targetId: string,
  targetType: Reminder["targetType"],
  title: string,
  mode: ReminderMode,
  startsAt?: string | null,
): Reminder[] {
  const withoutTarget = reminders.filter(
    (reminder) => !(reminder.targetId === targetId && reminder.targetType === targetType),
  );

  if (mode === "none") return withoutTarget;

  let fireAt: string | undefined;
  if (startsAt) {
    if (mode === "one-hour") fireAt = new Date(Date.parse(startsAt) - 60 * 60 * 1000).toISOString();
    else fireAt = dublinDateTimeToInstant(dublinDateKey(new Date(startsAt)), "09:00") ?? undefined;
  }

  return [
    ...withoutTarget,
    {
      id: `reminder-${targetId}`,
      targetId,
      targetType,
      title,
      mode,
      when: formatReminderMode(mode),
      state: "scheduled",
      ...(fireAt ? { fireAt } : {}),
    },
  ];
}

export function reminderModeFor(reminders: Reminder[], targetId: string): ReminderMode {
  return reminders.find((reminder) => reminder.targetId === targetId)?.mode ?? "none";
}

export type DisplayReminder = {
  id: string;
  targetId: string;
  targetType: "task" | "event";
  title: string;
  when: string;
  state: ReminderState;
  fireAt?: string;
  firedAt?: string;
  source: "workspace" | "row" | "hermes";
};
