import { addCalendarDays, dublinDateKey, isDateKey, isTimeValue } from './calendar-time.ts';
import { isIsoInstant, isRecord, type Area } from './model.ts';

const areaKeywords: Array<[Area, readonly string[]]> = [
  ['University', ['university', 'uni', 'college', 'study', 'exam', 'lecture']],
  ['Work', ['work', 'job', 'office', 'client']],
  ['Health', ['health', 'gym', 'fitness', 'doctor']],
  ['Admin', ['admin', 'bill', 'bills', 'errand', 'errands', 'finance', 'tax']],
];

export function defaultAreaForList(name: string): Area {
  const words = new Set(name.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
  return areaKeywords.find(([, keywords]) => keywords.some(keyword => words.has(keyword)))?.[0] ?? 'Personal';
}

export function listAreaKey(provider: string, containerId: string): string {
  return `${provider}:id:${containerId}`;
}

export function areaForList(
  listAreas: Record<string, Area> | undefined,
  provider: string,
  containerId: string,
  name: string,
): Area {
  return listAreas?.[listAreaKey(provider, containerId)] ?? listAreas?.[`${provider}:${name}`] ?? defaultAreaForList(name);
}

type CalendarContextItem = {
  title: string;
  startsAt: string | null;
  startsOn: string | null;
  endsAt?: string | null;
  endsOn?: string | null;
  allDay?: boolean;
};

const titleCollator = new Intl.Collator(undefined, { sensitivity: 'variant' });

type DecoratedCalendarItem<T extends CalendarContextItem> = {
  item: T;
  day: string;
  allDay: boolean;
  instant: number;
};

function decorateCalendarItem<T extends CalendarContextItem>(item: T): DecoratedCalendarItem<T> {
  const hasStartDate = Boolean(item.startsOn && isDateKey(item.startsOn));
  const instant = item.startsAt ? Date.parse(item.startsAt) : Number.NaN;
  const day = hasStartDate
    ? item.startsOn!
    : Number.isFinite(instant)
      ? dublinDateKey(new Date(instant))
      : '';
  return {
    item,
    day,
    allDay: item.allDay === true || hasStartDate,
    instant: Number.isFinite(instant) ? instant : Number.POSITIVE_INFINITY,
  };
}

function compareDecorated<T extends CalendarContextItem>(first: DecoratedCalendarItem<T>, second: DecoratedCalendarItem<T>): number {
  if (first.day !== second.day) return first.day < second.day ? -1 : 1;
  if (first.allDay !== second.allDay) return first.allDay ? -1 : 1;
  const timeOrder = first.instant - second.instant;
  if (Number.isFinite(timeOrder) && timeOrder !== 0) return timeOrder;
  return titleCollator.compare(first.item.title, second.item.title);
}

// ends are exclusive, so an event that stops at midnight does not reach the next day
function lastCalendarDay({ item, day }: DecoratedCalendarItem<CalendarContextItem>): string {
  const endsAt = item.endsAt ? Date.parse(item.endsAt) : Number.NaN;
  const last = isDateKey(item.startsOn)
    ? isDateKey(item.endsOn) ? addCalendarDays(item.endsOn, -1) : day
    : Number.isFinite(endsAt) ? dublinDateKey(new Date(endsAt - 1)) : day;
  return last > day ? last : day;
}

// assign timed events to Dublin dates. All-day date keys must stay on their original date
export function filterCalendarContextByDateRange<T extends CalendarContextItem>(
  items: readonly T[],
  startDate: string,
  endDate: string,
): T[] {
  if (!isDateKey(startDate) || !isDateKey(endDate) || startDate > endDate) return [];

  const decorated: DecoratedCalendarItem<T>[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const entry = decorateCalendarItem(items[i]!);
    if (entry.day && entry.day <= endDate && lastCalendarDay(entry) >= startDate) decorated.push(entry);
  }
  decorated.sort(compareDecorated);
  return decorated.map(entry => entry.item);
}

export function sortTodayCalendarContext<T extends CalendarContextItem>(items: readonly T[], now = new Date()): T[] {
  const today = dublinDateKey(now);
  const decorated = items.map(decorateCalendarItem);
  decorated.sort((first, second) => {
    const firstCurrentOrUpcoming = first.day >= today;
    const secondCurrentOrUpcoming = second.day >= today;
    if (firstCurrentOrUpcoming !== secondCurrentOrUpcoming) return firstCurrentOrUpcoming ? -1 : 1;
    if (firstCurrentOrUpcoming) return compareDecorated(first, second);
    if (second.day !== first.day) return second.day < first.day ? -1 : 1;
    return compareDecorated(first, second);
  });
  return decorated.map(entry => entry.item);
}

export type Provider = 'google' | 'microsoft' | 'todoist' | 'linear';
type SyncState = 'idle' | 'syncing' | 'failed';
type ConnectionState = 'connected' | 'needs_reconnect';

type Connection = {
  connectionId: string;
  state: ConnectionState;
  scopes: string[];
  connectedAt: string;
  lastSyncedAt: string | null;
  lastError: string | null;
};

export type ProviderStatus = {
  provider: Provider;
  displayName: string;
  configured: boolean;
  connection: Connection | null;
  sync: { state: SyncState; completedAt: string | null; lastError: string | null };
  calendarEventCount: number;
  taskCount: number;
};

export type ImportedRecord = {
  id: number;
  provider: Provider;
  connectionId: string | null;
  kind: 'calendar_event' | 'task';
  containerId: string;
  containerName: string;
  externalId: string;
  title: string;
  status: string | null;
  startsAt: string | null;
  endsAt: string | null;
  startsOn: string | null;
  endsOn: string | null;
  dueOn: string | null;
  allDay: boolean;
  adoptedTaskId: string | null;
  sourceUrl?: string | null;
  // Todoist and Linear only. For Linear the section is the workflow state
  sectionName?: string | null;
  priority?: number;
  labels?: string[];
  dueTime?: string | null;
};

export type Overview = { providers: ProviderStatus[]; records: ImportedRecord[] };

function isProvider(value: unknown): value is Provider {
  return value === 'google' || value === 'microsoft' || value === 'todoist' || value === 'linear';
}

function isConnection(value: unknown): value is Connection {
  return isRecord(value) &&
    typeof value.connectionId === 'string' && value.connectionId.length > 0 &&
    (value.state === 'connected' || value.state === 'needs_reconnect') &&
    Array.isArray(value.scopes) && value.scopes.every(scope => typeof scope === 'string') &&
    typeof value.connectedAt === 'string' &&
    (value.lastSyncedAt === null || typeof value.lastSyncedAt === 'string') &&
    (value.lastError === null || typeof value.lastError === 'string');
}

function isProviderStatus(value: unknown): value is ProviderStatus {
  return isRecord(value) && isProvider(value.provider) && typeof value.displayName === 'string' &&
    typeof value.configured === 'boolean' && (value.connection === null || isConnection(value.connection)) &&
    isRecord(value.sync) && (value.sync.state === 'idle' || value.sync.state === 'syncing' || value.sync.state === 'failed') &&
    (value.sync.completedAt === null || typeof value.sync.completedAt === 'string') &&
    (value.sync.lastError === null || typeof value.sync.lastError === 'string') &&
    typeof value.calendarEventCount === 'number' && Number.isSafeInteger(value.calendarEventCount) && value.calendarEventCount >= 0 &&
    typeof value.taskCount === 'number' && Number.isSafeInteger(value.taskCount) && value.taskCount >= 0;
}

function isImportedRecord(value: unknown): value is ImportedRecord {
  return isRecord(value) && typeof value.id === 'number' && Number.isSafeInteger(value.id) &&
    isProvider(value.provider) && (value.kind === 'calendar_event' || value.kind === 'task') &&
    (value.connectionId === null || typeof value.connectionId === 'string') &&
    typeof value.containerId === 'string' && typeof value.containerName === 'string' &&
    typeof value.externalId === 'string' && typeof value.title === 'string' &&
    (value.status === null || typeof value.status === 'string') &&
    (value.startsAt === null || isIsoInstant(value.startsAt)) &&
    (value.endsAt === null || isIsoInstant(value.endsAt)) &&
    (value.startsOn === null || isDateKey(value.startsOn)) &&
    (value.endsOn === null || isDateKey(value.endsOn)) &&
    (value.dueOn === null || typeof value.dueOn === 'string') && typeof value.allDay === 'boolean' &&
    (value.adoptedTaskId === null || typeof value.adoptedTaskId === 'string') &&
    (value.sectionName === undefined || value.sectionName === null || typeof value.sectionName === 'string') &&
    (value.priority === undefined || (typeof value.priority === 'number' && Number.isInteger(value.priority) && value.priority >= 1 && value.priority <= 4)) &&
    (value.labels === undefined || (Array.isArray(value.labels) && value.labels.every(label => typeof label === 'string'))) &&
    (value.dueTime === undefined || value.dueTime === null || isTimeValue(value.dueTime)) &&
    (value.sourceUrl === undefined || value.sourceUrl === null || (typeof value.sourceUrl === 'string' && value.sourceUrl.startsWith('https://')));
}

export function todayLinearIssues(records: readonly ImportedRecord[], today: string): ImportedRecord[] {
  return records
    .filter(record => record.provider === 'linear' && (record.status === 'started' || (record.dueOn !== null && record.dueOn <= today)))
    .sort((first, second) => (first.dueOn ?? '9999').localeCompare(second.dueOn ?? '9999') || (second.priority ?? 1) - (first.priority ?? 1));
}

export function isOverview(value: unknown): value is Overview {
  return isRecord(value) && Array.isArray(value.providers) && value.providers.every(isProviderStatus) &&
    Array.isArray(value.records) && value.records.every(isImportedRecord);
}
