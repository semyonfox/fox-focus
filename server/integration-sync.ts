import type { RuntimeConfig } from './integration-config.ts';
import type {
  ImportedCalendar,
  ImportedCalendarEvent,
  ImportedTask,
  ProviderReadFailure,
  ProviderReadResult,
} from './provider-model.ts';
import {
  listGoogleCalendarEvents,
  listGoogleCalendars,
  listGoogleTaskLists,
  listGoogleTasks,
  listMicrosoftCalendars,
  listMicrosoftCalendarView,
  listMicrosoftTodoLists,
  listMicrosoftTodoTasks,
} from './providers.ts';
import type { ImportedRecord, Provider, Store } from './store.ts';

export class SyncFailure extends Error {
  readonly needsReconnect: boolean;

  constructor(needsReconnect = false) {
    super('Provider sync failed');
    this.name = 'SyncFailure';
    this.needsReconnect = needsReconnect;
  }
}

export class ConnectionChanged extends Error {}

function resultRecords<T>(result: ProviderReadResult<{ records: readonly T[] }>): readonly T[] {
  if (result.status === 'ok') return result.value.records;
  throw providerReadFailure(result);
}

function providerReadFailure(failure: ProviderReadFailure): SyncFailure {
  return new SyncFailure(
    failure.status === 'reauthorization-required' || failure.status === 'permission-denied',
  );
}

function providerClient(config: RuntimeConfig, accessToken: string) {
  return {
    accessToken,
    fetch: config.fetch,
    signal: AbortSignal.timeout(config.providerReadTimeoutMs),
  };
}

function scopeError(failure: ProviderReadFailure): string {
  return `${failure.operation}: ${failure.status}`;
}

function eventRecord(
  provider: Provider,
  calendar: ImportedCalendar,
  event: ImportedCalendarEvent,
): ImportedRecord | null {
  if (event.state !== 'active') return null;
  return {
    provider,
    kind: 'calendar_event',
    containerId: calendar.externalId,
    containerName: calendar.title,
    externalId: event.externalId,
    title: event.title,
    status: 'active',
    startsAt: event.start.kind === 'instant' ? event.start.value : null,
    endsAt: event.end.kind === 'instant' ? event.end.value : null,
    startsOn: event.start.kind === 'date' ? event.start.value : null,
    endsOn: event.end.kind === 'date' ? event.end.value : null,
    allDay: event.isAllDay,
    dueOn: null,
    completedAt: null,
    sourceUpdatedAt: event.updatedAt,
    sourceUrl: null,
    sourceTimeZone: null,
  };
}

function taskRecord(
  provider: Provider,
  containerId: string,
  containerName: string,
  task: ImportedTask,
): ImportedRecord | null {
  if (task.isDeleted) return null;
  return {
    provider,
    kind: 'task',
    containerId,
    containerName,
    externalId: task.externalId,
    title: task.title,
    status: task.sourceState,
    startsAt: null,
    endsAt: null,
    startsOn: null,
    endsOn: null,
    allDay: false,
    dueOn: task.dueDate,
    completedAt: task.completedAt,
    sourceUpdatedAt: task.updatedAt,
    sourceVersion: task.version,
    completionWritable: provider === 'google' && task.completionWritable !== false,
    notes: task.notes,
    parentId: task.parentId,
    position: task.position,
    sourceUrl: task.sourceUrl,
    sourceTimeZone: null,
  };
}

function windowFor(config: RuntimeConfig): { timeMin: string; timeMax: string } {
  const now = config.now().getTime();
  return {
    timeMin: new Date(now - config.syncWindowPastDays * 86_400_000).toISOString(),
    timeMax: new Date(now + config.syncWindowFutureDays * 86_400_000).toISOString(),
  };
}

type ScopedSyncResult = {
  recordCount: number;
  failures: ProviderReadFailure[];
};

export async function syncGoogle(
  store: Store,
  config: RuntimeConfig,
  accessToken: string,
  accountId: string,
  connectionGeneration: string,
  withTaskScope: <T>(accountId: string, listId: string, work: () => Promise<T>) => Promise<T>,
): Promise<ScopedSyncResult> {
  const range = windowFor(config);
  const failures: ProviderReadFailure[] = [];
  let recordCount = 0;

  const assertCurrentConnection = () => {
    const current = store.getConnection('google');
    if (current?.accountId !== accountId || current.connectionId !== connectionGeneration) throw new ConnectionChanged();
  };
  const markFailed = (
    resourceKind: 'calendar' | 'task-list',
    containerId: string,
    containerName: string,
    failure: ProviderReadFailure,
  ) => {
    assertCurrentConnection();
    const fetchedAt = config.now().toISOString();
    store.markScopeFailed({
      provider: 'google',
      resourceKind,
      accountId,
      connectionGeneration,
      containerId,
      containerName,
      coverageFrom: resourceKind === 'calendar' ? range.timeMin : null,
      coverageTo: resourceKind === 'calendar' ? range.timeMax : null,
      fetchedAt,
    }, scopeError(failure));
  };
  const markKnownScopesFailed = (
    resourceKind: 'calendar' | 'task-list',
    failure: ProviderReadFailure,
  ) => {
    for (const state of store.listSyncStates()) {
      if (
        state.provider === 'google' && state.resourceKind === resourceKind &&
        state.accountId === accountId && state.connectionGeneration === connectionGeneration
      ) markFailed(resourceKind, state.containerId, state.containerName, failure);
    }
  };

  const calendarResult = await listGoogleCalendars(providerClient(config, accessToken));
  if (calendarResult.status !== 'ok') {
    failures.push(calendarResult);
    markKnownScopesFailed('calendar', calendarResult);
  } else {
    const discovered = new Set(calendarResult.value.records.map(calendar => calendar.externalId));
    for (const calendar of calendarResult.value.records) {
      const events = await listGoogleCalendarEvents(providerClient(config, accessToken), {
        calendarId: calendar.externalId,
        ...range,
      });
      if (events.status !== 'ok') {
        failures.push(events);
        markFailed('calendar', calendar.externalId, calendar.title, events);
        continue;
      }
      const records = events.value.events.flatMap(event => {
        const record = eventRecord('google', calendar, event);
        return record ? [{ ...record, accountId, connectionGeneration, connectionId: accountId }] : [];
      });
      assertCurrentConnection();
      recordCount += store.publishProviderScope({
        provider: 'google',
        resourceKind: 'calendar',
        accountId,
        connectionGeneration,
        containerId: calendar.externalId,
        containerName: calendar.title,
        records,
        coverageFrom: range.timeMin,
        coverageTo: range.timeMax,
        fetchedAt: config.now().toISOString(),
      });
    }
    for (const state of store.listSyncStates()) {
      if (
        state.provider !== 'google' || state.resourceKind !== 'calendar' ||
        state.accountId !== accountId || state.connectionGeneration !== connectionGeneration ||
        discovered.has(state.containerId)
      ) continue;
      assertCurrentConnection();
      store.publishProviderScope({
        provider: 'google', resourceKind: 'calendar', accountId,
        connectionGeneration, containerId: state.containerId, containerName: state.containerName,
        records: [], coverageFrom: range.timeMin, coverageTo: range.timeMax, fetchedAt: config.now().toISOString(),
      });
    }
  }

  const taskListResult = await listGoogleTaskLists(providerClient(config, accessToken));
  if (taskListResult.status !== 'ok') {
    failures.push(taskListResult);
    markKnownScopesFailed('task-list', taskListResult);
  } else {
    const discovered = new Set(taskListResult.value.records.map(list => list.externalId));
    for (const list of taskListResult.value.records) {
      await withTaskScope(accountId, list.externalId, async () => {
        const tasks = await listGoogleTasks(providerClient(config, accessToken), { taskListId: list.externalId });
        if (tasks.status !== 'ok') {
          failures.push(tasks);
          markFailed('task-list', list.externalId, list.title, tasks);
          return;
        }
        const records = tasks.value.records.flatMap(task => {
          const record = taskRecord('google', list.externalId, list.title, task);
          return record ? [{ ...record, accountId, connectionGeneration, connectionId: accountId }] : [];
        });
        assertCurrentConnection();
        recordCount += store.publishProviderScope({
          provider: 'google',
          resourceKind: 'task-list',
          accountId,
          connectionGeneration,
          containerId: list.externalId,
          containerName: list.title,
          records,
          coverageFrom: null,
          coverageTo: null,
          fetchedAt: config.now().toISOString(),
        });
      });
    }
    for (const state of store.listSyncStates()) {
      if (
        state.provider !== 'google' || state.resourceKind !== 'task-list' ||
        state.accountId !== accountId || state.connectionGeneration !== connectionGeneration ||
        discovered.has(state.containerId)
      ) continue;
      await withTaskScope(accountId, state.containerId, async () => {
        assertCurrentConnection();
        store.publishProviderScope({
          provider: 'google', resourceKind: 'task-list', accountId,
          connectionGeneration, containerId: state.containerId, containerName: state.containerName,
          records: [], coverageFrom: null, coverageTo: null, fetchedAt: config.now().toISOString(),
        });
        store.retireProviderScope({
          provider: 'google', resourceKind: 'task-list', accountId,
          connectionGeneration, containerId: state.containerId,
        });
      });
    }
  }

  return { recordCount, failures };
}

export async function syncMicrosoft(config: RuntimeConfig, accessToken: string): Promise<ImportedRecord[]> {
  const calendars = resultRecords(await listMicrosoftCalendars(providerClient(config, accessToken)));
  const taskLists = resultRecords(await listMicrosoftTodoLists(providerClient(config, accessToken)));
  const range = windowFor(config);
  const records: ImportedRecord[] = [];

  for (const calendar of calendars) {
    const events = resultRecords(await listMicrosoftCalendarView(providerClient(config, accessToken), {
      calendarId: calendar.externalId,
      startDateTime: range.timeMin,
      endDateTime: range.timeMax,
    }));
    for (const event of events) {
      const record = eventRecord('microsoft', calendar, event);
      if (record) records.push(record);
    }
  }
  for (const list of taskLists) {
    const tasks = resultRecords(await listMicrosoftTodoTasks(providerClient(config, accessToken), { taskListId: list.externalId }));
    for (const task of tasks) {
      const record = taskRecord('microsoft', list.externalId, list.title, task);
      if (record) records.push(record);
    }
  }
  return records;
}
