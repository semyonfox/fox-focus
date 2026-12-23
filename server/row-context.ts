import type { DatabaseSync } from 'node:sqlite';
import { areaForList, filterCalendarContextByDateRange } from '../src/integration-model.ts';
import { isPrototypeData, type Area, type PrototypeData } from '../src/model.ts';
import type {
  ActionRow,
  BriefingRow,
  ChangeRow,
  DraftRevision,
  InboxItemRow,
  Job,
  JobUpdate,
  SyncStateRow,
  TaskWithPlan,
} from '../src/row-model.ts';
import { prepareArrayCached, rollbackOpenTransaction } from './db-perf.ts';
import { createActionRows } from './row-actions.ts';
import { createInboxRows } from './row-inbox.ts';
import { createJobRows } from './row-jobs.ts';
import { listBriefingsFast, listCalendarContextProviderRowsFast, listSyncStatesFast } from './row-readers.ts';
import { createTaskRows } from './row-tasks.ts';
import { jsonRecord } from './sql-values.ts';

export function createContextRows(db: DatabaseSync) {
  const { listActions } = createActionRows(db);
  const { listDrafts, listInboxItems } = createInboxRows(db);
  const { listJobUpdates, listJobs } = createJobRows(db);
  const { listTaskPlans, listTasks } = createTaskRows(db);

  function listSyncStates(): SyncStateRow[] {
    return listSyncStatesFast(db);
  }

  function listChanges(after: number, limit: number): { changes: ChangeRow[]; cursor: number; resetRequired: boolean } {
    const safeLimit = Math.max(1, Math.min(limit, 500));
    const bounds = db.prepare('SELECT MIN(seq) AS first_seq, MAX(seq) AS last_seq FROM changes').get() as Record<string, unknown>;
    const first = typeof bounds.first_seq === 'number' ? bounds.first_seq : 0;
    const last = typeof bounds.last_seq === 'number' ? bounds.last_seq : 0;
    if (after > 0 && first > 0 && after < first - 1) return { changes: [], cursor: last, resetRequired: true };
    const rows = db.prepare('SELECT * FROM changes WHERE seq>? ORDER BY seq LIMIT ?').all(after, safeLimit) as Record<string, unknown>[];
    const changes = rows.flatMap(row => {
      if (
        typeof row.seq !== 'number' || typeof row.actor !== 'string' || typeof row.mutation_key !== 'string' ||
        typeof row.mutation_hash !== 'string' || typeof row.entity_kind !== 'string' || typeof row.entity_id !== 'string' ||
        typeof row.entity_version !== 'number' || typeof row.operation !== 'string' || typeof row.at !== 'string'
      ) return [];
      const snapshot = row.snapshot_json === null ? null : jsonRecord(row.snapshot_json);
      const details = row.details_json === null ? null : jsonRecord(row.details_json);
      return [{
        seq: row.seq,
        actor: row.actor,
        mutationKey: row.mutation_key,
        mutationHash: row.mutation_hash,
        entityKind: row.entity_kind,
        entityId: row.entity_id,
        entityVersion: row.entity_version,
        operation: row.operation,
        snapshot,
        details,
        at: row.at,
      } as ChangeRow];
    });
    return { changes, cursor: changes.at(-1)?.seq ?? after, resetRequired: false };
  }

  let cachedContextWorkspace: { raw: string; listAreas: PrototypeData['listAreas']; events: PrototypeData['events'] } | null = null;

  function readContext(from: string, to: string, activeAt = new Date().toISOString()): {
    cursor: number;
    tasks: TaskWithPlan[];
    calendar: Array<Record<string, unknown>>;
    inbox: Array<{ item: InboxItemRow; draft: DraftRevision | null }>;
    jobs: Job[];
    jobUpdates: JobUpdate[];
    actions: ActionRow[];
    briefings: BriefingRow[];
    freshness: SyncStateRow[];
  } {
    db.exec('BEGIN');
    try {
      const workspaceRow = prepareArrayCached(db, 'SELECT data FROM workspace WHERE id=1').get();
      const rawWorkspace = typeof workspaceRow?.[0] === 'string' ? workspaceRow[0] : '';
      let workspace: { listAreas: PrototypeData['listAreas']; events: PrototypeData['events'] };
      if (cachedContextWorkspace && cachedContextWorkspace.raw === rawWorkspace) {
        workspace = cachedContextWorkspace;
      } else {
        const workspaceValue: unknown = rawWorkspace ? JSON.parse(rawWorkspace) : null;
        const parsed = isPrototypeData(workspaceValue) ? workspaceValue : { tasks: [], events: [], inboxItems: [], reminders: [], listAreas: {} };
        cachedContextWorkspace = { raw: rawWorkspace, listAreas: parsed.listAreas, events: parsed.events };
        workspace = cachedContextWorkspace;
      }
      const plans = new Map(listTaskPlans().map(plan => [plan.taskId, plan]));
      const actions = listActions(['queued', 'running', 'failed', 'conflict', 'unknown']);
      const actionByTask = new Map<string, ActionRow>();
      for (const action of actions) {
        const taskId = 'taskId' in action.payload && typeof action.payload.taskId === 'string'
          ? action.payload.taskId
          : null;
        if (taskId) actionByTask.set(taskId, action);
      }
      const googleListNames = new Map<string, string>();
      for (const row of prepareArrayCached(
        db,
        "SELECT account_id, container_id, container_name FROM sync_state WHERE provider='google' AND resource_kind='task-list'",
      ).all()) {
        if (typeof row[0] === 'string' && typeof row[1] === 'string' && typeof row[2] === 'string') {
          googleListNames.set(`${row[0]}\0${row[1]}`, row[2]);
        }
      }
      const todoistProjectNames = new Map<string, string>();
      try {
        for (const row of prepareArrayCached(
          db,
          'SELECT DISTINCT account_id, project_id, project_name FROM todoist_tasks',
        ).all()) {
          if (typeof row[0] === 'string' && typeof row[1] === 'string' && typeof row[2] === 'string') {
            todoistProjectNames.set(`${row[0]}\0${row[1]}`, row[2]);
          }
        }
      } catch {}
      const tasks: TaskWithPlan[] = [];
      const areaByList = new Map<string, Area>();
      for (const task of listTasks()) {
        const plan = plans.get(task.id);
        if (!plan) continue;
        const legacyArea = task.binding.kind === 'legacy' && typeof task.binding.source.area === 'string'
          ? task.binding.source.area as Area
          : null;
        const listRef = 'ref' in task.binding ? task.binding.ref
          : task.binding.kind === 'pending' ? task.binding.destination : null;
        let area: Area;
        if (legacyArea) {
          area = legacyArea;
        } else if (listRef) {
          const provider = task.binding.kind === 'todoist' ? 'todoist' : 'google';
          const cacheKey = `${provider}\0${listRef.accountId}\0${listRef.listId}`;
          const cachedArea = areaByList.get(cacheKey);
          if (cachedArea !== undefined) {
            area = cachedArea;
          } else {
            const listName = (provider === 'todoist' ? todoistProjectNames : googleListNames).get(`${listRef.accountId}\0${listRef.listId}`);
            area = areaForList(workspace.listAreas, provider, listRef.listId, listName ?? listRef.listId);
            areaByList.set(cacheKey, area);
          }
        } else {
          area = 'Personal';
        }
        tasks.push({ task, plan, area, pendingAction: actionByTask.get(task.id) ?? null });
      }
      const draftMap = new Map(listDrafts().map(draft => [draft.id, draft]));
      const inbox = listInboxItems().map(item => ({ item, draft: item.currentDraftId ? draftMap.get(item.currentDraftId) ?? null : null }));
      const providerCalendar = listCalendarContextProviderRowsFast(db, from, to);
      const localCalendar = workspace.events.map(event => ({
        title: event.title,
        startsAt: typeof event.startsAt === 'string' ? event.startsAt : null,
        startsOn: typeof event.startsAt === 'string' ? null : event.date ?? null,
        allDay: false,
        source: { kind: 'local', id: event.id, taskId: event.taskId ?? null },
      }));
      const calendar = filterCalendarContextByDateRange([...providerCalendar, ...localCalendar], from, to) as Array<Record<string, unknown>>;
      // the bearer-token context feeds the Hermes bridge, so it only sees Hermes requests
      const jobs = listJobs(false).filter(job => job.assistant === 'hermes');
      const jobIds = new Set(jobs.map(job => job.id));
      const jobUpdates = listJobUpdates().filter(update => jobIds.has(update.jobId));
      const cursorRow = prepareArrayCached(db, 'SELECT COALESCE(MAX(seq), 0) FROM changes').get();
      const cursor = typeof cursorRow?.[0] === 'number' ? cursorRow[0] : 0;
      const activeMs = Date.parse(activeAt);
      const briefings = listBriefingsFast(db, { from, to }).filter(briefing => Date.parse(briefing.expiresAt) > activeMs);
      const freshness = listSyncStates();
      db.exec('COMMIT');
      return { cursor, tasks, calendar, inbox, jobs, jobUpdates, actions, briefings, freshness };
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  return { listSyncStates, listChanges, readContext };
}
