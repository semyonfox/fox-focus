import { DatabaseSync } from 'node:sqlite';
import { createInitialData, isInboxItem, isPrototypeData, type InboxItem, type PrototypeData } from '../src/model.ts';
import { createAgentQuestionStore } from './agent-questions.ts';
import { apiStores } from './connections.ts';
import {
  dbVersionStamp,
  ensurePerformanceIndexes,
  installTableVersionTracker,
  listApprovedAdoptionMap,
  prepareArrayCached,
  readTableVersions,
} from './db-perf.ts';
import { createRowStore } from './row-store.ts';
import { createHermesRows } from './store-hermes.ts';
import { createProviderRows } from './store-providers.ts';
import { createPushRows } from './store-push.ts';
import type { Snapshot } from './store-records.ts';
import { initializeStore } from './store-schema.ts';
import { createTaskActionRows } from './store-task-actions.ts';
import { createTaskAdoptionRows } from './store-task-adoptions.ts';

// the rest of the server imports the store from here, not from the store-* files
export { TASK_ACTION_LEASE_MS } from './store-records.ts';
export type {
  ConnectionSummary,
  ImportedRecord,
  Provider,
  Snapshot,
  StoredConnection,
  StoredRecord,
  SyncSummary,
  TaskActionRequest,
  TaskActionState,
  TaskAdoptionRequest,
  TaskAdoptionSource,
} from './store-records.ts';

export function openReadonlyDatabase(path: string): DatabaseSync {
  return new DatabaseSync(path, { readOnly: true });
}

export function openDatabase(path: string): DatabaseSync {
  return new DatabaseSync(path);
}

export function openStore(path: string, initialData: PrototypeData = createInitialData()) {
  const db = new DatabaseSync(path);
  initializeStore(db, initialData);
  const rows = createRowStore(db);

  let validatedRevision = -1;
  let validatedData = '';
  function read(): Snapshot {
    const row = prepareArrayCached(db, 'SELECT revision, data FROM workspace WHERE id=1').get() as unknown[] | undefined;
    if (!row || typeof row[1] !== 'string' || typeof row[0] !== 'number') throw new Error('Invalid workspace row');
    const data: unknown = JSON.parse(row[1]);
    if (row[0] !== validatedRevision || row[1] !== validatedData) {
      if (!isPrototypeData(data)) throw new Error('Invalid stored workspace');
      validatedRevision = row[0];
      validatedData = row[1];
    }
    return { revision: row[0], data: data as PrototypeData };
  }

  function save(revision: number, data: PrototypeData): Snapshot | null {
    const result = db.prepare('UPDATE workspace SET revision=revision+1, data=?, updated_at=? WHERE id=1 AND revision=?')
      .run(JSON.stringify(data), new Date().toISOString(), revision);
    return result.changes === 1 ? read() : null;
  }

  // background Inbox writes keep the revision, because only an owner edit should make an open tab stale
  function saveInboxItems(inboxItems: InboxItem[]): Snapshot {
    const { data } = read();
    db.prepare('UPDATE workspace SET data=?, updated_at=? WHERE id=1')
      .run(JSON.stringify({ ...data, inboxItems }), new Date().toISOString());
    return read();
  }

  function addAgentProposal(idempotencyKey: string, requestHash: string, item: InboxItem, now: string): { created: boolean; conflict: boolean; snapshot: Snapshot; inboxItemId: string } {
    if (!isInboxItem(item)) throw new Error('Invalid agent proposal');
    const result = rows.addLegacyProposal(idempotencyKey, requestHash, {
      id: item.id,
      version: 1,
      source: { kind: 'hermes', reference: `proposal:${idempotencyKey}` },
      title: item.title,
      summary: item.summary,
      state: 'open',
      outcome: null,
      taskId: null,
      currentDraftId: null,
      likelyNoise: false,
      snoozedUntil: null,
      createdAt: now,
      updatedAt: now,
    }, now);
    if (result.created && !result.conflict) {
      const snapshot = read();
      saveInboxItems([item, ...snapshot.data.inboxItems.filter(existing => existing.id !== item.id)]);
    }
    return {
      created: result.created,
      conflict: result.conflict,
      snapshot: read(),
      inboxItemId: result.item.id,
    };
  }

  const apis = apiStores(db);
  const questions = createAgentQuestionStore(db);
  ensurePerformanceIndexes(db);
  installTableVersionTracker(db);

  return {
    ...rows,
    ...createProviderRows(db),
    ...createHermesRows(db, rows),
    ...createPushRows(db),
    ...createTaskActionRows(db, read),
    ...createTaskAdoptionRows(db, read),
    dbStamp: () => dbVersionStamp(db),
    tableVersions: () => readTableVersions(db),
    approvedAdoptionMap: () => listApprovedAdoptionMap(db),
    read,
    save,
    saveInboxItems,
    addAgentProposal,
    ...apis,
    questions,
    ping: () => {
      try { return prepareArrayCached(db, 'SELECT 1').get()?.[0] === 1; } catch { return false; }
    },
    close: () => db.close(),
  };
}

export type Store = ReturnType<typeof openStore>;
