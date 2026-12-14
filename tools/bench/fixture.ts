import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../../server/store.ts';
import type { HermesMirrorSnapshot } from '../../src/hermes-model.ts';
import type { ImportedRecord } from '../../server/store.ts';

export const NOW = '2026-12-11T12:00:00.000Z';

export function seedFixture(dbPath: string) {
  const store = openStore(dbPath);
  const calendarRecords: ImportedRecord[] = [];
  for (let i = 0; i < 400; i += 1) {
    const day = String((i % 28) + 1).padStart(2, '0');
    const month = i < 200 ? '12' : '09';
    const hour = String(8 + (i % 10)).padStart(2, '0');
    calendarRecords.push({
      provider: 'google',
      kind: 'calendar_event',
      containerId: 'primary',
      containerName: 'Primary',
      externalId: `evt-${i}`,
      title: `Meeting ${i} roadmap sync`,
      status: 'confirmed',
      startsAt: `2026-${month}-${day}T${hour}:00:00.000Z`,
      endsAt: `2026-${month}-${day}T${hour}:45:00.000Z`,
      startsOn: null,
      endsOn: null,
      allDay: false,
      dueOn: null,
      completedAt: null,
      sourceUpdatedAt: NOW,
      sourceVersion: `etag-evt-${i}-v1`,
      sourceUrl: `https://calendar.google.com/event?eid=${i}`,
      sourceTimeZone: 'Europe/Dublin',
    });
  }
  store.publishProviderScope({
    provider: 'google',
    resourceKind: 'calendar',
    accountId: 'acct-1',
    containerId: 'primary',
    containerName: 'Primary',
    connectionGeneration: 'gen-1',
    fetchedAt: NOW,
    coverageFrom: '2026-09-01',
    coverageTo: '2027-01-31',
    records: calendarRecords,
  });

  const taskRecords: ImportedRecord[] = [];
  for (let i = 0; i < 600; i += 1) {
    const day = String((i % 28) + 1).padStart(2, '0');
    taskRecords.push({
      provider: 'google',
      kind: 'task',
      containerId: i % 2 === 0 ? 'list-work' : 'list-personal',
      containerName: i % 2 === 0 ? 'Work' : 'Personal',
      externalId: `gtask-${i}`,
      title: `Task ${i} deliver milestone item`,
      notes: `Detailed notes for task ${i} with acceptance criteria and context.`,
      status: i % 4 === 0 ? 'completed' : 'needsAction',
      startsAt: null,
      endsAt: null,
      startsOn: null,
      endsOn: null,
      allDay: false,
      dueOn: `2026-12-${day}`,
      completedAt: i % 4 === 0 ? '2026-12-10T10:00:00.000Z' : null,
      sourceUpdatedAt: NOW,
      sourceVersion: `etag-t-${i}`,
      completionWritable: true,
      parentId: null,
      position: String(i).padStart(6, '0'),
      sourceUrl: null,
      sourceTimeZone: null,
    });
  }
  for (const listId of ['list-work', 'list-personal']) {
    store.publishProviderScope({
      provider: 'google',
      resourceKind: 'task-list',
      accountId: 'acct-1',
      containerId: listId,
      containerName: listId === 'list-work' ? 'Work' : 'Personal',
      connectionGeneration: 'gen-1',
      fetchedAt: NOW,
      coverageFrom: null,
      coverageTo: null,
      records: taskRecords.filter(record => record.containerId === listId),
    });
  }

  for (let i = 0; i < 200; i += 1) {
    const inbox = store.upsertHermesInbox(`proposal-${i}`, `hash-${i}`, {
      expectedVersion: null,
      source: { kind: 'email', accountId: 'acct-1', messageId: `msg-${i}`, threadId: `thr-${i}` },
      title: `Follow up on thread ${i}`,
      summary: `Summary for inbox item ${i} with enough body text to look realistic in JSON.`,
      likelyNoise: i % 5 === 0,
      draft: i % 2 === 0 ? {
        accountId: 'acct-1',
        threadId: `thr-${i}`,
        replyToMessageId: `msg-${i}`,
        inReplyTo: `<msg-${i}@example.com>`,
        references: [`<msg-${i}@example.com>`],
        from: 'owner@example.com',
        to: [`sender-${i}@example.com`],
        cc: [],
        bcc: [],
        subject: `Re: Follow up ${i}`,
        bodyText: `Thanks for sending ${i}. Here is the updated plan for next week.`,
      } : undefined,
    }, NOW);
    const inboxItem = inbox.outcome === 'created' || inbox.outcome === 'updated' || inbox.outcome === 'replayed' ? inbox.item : null;
    if (i < 120 && inboxItem) {
      const created = store.createJob({
        title: `Investigate item ${i}`,
        instruction: `Review details and draft response for ${i}`,
        taskId: null,
        inboxId: inboxItem.id,
        assistant: 'hermes',
      }, NOW);
      const job = 'job' in created ? created.job : null;
      if (job) {
        const claimed = store.claimJob(job.id, NOW, 3_600_000);
        if (claimed.outcome === 'claimed') {
          for (let u = 0; u < 4; u += 1) {
            store.postJobResult(job.id, claimed.claimId, {
              kind: 'progress',
              text: `Step ${u} completed for job ${i}`,
              url: null,
            }, NOW, 3_600_000);
          }
        }
      }
    }
  }

  for (let i = 0; i < 30; i += 1) {
    const day = String((i % 28) + 1).padStart(2, '0');
    store.upsertBriefing(`2026-12-${day}`, {
      expectedVersion: null,
      entries: [
        { kind: 'event', title: `Key milestone ${i}`, summary: 'Important check-in', url: null, startsAt: null },
        { kind: 'news', title: `Update ${i}`, summary: 'Background note', url: null, startsAt: null },
      ],
      expiresAt: '2026-12-31T23:59:59.000Z',
    }, NOW);
  }

  const hermesSnapshot: HermesMirrorSnapshot = {
    state: 'connected',
    checkedAt: NOW,
    complete: true,
    board: {
      slug: 'personal-tasks',
      name: 'Personal Tasks',
      total: 150,
      sources: ['Direct request', 'Email'],
      tasks: Array.from({ length: 150 }, (_, i) => ({
        id: `t_${String(i).padStart(8, '0')}`,
        title: `Hermes board task ${i}`,
        status: i % 5 === 0 ? 'done' : 'todo',
        priority: i % 4,
        createdAt: '2026-12-01T09:00:00.000Z',
        updatedAt: '2026-12-10T09:00:00.000Z',
        version: 1,
        owner: 'human',
        source: i % 2 === 0 ? 'Direct request' : 'Email',
        parentTitle: null,
        sourceProvider: null,
        sourceExternalId: null,
        sourceDueOn: null,
        sourceStatus: null,
        sourceContainerId: null,
        sourceContainerName: null,
        sourceMatchUnique: false,
      })),
    },
  };
  store.replaceHermesTasks(hermesSnapshot);

  const initialWorkspace = store.read();
  store.save(initialWorkspace.revision, {
    ...initialWorkspace.data,
    inboxItems: Array.from({ length: 40 }, (_, i) => ({
      id: `legacy-inbox-${i}`,
      title: `Legacy inbox ${i}`,
      summary: `Legacy summary ${i}`,
      source: 'Hermes',
      actor: 'Hermes',
      status: 'new',
      accent: 'Personal',
    })),
  });
  store.close();

  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec('BEGIN IMMEDIATE');
  const stmt = rawDb.prepare(`INSERT INTO changes (
    actor, mutation_key, mutation_hash, entity_kind, entity_id, entity_version,
    operation, snapshot_json, details_json, at
  ) VALUES ('provider', ?, ?, 'calendar', ?, ?, 'upsert', ?, '{}', ?)`);
  for (let evt = 0; evt < 50; evt += 1) {
    const entityId = `google:acct-1:primary:evt-${evt}`;
    const snap = JSON.stringify({ title: `Meeting ${evt}`, startsAt: NOW });
    for (let v = 2; v <= 301; v += 1) {
      stmt.run(`bench:cal:${evt}:${v}`, `h-${evt}-${v}`, entityId, v, snap, NOW);
    }
  }
  rawDb.exec('COMMIT');
  rawDb.close();

  return { calendarRecords, taskRecords, hermesSnapshot };
}
