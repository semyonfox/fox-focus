import type { HermesFeed, HermesMirrorSnapshot } from '../../src/hermes-model.ts';
import type { PrototypeData, Task } from '../../src/model.ts';
import type { HermesMirrorService } from '../hermes.ts';
import type {
  GoogleTaskDestinationCatalogue,
  IntegrationOverview,
  IntegrationService,
} from '../integrations.ts';

export const NOW = '2026-09-14T10:00:00.000Z';
export const ACCOUNT_ID = 'google-subject-1';
export const GENERATION = 'google-generation-1';
export const LIST_ID = 'university-list';

export function nativeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'native-task-1',
    title: 'Prepare lab notes',
    area: 'University',
    state: 'up-next',
    duration: '30 min',
    due: 'No deadline',
    priority: 'medium',
    completed: false,
    scheduledTime: null,
    origin: 'manual',
    createdAt: '2026-09-10T08:00:00.000Z',
    ...overrides,
  };
}

export function workspace(tasks: Task[]): PrototypeData {
  return {
    tasks,
    events: [],
    inboxItems: [],
    reminders: [],
    listAreas: { [`google:id:${LIST_ID}`]: 'University' },
  };
}

export function catalogue(): GoogleTaskDestinationCatalogue {
  return {
    accountId: ACCOUNT_ID,
    connectionGeneration: GENERATION,
    destinations: [{
      accountId: ACCOUNT_ID,
      listId: LIST_ID,
      name: 'University',
      area: 'University',
      fallback: false,
      fresh: true,
      explicitMapping: true,
    }],
    fallbackListId: null,
  };
}

export function emptyHermesFeed(): HermesFeed {
  return {
    state: 'connected',
    checkedAt: NOW,
    board: {
      slug: 'personal-tasks',
      name: 'Personal tasks',
      total: 0,
      tasks: [],
      sources: [],
    },
  };
}

export function hermesSnapshot(version: number): HermesMirrorSnapshot {
  return {
    state: 'connected',
    checkedAt: NOW,
    complete: true,
    board: {
      slug: 'personal-tasks',
      name: 'Personal tasks',
      total: 1,
      sources: [],
      tasks: [{
        id: 'hermes-linked-task', title: 'Prepare lab notes', status: 'scheduled', priority: 2,
        createdAt: NOW, updatedAt: NOW, version, owner: 'human', source: 'Unsorted',
        parentTitle: null, sourceProvider: null, sourceExternalId: null, sourceDueOn: null,
        sourceStatus: null, sourceContainerId: null, sourceContainerName: null,
        sourceMatchUnique: false,
      }],
    },
  };
}

export function fakeIntegrations(destinationCatalogue: GoogleTaskDestinationCatalogue): IntegrationService {
  const overview: IntegrationOverview = { providers: [], records: [] };
  return {
    overview: () => overview,
    listGoogleTaskDestinations: () => destinationCatalogue,
    startAuthorization: () => null,
    completeAuthorization: async () => ({ outcome: 'failed', notice: 'unused' }),
    sync: async () => ({ outcome: 'failed', notice: 'unused' }),
    syncConnected: async () => undefined,
    updateGoogleTaskCompletion: async () => ({ outcome: 'failed', notice: 'unused', retryable: false }),
    createGoogleTask: async () => ({ outcome: 'failed', notice: 'unused', retryable: false }),
    reconcileGoogleTaskCreate: async () => ({ outcome: 'unknown', notice: 'unused' }),
  };
}

export function fakeHermes(feed: HermesFeed): HermesMirrorService {
  return {
    feed: () => feed,
    poll: async () => feed,
    updateAnnotation: () => null,
    completeTask: async () => { throw new Error('unused'); },
  };
}
