import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { TaskMigrationPreview, TaskPlanRow, TaskRow } from '../src/row-model.ts';
import { prepareArrayCached, prepareCached, rollbackOpenTransaction } from './db-perf.ts';
import { createActionRows } from './row-actions.ts';
import { createBriefingRows } from './row-briefings.ts';
import { createContextRows } from './row-context.ts';
import { createEmailSendRows } from './row-email-sends.ts';
import { createInboxRows } from './row-inbox.ts';
import { createJobRunRows } from './row-job-runs.ts';
import { createJobRows } from './row-jobs.ts';
import { approveTaskMigration } from './row-migration-approval.ts';
import { createMigrationRows } from './row-migrations.ts';
import { actionFromSql } from './row-action-records.ts';
import { planSnapshot, taskRowFromSql, taskSnapshot } from './row-records.ts';
import {
  asTaskCreateAction,
  createTaskBindingRows,
  taskCreateReadback,
  type TaskCreateReadback,
} from './row-task-bindings.ts';
import { createTaskCreateRows } from './row-task-creates.ts';
import { createTaskStatusRows, type TaskStatusRemoteSnapshot } from './row-task-status.ts';
import { createTaskRows } from './row-tasks.ts';
import { insertChange, insertPlan, insertTask } from './row-writes.ts';
import { stringOrNull } from './sql-values.ts';
import type { ImportedRecord, Provider } from './store.ts';

// the rest of the server imports the row store from here, not from the row-* files
export { canonicalHash, canonicalJson, emailSendPayloadHash } from './canonical-json.ts';
export { migrationReminders } from './row-migrations.ts';
export { planSnapshot, taskRowFromSql, taskSnapshot, type JobMessageRow } from './row-records.ts';
export { initializeRowStore, ROW_SCHEMA_VERSION } from './row-setup.ts';
export type { TaskCreateClaim, TaskCreateSettlement } from './row-task-creates.ts';
export type { TaskStatusSettlement } from './row-task-status.ts';
export { insertChange, insertPlan, insertTask } from './row-writes.ts';

function providerTaskId(accountId: string, record: ImportedRecord): string {
  return `task-google-${createHash('sha256').update(`${accountId}\0${record.containerId}\0${record.externalId}`).digest('hex').slice(0, 32)}`;
}

function hasTaskCreateMarker(notes: string | null | undefined, nonce: string): boolean {
  if (typeof notes !== 'string') return false;
  const marker = `Fox-Focus-ID: ${nonce}`;
  return notes.split(/\r\n|\r|\n/).some(line => line === marker);
}

function taskCreateSnapshotFromRecord(record: ImportedRecord, observedAt: string): TaskStatusRemoteSnapshot {
  return {
    title: record.title,
    notes: record.notes ?? null,
    state: record.status === 'completed' ? 'completed' : 'open',
    completedAt: record.completedAt,
    dueOn: record.dueOn,
    parentId: record.parentId ?? null,
    position: record.position ?? null,
    sourceUrl: record.sourceUrl,
    version: record.sourceVersion ?? null,
    updatedAt: record.sourceUpdatedAt ?? observedAt,
    completionWritable: record.completionWritable ?? true,
  };
}

function linkedLegacyTask(
  rows: Record<string, unknown>[],
  accountId: string,
  listId: string,
  externalId: string,
): TaskRow | null {
  for (const row of rows) {
    const task = taskRowFromSql(row);
    if (!task || task.binding.kind !== 'legacy') continue;
    const links = task.binding.source.externalLinks;
    if (!Array.isArray(links)) continue;
    const match = links.some(link => {
      if (typeof link !== 'object' || link === null || Array.isArray(link)) return false;
      const record = link as Record<string, unknown>;
      return record.provider === 'google_tasks' && record.connectionId === accountId &&
        record.containerId === listId && record.externalId === externalId;
    });
    if (match) return task;
  }
  return null;
}

function scopeKey(input: {
  provider: Provider;
  resourceKind: 'task-list' | 'calendar';
  accountId: string;
  containerId: string;
}): string {
  return [input.provider, input.resourceKind, input.accountId, input.containerId].join(':');
}

type ProviderScopePublication = {
  provider: Provider;
  resourceKind: 'task-list' | 'calendar';
  accountId: string;
  connectionGeneration: string;
  containerId: string;
  containerName: string;
  records: ImportedRecord[];
  coverageFrom: string | null;
  coverageTo: string | null;
  fetchedAt: string;
};

// The worker and the list snapshot both settle creates, so they share this verdict.
const TASK_CREATE_SNAPSHOT_EFFECT = {
  approved: 'bind',
  'awaiting-completion': 'wait',
  changed: 'conflict',
  unsafe: 'conflict',
} as const satisfies Record<TaskCreateReadback, 'bind' | 'wait' | 'conflict'>;

export function createRowStore(db: DatabaseSync) {
  const { listTasks, getTask, listTaskPlans, getTaskPlan, listReminders, updateTaskPlan } = createTaskRows(db);
  const { listActions, getAction, insertApprovedAction } = createActionRows(db);
  const {
    listInboxItems,
    getInboxItem,
    wakeDueInboxItems,
    listDrafts,
    getDraft,
    updateInboxDecision,
    appendCaptureInbox,
    upsertHermesInbox,
    appendOwnerDraft,
    addLegacyProposal,
  } = createInboxRows(db);
  const { listBriefings, upsertBriefing } = createBriefingRows(db);
  const { listSyncStates, listChanges, readContext } = createContextRows(db);
  const {
    queueEmailSendAction,
    recoverExpiredEmailSendActions,
    claimEmailSendAction,
    settleEmailSendAction,
  } = createEmailSendRows(db);
  const {
    migrationActions,
    listTaskMigrationRuns,
    migratedHermesTaskIds,
    isHermesTaskCoveredByMigration,
  } = createMigrationRows(db);
  const {
    listJobs,
    getJob,
    listJobUpdates,
    createJob,
    listJobMessages,
    answerJob,
    sendBackJob,
    settleJob,
    snoozeJob,
  } = createJobRows(db);
  const {
    claimJob,
    postJobResult,
    claimNextAgentJob,
    appendAgentMessage,
    finishAgentRun,
    listAgentUsageSince,
  } = createJobRunRows(db);
  const { transitionTaskCreateAction, bindCreatedTask } = createTaskBindingRows(db);
  const { queueTaskCreateAction, claimNextTaskCreateAction, settleTaskCreateAction } = createTaskCreateRows(db);
  const { queueTaskStatusAction, claimNextTaskStatusAction, settleTaskStatusAction } = createTaskStatusRows(db);

  function retireProviderAccount(provider: Provider, accountId: string, now: string): void {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (provider === 'google') {
        const taskRows = db.prepare(`SELECT * FROM tasks
          WHERE binding_kind='google' AND account_id=? AND unavailable_at IS NULL`).all(accountId) as Record<string, unknown>[];
        for (const row of taskRows) {
          const task = taskRowFromSql(row);
          if (!task) continue;
          const version = task.version + 1;
          db.prepare('UPDATE tasks SET version=?, unavailable_at=?, updated_at=? WHERE id=? AND version=?')
            .run(version, now, now, task.id, task.version);
          const next = getTask(task.id);
          if (!next) throw new Error('Retired task disappeared');
          insertChange(db, {
            actor: 'provider', mutationKey: `provider:${accountId}:${task.id}:account-retired:${version}`,
            entityKind: 'task', entityId: task.id, entityVersion: version, operation: 'transition',
            snapshot: taskSnapshot(next), details: { unavailable: true, accountReauthorized: true }, at: now,
          });
        }
      }

      const calendarRows = db.prepare(`SELECT container_id, external_id FROM provider_records
        WHERE provider=? AND account_id=? AND kind='calendar_event' AND deleted_at IS NULL`)
        .all(provider, accountId) as Record<string, unknown>[];
      for (const row of calendarRows) {
        if (typeof row.container_id !== 'string' || typeof row.external_id !== 'string') continue;
        const entityId = `${provider}:${accountId}:${row.container_id}:${row.external_id}`;
        const versionRow = db.prepare(`SELECT COALESCE(MAX(entity_version), 0) AS version FROM changes
          WHERE entity_kind='calendar' AND entity_id=?`).get(entityId) as Record<string, unknown>;
        const version = (typeof versionRow.version === 'number' ? versionRow.version : 0) + 1;
        insertChange(db, {
          actor: 'provider', mutationKey: `provider-calendar:${entityId}:${version}`,
          entityKind: 'calendar', entityId, entityVersion: version, operation: 'remove', snapshot: null,
          details: { accountReauthorized: true }, at: now,
        });
      }
      db.prepare('DELETE FROM provider_records WHERE provider=? AND account_id=?').run(provider, accountId);
      db.prepare('DELETE FROM sync_state WHERE provider=? AND account_id=?').run(provider, accountId);
      db.exec('COMMIT');
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  function markScopeFailed(input: Omit<ProviderScopePublication, 'records'>, error: string): void {
    const key = scopeKey(input);
    db.prepare(`INSERT INTO sync_state (
      scope_key, provider, resource_kind, account_id, container_id, container_name, connection_generation,
      state, successful_fetch_at, coverage_from, coverage_to, error, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'failed', NULL, ?, ?, ?, ?)
    ON CONFLICT(scope_key) DO UPDATE SET
      container_name=excluded.container_name, connection_generation=excluded.connection_generation,
      state='failed', coverage_from=excluded.coverage_from, coverage_to=excluded.coverage_to,
      error=excluded.error, updated_at=excluded.updated_at`).run(
      key, input.provider, input.resourceKind, input.accountId, input.containerId, input.containerName,
      input.connectionGeneration, input.coverageFrom, input.coverageTo, error, input.fetchedAt,
    );
  }

  function publishProviderScope(input: ProviderScopePublication): number {
    const marker = randomUUID();
    const providerKind = input.resourceKind === 'task-list' ? 'task' : 'calendar_event';
    db.exec('BEGIN IMMEDIATE');
    try {
      const withheldCreateExternalIds = new Set<string>();
      const upsertProvider = prepareCached(db, `INSERT INTO provider_records (
        provider, account_id, connection_id, kind, container_id, container_name, external_id, title, status,
        starts_at, ends_at, starts_on, ends_on, all_day, due_on, completed_at, source_updated_at, source_version,
        completion_writable, source_url, source_time_zone, imported_at, sync_marker, deleted_at,
        notes, parent_id, position
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
      ON CONFLICT(provider, kind, account_id, container_id, external_id) DO UPDATE SET
        connection_id=excluded.connection_id, container_name=excluded.container_name, title=excluded.title,
        status=excluded.status, starts_at=excluded.starts_at, ends_at=excluded.ends_at,
        starts_on=excluded.starts_on, ends_on=excluded.ends_on, all_day=excluded.all_day,
        due_on=excluded.due_on, completed_at=excluded.completed_at, source_updated_at=excluded.source_updated_at,
        source_version=excluded.source_version, completion_writable=excluded.completion_writable,
        source_url=excluded.source_url, source_time_zone=excluded.source_time_zone, imported_at=excluded.imported_at,
        sync_marker=excluded.sync_marker, deleted_at=NULL, notes=excluded.notes, parent_id=excluded.parent_id,
        position=excluded.position`);

      if (input.provider === 'google' && input.resourceKind === 'task-list') {
        const pendingRows = prepareCached(db, `SELECT actions.* FROM actions
          JOIN tasks ON tasks.id=actions.task_id AND tasks.binding_kind='pending'
          WHERE actions.kind IN ('task-create', 'task-migration') AND actions.state IN ('running', 'unknown')
            AND tasks.account_id=? AND tasks.list_id=?`).all(input.accountId, input.containerId) as Record<string, unknown>[];
        for (const row of pendingRows) {
          const parsed = actionFromSql(row);
          const action = asTaskCreateAction(parsed);
          if (!action) continue;
          const matches = input.records.filter(record => record.provider === 'google' && record.kind === 'task' &&
            record.containerId === input.containerId &&
            hasTaskCreateMarker(record.notes, action.payload.nonce));
          if (matches.length > 1) {
            transitionTaskCreateAction(action, 'conflict', input.fetchedAt, {
              candidates: matches.map(record => ({
                externalId: record.externalId,
                title: record.title,
                state: record.status === 'completed' ? 'completed' : 'open',
                dueDate: record.dueOn,
                updatedAt: record.sourceUpdatedAt,
                version: record.sourceVersion ?? null,
              })),
              verifiedAt: input.fetchedAt,
              via: 'snapshot',
            }, 'More than one Google task has the create nonce. Review the candidates.', null, 'provider');
            continue;
          }
          const match = matches[0];
          if (!match) continue;
          const current = taskCreateSnapshotFromRecord(match, input.fetchedAt);
          const readback = taskCreateReadback(action, current);
          const effect = TASK_CREATE_SNAPSHOT_EFFECT[readback];
          switch (effect) {
            case 'wait':
              // The approved completion is still open. Leave the action for the worker and do not adopt a second row.
              withheldCreateExternalIds.add(match.externalId);
              break;
            case 'conflict':
              bindCreatedTask(
                action,
                match.externalId,
                current,
                input.fetchedAt,
                'snapshot',
                readback === 'unsafe'
                  ? 'The nonce-matched Google task cannot be safely updated. Review it.'
                  : 'The nonce-matched Google task changed before creation was confirmed. Review it.',
              );
              break;
            case 'bind':
              bindCreatedTask(action, match.externalId, current, input.fetchedAt, 'snapshot', null);
              break;
            default: {
              const unreachable: never = effect;
              throw new Error(`Unhandled snapshot readback effect ${String(unreachable)}`);
            }
          }
        }
      }
      const existingGoogleTasks = new Map<string, TaskRow>();
      let legacyTaskRows: Record<string, unknown>[] | null = null;
      if (input.provider === 'google' && input.resourceKind === 'task-list') {
        const existingGoogleRaw = prepareArrayCached(
          db,
          `SELECT id, version, account_id, list_id, external_id, title, notes, status, completed_at, do_on,
            parent_id, position, source_url, etag, observed_at, completion_writable, unavailable_at,
            intent_version, origin_inbox_id, created_at, updated_at
            FROM tasks WHERE binding_kind='google' AND account_id=? AND list_id=?`,
        ).all(input.accountId, input.containerId);
        for (let i = 0; i < existingGoogleRaw.length; i += 1) {
          const r = existingGoogleRaw[i]!;
          if (typeof r[0] !== 'string' || typeof r[1] !== 'number' || typeof r[2] !== 'string' ||
            typeof r[3] !== 'string' || typeof r[4] !== 'string' || typeof r[17] !== 'number' ||
            typeof r[19] !== 'string' || typeof r[20] !== 'string') continue;
          const observed = typeof r[5] === 'string' && (r[7] === 'open' || r[7] === 'completed') && typeof r[14] === 'string'
            ? {
                title: r[5],
                notes: stringOrNull(r[6]),
                status: r[7] === 'open' ? 'open' as const : 'completed' as const,
                completedAt: stringOrNull(r[8]),
                doOn: stringOrNull(r[9]),
                parentId: stringOrNull(r[10]),
                position: stringOrNull(r[11]),
                sourceUrl: stringOrNull(r[12]),
                etag: stringOrNull(r[13]),
                observedAt: r[14],
                completionWritable: r[15] === 1,
              }
            : null;
          existingGoogleTasks.set(r[4], {
            id: r[0],
            version: r[1],
            binding: { kind: 'google', ref: { accountId: r[2], listId: r[3], externalId: r[4] } },
            observed,
            unavailableAt: stringOrNull(r[16]),
            intentVersion: r[17],
            originInboxId: stringOrNull(r[18]),
            createdAt: r[19],
            updatedAt: r[20],
          });
        }
      }
      const existingProviders = new Map<string, unknown[]>();
      for (const row of prepareArrayCached(
        db,
        `SELECT external_id, connection_id, container_name, title, status, starts_at, ends_at, starts_on, ends_on,
          all_day, due_on, completed_at, source_updated_at, source_version, completion_writable, source_url,
          source_time_zone, deleted_at, notes, parent_id, position
          FROM provider_records WHERE provider=? AND kind=? AND account_id=? AND container_id=?`,
      ).all(input.provider, providerKind, input.accountId, input.containerId)) {
        if (typeof row[0] === 'string') existingProviders.set(row[0], row);
      }
      const latestCalendarVersionStmt = prepareArrayCached(
        db,
        "SELECT entity_version FROM changes WHERE entity_kind='calendar' AND entity_id=? ORDER BY seq DESC LIMIT 1",
      );
      const updateGoogleTaskStmt = prepareCached(
        db,
        `UPDATE tasks SET version=?, title=?, notes=?, status=?, completed_at=?, do_on=?, parent_id=?,
          position=?, source_url=?, etag=?, observed_at=?, completion_writable=?, unavailable_at=NULL, updated_at=? WHERE id=?`,
      );
      const seenExternalIds = new Set<string>();
      for (const record of input.records) {
        const isScopeRecord = record.provider === input.provider && record.kind === providerKind && record.containerId === input.containerId;
        if (isScopeRecord) seenExternalIds.add(record.externalId);
        const prev = isScopeRecord ? existingProviders.get(record.externalId) : undefined;
        const allDayInt = record.allDay ? 1 : 0;
        const writableInt = record.completionWritable ? 1 : 0;
        const srcVersion = record.sourceVersion ?? null;
        const notesVal = record.notes ?? null;
        const parentVal = record.parentId ?? null;
        const posVal = record.position ?? null;
        const unchangedProvider = prev !== undefined &&
          prev[17] === null &&
          prev[1] === input.connectionGeneration &&
          prev[2] === record.containerName &&
          prev[3] === record.title &&
          prev[4] === record.status &&
          prev[5] === record.startsAt &&
          prev[6] === record.endsAt &&
          prev[7] === record.startsOn &&
          prev[8] === record.endsOn &&
          prev[9] === allDayInt &&
          prev[10] === record.dueOn &&
          prev[11] === record.completedAt &&
          prev[12] === record.sourceUpdatedAt &&
          prev[13] === srcVersion &&
          prev[14] === writableInt &&
          prev[15] === record.sourceUrl &&
          prev[16] === record.sourceTimeZone &&
          prev[18] === notesVal &&
          prev[19] === parentVal &&
          prev[20] === posVal;
        if (!unchangedProvider) {
          upsertProvider.run(
            record.provider, input.accountId, input.connectionGeneration, record.kind, record.containerId, record.containerName,
            record.externalId, record.title, record.status, record.startsAt, record.endsAt, record.startsOn,
            record.endsOn, allDayInt, record.dueOn, record.completedAt, record.sourceUpdatedAt,
            srcVersion, writableInt, record.sourceUrl,
            record.sourceTimeZone, input.fetchedAt, marker, notesVal, parentVal, posVal,
          );
        }
        if (record.kind === 'calendar_event') {
          const calendarChanged = !prev ||
            prev[3] !== record.title ||
            stringOrNull(prev[5]) !== record.startsAt ||
            stringOrNull(prev[6]) !== record.endsAt ||
            stringOrNull(prev[7]) !== record.startsOn ||
            stringOrNull(prev[8]) !== record.endsOn ||
            (prev[9] === 1) !== record.allDay ||
            stringOrNull(prev[12]) !== record.sourceUpdatedAt;
          if (calendarChanged) {
            const snapshot = {
              source: {
                provider: record.provider,
                accountId: input.accountId,
                calendarId: record.containerId,
                externalId: record.externalId,
              },
              title: record.title,
              startsAt: record.startsAt,
              endsAt: record.endsAt,
              startsOn: record.startsOn,
              endsOn: record.endsOn,
              allDay: record.allDay,
              updatedAt: record.sourceUpdatedAt,
            };
            const entityId = `${record.provider}:${input.accountId}:${record.containerId}:${record.externalId}`;
            const versionRow = latestCalendarVersionStmt.get(entityId);
            const version = (typeof versionRow?.[0] === 'number' ? versionRow[0] : 0) + 1;
            insertChange(db, {
              actor: 'provider', mutationKey: `provider-calendar:${entityId}:${version}`, entityKind: 'calendar',
              entityId, entityVersion: version, operation: 'upsert', snapshot,
              details: { scope: scopeKey(input) }, at: input.fetchedAt,
            });
          }
        }
        if (input.provider !== 'google' || record.kind !== 'task') continue;
        if (withheldCreateExternalIds.has(record.externalId)) continue;
        const existing = existingGoogleTasks.get(record.externalId) ?? null;
        const observed: NonNullable<TaskRow['observed']> = {
          title: record.title,
          notes: record.notes ?? null,
          status: record.status === 'completed' ? 'completed' : 'open',
          completedAt: record.completedAt,
          doOn: record.dueOn,
          parentId: record.parentId ?? null,
          position: record.position ?? null,
          sourceUrl: record.sourceUrl,
          etag: record.sourceVersion ?? null,
          observedAt: input.fetchedAt,
          completionWritable: record.completionWritable ?? true,
        };
        if (!existing) {
          legacyTaskRows ??= prepareCached(db, "SELECT * FROM tasks WHERE binding_kind='legacy'").all() as Record<string, unknown>[];
          const legacy = linkedLegacyTask(
            legacyTaskRows,
            input.accountId,
            record.containerId,
            record.externalId,
          );
          if (legacy) {
            const version = legacy.version + 1;
            prepareCached(db, `UPDATE tasks SET version=?, binding_kind='google', account_id=?, list_id=?, external_id=?,
              create_action_id=NULL, legacy_source_json=NULL, title=?, notes=?, status=?, completed_at=?, do_on=?,
              parent_id=?, position=?, source_url=?, etag=?, observed_at=?, completion_writable=?, unavailable_at=NULL,
              updated_at=? WHERE id=?`).run(
              version, input.accountId, record.containerId, record.externalId, observed.title, observed.notes,
              observed.status, observed.completedAt, observed.doOn, observed.parentId, observed.position,
              observed.sourceUrl, observed.etag, observed.observedAt, observed.completionWritable ? 1 : 0,
              input.fetchedAt, legacy.id,
            );
            legacyTaskRows = null;
            const next = getTask(legacy.id);
            if (!next) throw new Error('Bound task disappeared');
            existingGoogleTasks.set(record.externalId, next);
            insertChange(db, {
              actor: 'provider', mutationKey: `provider:${input.accountId}:${record.containerId}:${record.externalId}:bind:${version}`,
              entityKind: 'task', entityId: legacy.id, entityVersion: version, operation: 'transition',
              snapshot: taskSnapshot(next), details: { binding: 'existing-google', scope: scopeKey(input) }, at: input.fetchedAt,
            });
            continue;
          }
        }
        if (existing) {
          const prev = existing.observed;
          const unchanged = existing.unavailableAt === null && prev !== null &&
            prev.title === observed.title && prev.notes === observed.notes && prev.status === observed.status &&
            prev.completedAt === observed.completedAt && prev.doOn === observed.doOn &&
            prev.parentId === observed.parentId && prev.position === observed.position &&
            prev.sourceUrl === observed.sourceUrl && prev.etag === observed.etag &&
            prev.completionWritable === observed.completionWritable;
          if (unchanged) continue;
          const version = existing.version + 1;
          updateGoogleTaskStmt.run(
            version, observed.title, observed.notes, observed.status, observed.completedAt, observed.doOn,
            observed.parentId, observed.position, observed.sourceUrl, observed.etag, observed.observedAt,
            observed.completionWritable ? 1 : 0, input.fetchedAt, existing.id,
          );
          const next: TaskRow = { ...existing, version, observed, unavailableAt: null, updatedAt: input.fetchedAt };
          existingGoogleTasks.set(record.externalId, next);
          insertChange(db, {
            actor: 'provider', mutationKey: `provider:${input.accountId}:${record.containerId}:${record.externalId}:${version}`,
            entityKind: 'task', entityId: existing.id, entityVersion: version, operation: 'upsert',
            snapshot: taskSnapshot(next), details: { scope: scopeKey(input) }, at: input.fetchedAt,
          });
        } else {
          const task: TaskRow = {
            id: providerTaskId(input.accountId, record),
            version: 1,
            binding: { kind: 'google', ref: { accountId: input.accountId, listId: record.containerId, externalId: record.externalId } },
            observed,
            unavailableAt: null,
            intentVersion: 0,
            originInboxId: null,
            createdAt: record.sourceUpdatedAt ?? input.fetchedAt,
            updatedAt: input.fetchedAt,
          };
          insertTask(db, task);
          const plan: TaskPlanRow = {
            taskId: task.id, version: 1, priority: 'medium', waiting: false, deadlineOn: null,
            plannedOn: null, plannedAt: null, estimateMinutes: null,
            createdAt: task.createdAt, updatedAt: input.fetchedAt,
          };
          insertPlan(db, plan);
          insertChange(db, {
            actor: 'provider', mutationKey: `provider:${input.accountId}:${record.containerId}:${record.externalId}:1`,
            entityKind: 'task', entityId: task.id, entityVersion: 1, operation: 'upsert',
            snapshot: taskSnapshot(task), details: { scope: scopeKey(input) }, at: input.fetchedAt,
          });
          insertChange(db, {
            actor: 'provider', mutationKey: `provider:${input.accountId}:${record.containerId}:${record.externalId}:plan:1`,
            entityKind: 'task-plan', entityId: task.id, entityVersion: 1, operation: 'upsert',
            snapshot: planSnapshot(plan), details: { default: true }, at: input.fetchedAt,
          });
        }
      }

      const absentIds: string[] = [];
      for (const existingExternalId of existingProviders.keys()) {
        if (!seenExternalIds.has(existingExternalId)) absentIds.push(existingExternalId);
      }
      if (absentIds.length > 0) {
        const deleteProviderStmt = prepareCached(
          db,
          'DELETE FROM provider_records WHERE provider=? AND kind=? AND account_id=? AND container_id=? AND external_id=?',
        );
        for (const absentId of absentIds) {
          deleteProviderStmt.run(input.provider, providerKind, input.accountId, input.containerId, absentId);
        }
      }
      if (input.resourceKind === 'calendar') {
        for (const absentId of absentIds) {
          const entityId = `${input.provider}:${input.accountId}:${input.containerId}:${absentId}`;
          const versionRow = latestCalendarVersionStmt.get(entityId);
          const version = (typeof versionRow?.[0] === 'number' ? versionRow[0] : 0) + 1;
          insertChange(db, {
            actor: 'provider', mutationKey: `provider-calendar:${entityId}:${version}`, entityKind: 'calendar',
            entityId, entityVersion: version, operation: 'remove', snapshot: null,
            details: { scope: scopeKey(input), absentAfterCompleteSnapshot: true }, at: input.fetchedAt,
          });
        }
      }
      if (input.provider === 'google' && input.resourceKind === 'task-list') {
        const updateUnavailableStmt = prepareCached(db, 'UPDATE tasks SET version=?, unavailable_at=?, updated_at=? WHERE id=?');
        for (const absentId of absentIds) {
          const task = existingGoogleTasks.get(absentId) ?? null;
          if (!task || task.unavailableAt !== null) continue;
          const version = task.version + 1;
          updateUnavailableStmt.run(version, input.fetchedAt, input.fetchedAt, task.id);
          const next: TaskRow = { ...task, version, unavailableAt: input.fetchedAt, updatedAt: input.fetchedAt };
          insertChange(db, {
            actor: 'provider', mutationKey: `provider:${input.accountId}:${input.containerId}:${task.id}:unavailable:${version}`,
            entityKind: 'task', entityId: task.id, entityVersion: version, operation: 'transition',
            snapshot: taskSnapshot(next), details: { unavailable: true, scope: scopeKey(input) }, at: input.fetchedAt,
          });
        }
      }
      const key = scopeKey(input);
      prepareCached(db, `INSERT INTO sync_state (
        scope_key, provider, resource_kind, account_id, container_id, container_name, connection_generation,
        state, successful_fetch_at, coverage_from, coverage_to, error, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'fresh', ?, ?, ?, NULL, ?)
      ON CONFLICT(scope_key) DO UPDATE SET
        container_name=excluded.container_name, connection_generation=excluded.connection_generation,
        state='fresh', successful_fetch_at=excluded.successful_fetch_at, coverage_from=excluded.coverage_from,
        coverage_to=excluded.coverage_to, error=NULL, updated_at=excluded.updated_at`).run(
        key, input.provider, input.resourceKind, input.accountId, input.containerId, input.containerName,
        input.connectionGeneration, input.fetchedAt, input.coverageFrom, input.coverageTo, input.fetchedAt,
      );
      db.exec('COMMIT');
      return input.records.length;
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  return {
    listTasks,
    getTask,
    listTaskPlans,
    getTaskPlan,
    listInboxItems,
    getInboxItem,
    wakeDueInboxItems,
    listDrafts,
    getDraft,
    listActions,
    getAction,
    listJobs,
    getJob,
    listJobUpdates,
    listReminders,
    listBriefings,
    upsertBriefing,
    listSyncStates,
    updateTaskPlan,
    updateInboxDecision,
    appendCaptureInbox,
    upsertHermesInbox,
    appendOwnerDraft,
    addLegacyProposal,
    retireProviderAccount,
    markScopeFailed,
    publishProviderScope,
    listChanges,
    readContext,
    insertApprovedAction,
    queueEmailSendAction,
    claimEmailSendAction,
    settleEmailSendAction,
    recoverExpiredEmailSendActions,
    migrationActions,
    listTaskMigrationRuns,
    migratedHermesTaskIds,
    isHermesTaskCoveredByMigration,
    approveTaskMigration: (preview: TaskMigrationPreview, idempotencyKey: string, now: string) =>
      approveTaskMigration(db, preview, idempotencyKey, now),
    queueTaskCreateAction,
    createJob,
    claimJob,
    postJobResult,
    answerJob,
    sendBackJob,
    settleJob,
    snoozeJob,
    listJobMessages,
    claimNextAgentJob,
    appendAgentMessage,
    finishAgentRun,
    listAgentUsageSince,
    queueTaskStatusAction,
    claimNextTaskCreateAction,
    settleTaskCreateAction,
    claimNextTaskStatusAction,
    settleTaskStatusAction,
    insertChange: (input: Parameters<typeof insertChange>[1]) => insertChange(db, input),
  };
}

export type RowStore = ReturnType<typeof createRowStore>;
