import type { DatabaseSync } from 'node:sqlite';
import { dublinDateTimeToInstant } from '../src/calendar-time.ts';
import {
  isInboxItem,
  isReminder,
  isTask,
  type InboxItem,
  type PrototypeData,
  type Reminder,
  type Task,
} from '../src/model.ts';
import type {
  DraftRevision,
  InboxItemRow,
  InboxOutcome,
  InboxState,
  ReplyEnvelope,
  TaskPlanRow,
  TaskRow,
} from '../src/row-model.ts';
import { canonicalJson } from './canonical-json.ts';
import { rollbackOpenTransaction } from './db-perf.ts';
import { inboxSnapshot, planSnapshot, reminderSnapshot, taskSnapshot } from './row-records.ts';
import { ensureSchema } from './row-schema.ts';
import { insertChange, insertInbox, insertPlan, insertTask } from './row-writes.ts';

export const ROW_SCHEMA_VERSION = 12;

function parseDurationMinutes(value: string): number | null {
  const hours = value.match(/^(\d+(?:\.\d+)?)\s*(?:h|hr|hour)/i);
  if (hours) {
    const minutes = Math.round(Number(hours[1]) * 60);
    return minutes >= 1 && minutes <= 1_440 ? minutes : null;
  }
  const minutes = value.match(/^(\d+)\s*(?:m|min|minute)/i);
  if (minutes) {
    const parsed = Number(minutes[1]);
    return parsed >= 1 && parsed <= 1_440 ? parsed : null;
  }
  return null;
}

function taskPlanFromLegacy(task: Task, now: string): TaskPlanRow {
  const plannedAt = task.scheduledDate && task.scheduledTime
    ? dublinDateTimeToInstant(task.scheduledDate, task.scheduledTime)
    : null;
  const plannedOn = plannedAt === null && task.scheduledDate ? task.scheduledDate : null;
  return {
    taskId: task.id,
    version: 1,
    priority: task.priority,
    waiting: task.state === 'waiting',
    deadlineOn: task.deadlineDate ?? null,
    plannedOn,
    plannedAt,
    estimateMinutes: parseDurationMinutes(task.duration),
    createdAt: task.createdAt ?? now,
    updatedAt: now,
  };
}

function inboxSourceFromLegacy(item: InboxItem): InboxItemRow['source'] {
  return { kind: 'capture', reference: `legacy:${item.id}` };
}

function inboxStateFromLegacy(item: InboxItem): { state: InboxState; outcome: InboxOutcome | null } {
  return item.status === 'handled'
    ? { state: 'resolved', outcome: 'read' }
    : item.status === 'waiting-on-agent'
      ? { state: 'waiting', outcome: null }
      : { state: 'open', outcome: null };
}

function legacyReply(item: InboxItem): ReplyEnvelope {
  return {
    accountId: 'legacy',
    threadId: item.id,
    replyToMessageId: item.id,
    inReplyTo: item.id,
    references: [],
    from: 'legacy',
    to: [],
    cc: [],
    bcc: [],
    subject: item.title,
    bodyText: item.draft ?? '',
  };
}

function legacyTaskRow(task: Task, now: string): TaskRow {
  return {
    id: task.id,
    version: 1,
    binding: { kind: 'legacy', source: JSON.parse(JSON.stringify(task)) as Record<string, unknown> },
    observed: {
      title: task.title,
      notes: null,
      status: task.completed ? 'completed' : 'open',
      completedAt: task.completedAt ?? null,
      doOn: null,
      parentId: null,
      position: null,
      sourceUrl: null,
      etag: null,
      observedAt: task.createdAt ?? now,
      completionWritable: false,
    },
    unavailableAt: null,
    intentVersion: 0,
    originInboxId: null,
    createdAt: task.createdAt ?? now,
    updatedAt: now,
  };
}

export function replyMatchesInboxSource(reply: ReplyEnvelope, source: InboxItemRow['source']): boolean {
  return source.kind === 'email' && reply.accountId === source.accountId &&
    reply.threadId === source.threadId && reply.replyToMessageId === source.messageId;
}

function reminderFireAt(reminder: Reminder, data: PrototypeData): string | null {
  if (reminder.fireAt) return reminder.fireAt;
  if (typeof reminder.snoozedUntil === 'number' && Number.isFinite(reminder.snoozedUntil)) {
    return new Date(reminder.snoozedUntil).toISOString();
  }
  if (reminder.targetType === 'task') {
    const task = data.tasks.find(candidate => candidate.id === reminder.targetId);
    if (task?.scheduledDate && task.scheduledTime) {
      const startsAt = dublinDateTimeToInstant(task.scheduledDate, task.scheduledTime);
      if (startsAt) {
        if (reminder.mode === 'one-hour') return new Date(Date.parse(startsAt) - 3_600_000).toISOString();
        return dublinDateTimeToInstant(task.scheduledDate, '09:00');
      }
    }
  }
  const event = data.events.find(candidate => candidate.id === reminder.targetId);
  if (!event) return null;
  const startsAt = typeof event.startsAt === 'string'
    ? event.startsAt
    : event.date ? dublinDateTimeToInstant(event.date, event.start) : null;
  if (!startsAt) return null;
  if (reminder.mode === 'one-hour') return new Date(Date.parse(startsAt) - 3_600_000).toISOString();
  const day = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Dublin', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(startsAt));
  return dublinDateTimeToInstant(day, '09:00');
}

function migrateWorkspace(db: DatabaseSync, data: PrototypeData, now: string): void {
  for (const legacyItem of data.inboxItems) {
    if (!isInboxItem(legacyItem)) continue;
    const state = inboxStateFromLegacy(legacyItem);
    const hasDraft = legacyItem.draft !== undefined;
    const draftId = hasDraft ? `draft-${legacyItem.id}-1` : null;
    const item: InboxItemRow = {
      id: legacyItem.id,
      version: 1,
      source: inboxSourceFromLegacy(legacyItem),
      title: legacyItem.title,
      summary: legacyItem.summary,
      ...state,
      taskId: null,
      currentDraftId: draftId,
      likelyNoise: false,
      snoozedUntil: null,
      createdAt: now,
      updatedAt: now,
    };
    insertInbox(db, item);
    insertChange(db, {
      actor: 'system', mutationKey: `migration:inbox:${item.id}`, entityKind: 'inbox', entityId: item.id,
      entityVersion: item.version, operation: 'upsert', snapshot: inboxSnapshot(item), details: { source: 'workspace-v7' }, at: now,
    });
    if (draftId) {
      const draft: DraftRevision = { id: draftId, inboxId: item.id, revision: 1, author: 'owner', reply: legacyReply(legacyItem), createdAt: now };
      db.prepare(`INSERT INTO reply_drafts (id, inbox_id, revision, author, reply_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(draft.id, draft.inboxId, draft.revision, draft.author, canonicalJson(draft.reply), draft.createdAt);
      insertChange(db, {
        actor: 'system', mutationKey: `migration:draft:${draft.id}`, entityKind: 'draft', entityId: draft.id,
        entityVersion: draft.revision, operation: 'upsert', snapshot: JSON.parse(JSON.stringify(draft)) as Record<string, unknown>,
        details: { source: 'workspace-v7' }, at: now,
      });
    }
  }

  for (const legacyTask of data.tasks) {
    if (!isTask(legacyTask)) continue;
    const task = legacyTaskRow(legacyTask, now);
    insertTask(db, task);
    const plan = taskPlanFromLegacy(legacyTask, now);
    insertPlan(db, plan);
    insertChange(db, {
      actor: 'system', mutationKey: `migration:task:${task.id}`, entityKind: 'task', entityId: task.id,
      entityVersion: task.version, operation: 'upsert', snapshot: taskSnapshot(task), details: { source: 'workspace-v7' }, at: now,
    });
    insertChange(db, {
      actor: 'system', mutationKey: `migration:task-plan:${task.id}`, entityKind: 'task-plan', entityId: task.id,
      entityVersion: plan.version, operation: 'upsert', snapshot: planSnapshot(plan), details: { source: 'workspace-v7' }, at: now,
    });
    if (task.observed?.status === 'completed') {
      insertChange(db, {
        actor: 'system', mutationKey: `migration:completion:${task.id}`, entityKind: 'task', entityId: task.id,
        entityVersion: task.version, operation: 'transition', snapshot: taskSnapshot(task),
        details: { before: 'open', after: 'completed', completedAt: task.observed.completedAt },
        at: task.observed.completedAt ?? now,
      });
    }
  }

  for (const legacyReminder of data.reminders) {
    if (!isReminder(legacyReminder)) continue;
    const fireAt = reminderFireAt(legacyReminder, data);
    db.prepare(`INSERT INTO reminders (
      id, version, target_kind, target_id, fire_at, state, legacy_json, created_at, updated_at
    ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)`).run(
      legacyReminder.id,
      legacyReminder.targetType === 'task' ? 'task' : 'local-event',
      legacyReminder.targetId,
      fireAt,
      legacyReminder.firedAt ? 'fired' : 'scheduled',
      canonicalJson(legacyReminder),
      now,
      now,
    );
    const migrated = fireAt ? {
      id: legacyReminder.id,
      version: 1,
      target: { kind: legacyReminder.targetType === 'task' ? 'task' as const : 'local-event' as const, id: legacyReminder.targetId },
      fireAt,
      state: legacyReminder.firedAt ? 'fired' as const : 'scheduled' as const,
      createdAt: now,
      updatedAt: now,
    } : null;
    insertChange(db, {
      actor: 'system', mutationKey: `migration:reminder:${legacyReminder.id}`, entityKind: 'reminder', entityId: legacyReminder.id,
      entityVersion: 1, operation: 'upsert',
      snapshot: migrated ? reminderSnapshot(migrated) : { ...legacyReminder, fireAt: null },
      details: { source: 'workspace-v7', deliveryReady: fireAt !== null }, at: now,
    });
  }
}

export function initializeRowStore(
  db: DatabaseSync,
  previousSchemaVersion: number,
  workspace: PrototypeData,
  now = new Date().toISOString(),
): void {
  ensureSchema(db);
  if (previousSchemaVersion >= ROW_SCHEMA_VERSION) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    const count = db.prepare('SELECT COUNT(*) AS total FROM tasks').get() as Record<string, unknown>;
    if (count.total === 0) migrateWorkspace(db, workspace, now);
    db.exec(`PRAGMA user_version=${ROW_SCHEMA_VERSION}; COMMIT;`);
  } catch (error) {
    rollbackOpenTransaction(db, error);
    throw error;
  }
}
