import type { DatabaseSync } from 'node:sqlite';
import { prepareArrayCached, prepareCached } from './db-perf.ts';
import { parseLinearIssue, readLinearSnapshot, type LinearFailure, type LinearIssue, type LinearSnapshot } from './linear.ts';
import { reportFailure } from './sentry.ts';
import type { TodoistProviderStatus, TodoistRecord } from './todoist-sync.ts';

const DEFAULT_TIMEOUT_MS = 30_000;

export type LinearProviderStatus = Omit<TodoistProviderStatus, 'provider' | 'displayName' | 'sync'> & {
  provider: 'linear';
  displayName: 'Linear';
  sync: Omit<TodoistProviderStatus['sync'], 'provider'> & { provider: 'linear' };
};

export type LinearRecord = Omit<TodoistRecord, 'provider' | 'status' | 'dueTime'> & {
  provider: 'linear';
  // started marks an issue in progress, which Today shows even without a due date
  status: 'open' | 'started';
  dueTime: null;
  sourceUrl: string;
};

const notices: Record<LinearFailure, string> = {
  unauthorized: 'Linear rejected the API key. Connect it again.',
  'rate-limited': 'Linear is rate limiting requests. The previous issues were kept.',
  'network-error': 'Linear could not be reached. The previous issues were kept.',
  'remote-error': 'Linear returned an error. The previous issues were kept.',
  'invalid-response': 'Linear returned data Fox Focus could not read. The previous issues were kept.',
};

// the whole snapshot is one row, so a failed read never half-replaces it and issues stay read-only
export function createLinearStore(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS linear_sync (
    id INTEGER PRIMARY KEY CHECK(id=1),
    viewer_id TEXT,
    issues_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(issues_json)),
    first_seen_at TEXT NOT NULL,
    last_success_at TEXT,
    last_error TEXT
  ) STRICT;`);

  function readRow(): Record<string, unknown> | undefined {
    return prepareCached(db, 'SELECT * FROM linear_sync WHERE id=1').get() as Record<string, unknown> | undefined;
  }

  function row(now: string): Record<string, unknown> {
    prepareCached(db, 'INSERT OR IGNORE INTO linear_sync (id, first_seen_at) VALUES (1, ?)').run(now);
    const current = readRow();
    if (!current) throw new Error('Linear sync row disappeared');
    return current;
  }

  function issues(): LinearIssue[] {
    const current = prepareArrayCached(db, 'SELECT issues_json FROM linear_sync WHERE id=1').get() as unknown[] | undefined;
    let parsed: unknown = [];
    try { parsed = JSON.parse(String(current?.[0] ?? '[]')); } catch {}
    if (!Array.isArray(parsed)) return [];
    const out: LinearIssue[] = [];
    for (let i = 0; i < parsed.length; i += 1) {
      const issue = parseLinearIssue(parsed[i]);
      if (issue) out.push(issue);
    }
    return out;
  }

  return {
    status(now: string) {
      const current = readRow();
      const text = (value: unknown) => typeof value === 'string' ? value : null;
      if (!current) return { viewerId: null, firstSeenAt: now, lastSuccessAt: null, lastError: null };
      return {
        viewerId: text(current.viewer_id), firstSeenAt: String(current.first_seen_at),
        lastSuccessAt: text(current.last_success_at), lastError: text(current.last_error),
      };
    },
    publish(snapshot: LinearSnapshot, now: string): number {
      row(now);
      // stored in the shape Linear returns, so reading back goes through the same parser
      const raw = snapshot.issues.map(issue => ({
        id: issue.id, identifier: issue.identifier, title: issue.title, description: issue.description,
        priority: issue.priority, dueDate: issue.dueOn, url: issue.url, updatedAt: issue.updatedAt,
        state: { name: issue.stateName, type: issue.stateType }, team: { id: issue.teamId, name: issue.teamName },
        project: issue.projectId ? { id: issue.projectId, name: issue.projectName } : null,
        cycle: issue.cycleName ? { name: issue.cycleName } : null, labels: { nodes: issue.labels.map(name => ({ name })) },
      }));
      db.prepare('UPDATE linear_sync SET viewer_id=?, issues_json=?, last_success_at=?, last_error=NULL WHERE id=1')
        .run(snapshot.viewerId, JSON.stringify(raw), now);
      return snapshot.issues.length;
    },
    markFailed(error: string, now: string): void {
      row(now);
      db.prepare('UPDATE linear_sync SET last_error=? WHERE id=1').run(error);
    },
    issues,
  };
}

export type LinearStore = ReturnType<typeof createLinearStore>;

const linearPriority = { 0: 1, 1: 4, 2: 3, 3: 2, 4: 1 } as const;

export function createLinearService(store: LinearStore, input: {
  token: () => string | null;
  fetch?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
}) {
  const fetchImpl = input.fetch ?? globalThis.fetch;
  const now = input.now ?? (() => new Date());
  let active: Promise<{ outcome: 'synced'; recordCount: number } | { outcome: 'failed'; notice: string }> | null = null;

  async function syncNow() {
    const token = input.token();
    if (!token) return { outcome: 'failed' as const, notice: 'Linear is not connected.' };
    let result: Awaited<ReturnType<typeof readLinearSnapshot>>;
    try {
      result = await readLinearSnapshot({ token, fetch: fetchImpl, signal: AbortSignal.timeout(input.timeoutMs ?? DEFAULT_TIMEOUT_MS) });
    } catch (error) {
      reportFailure('Linear sync failed', error);
      result = { ok: false, failure: 'network-error' };
    }
    if (!result.ok) {
      const notice = notices[result.failure];
      store.markFailed(notice, now().toISOString());
      return { outcome: 'failed' as const, notice };
    }
    return { outcome: 'synced' as const, recordCount: store.publish(result.value, now().toISOString()) };
  }

  function sync() {
    active ??= syncNow().finally(() => { active = null; });
    return active;
  }

  function mapRecords(viewerId: string, list: readonly LinearIssue[]): LinearRecord[] {
    return list.map((issue, index) => ({
      // ids only need to be unique within one overview response
      id: 1_000_000_000 + index,
      provider: 'linear',
      connectionId: viewerId,
      kind: 'task',
      containerId: issue.projectId ?? issue.teamId,
      containerName: issue.projectName ?? issue.teamName,
      sectionName: issue.stateName,
      externalId: issue.identifier,
      title: `${issue.identifier} ${issue.title}`,
      notes: issue.description,
      status: issue.stateType === 'started' ? 'started' : 'open',
      priority: linearPriority[issue.priority],
      labels: issue.cycleName ? [...issue.labels, issue.cycleName] : issue.labels,
      startsAt: null,
      endsAt: null,
      startsOn: null,
      endsOn: null,
      dueOn: issue.dueOn,
      dueTime: null,
      allDay: false,
      adoptedTaskId: null,
      sourceUrl: issue.url,
    }));
  }

  function buildStatus(current: ReturnType<LinearStore['status']>, taskCount: number): LinearProviderStatus {
    return {
      provider: 'linear',
      displayName: 'Linear',
      configured: true,
      connection: {
        connectionId: current.viewerId ?? 'api-key', state: 'connected', scopes: [], connectedAt: current.firstSeenAt,
        lastSyncedAt: current.lastSuccessAt, lastError: current.lastError,
      },
      sync: {
        provider: 'linear', state: active ? 'syncing' : current.lastError ? 'failed' : 'idle',
        completedAt: current.lastSuccessAt, lastError: current.lastError,
      },
      calendarEventCount: 0,
      taskCount,
    };
  }

  function providerStatus(): LinearProviderStatus {
    return buildStatus(store.status(now().toISOString()), store.issues().length);
  }

  function records(): LinearRecord[] {
    const viewerId = store.status(now().toISOString()).viewerId ?? 'linear';
    return mapRecords(viewerId, store.issues());
  }

  function overviewEntry(): { status: LinearProviderStatus; records: LinearRecord[] } {
    const current = store.status(now().toISOString());
    const list = store.issues();
    return { status: buildStatus(current, list.length), records: mapRecords(current.viewerId ?? 'linear', list) };
  }

  return { sync, providerStatus, records, overviewEntry, isSyncing: () => active !== null, issues: store.issues };
}

export type LinearService = ReturnType<typeof createLinearService>;
