import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { isRecord } from '../src/model.ts';
import { canonicalHash } from './row-store.ts';
import { createMcpHandler } from './mcp.ts';
import { readBoards } from './boards.ts';
import { openStore } from './store.ts';
import type { LinearIssue } from './linear.ts';
import type { StoredTodoistTask } from './todoist-store.ts';

const at = '2026-11-04T10:00:00.000Z';

function task(id: string, projectName: string, sectionName: string | null, completedAt: string | null, childOrder: number): StoredTodoistTask {
  return {
    rowId: childOrder, accountId: 'u', id, projectId: projectName, projectName, sectionId: sectionName, sectionName,
    parentId: null, content: id, description: '', priority: 4, labels: ['home'], dueOn: null, dueAt: null, dueTime: null,
    dueString: null, recurring: false, childOrder, addedAt: null, updatedAt: null, completedAt, importedAt: at,
  };
}

test('boards keep first-seen columns and skip completed Todoist tasks in one pass', () => {
  const tasks = [
    task('later-beta', 'Beta', 'Later', null, 1),
    task('now-alpha', 'Alpha', 'Now', null, 2),
    task('done-beta', 'Beta', 'Later', at, 3),
    task('now-beta', 'Beta', 'Now', null, 4),
  ];
  const issue: LinearIssue = {
    id: 'i1', identifier: 'ENG-7', title: 'Fix rent export', description: '', priority: 2, dueOn: null,
    url: 'https://linear.app/acme/issue/ENG-7', updatedAt: at, stateName: 'In Review', stateType: 'started',
    teamId: 't', teamName: 'Engineering', projectId: null, projectName: null, cycleName: null, labels: [],
  };
  const started = performance.now();
  const boards = readBoards({ todoist: { listTasks: () => tasks }, linear: { issues: () => [issue] } });
  const elapsed = performance.now() - started;
  assert.deepEqual(boards.map(board => [board.source, board.name, board.columns.map(column => [column.name, column.cards.map(card => card.id)])]), [
    ['todoist', 'Beta', [['Later', ['later-beta']], ['Now', ['now-beta']]]],
    ['todoist', 'Alpha', [['Now', ['now-alpha']]]],
    ['linear', 'Engineering', [['In Review', ['ENG-7']]]],
  ]);
  assert.ok(elapsed < 50, `small board read took ${elapsed}ms`);

  const many = Array.from({ length: 3_000 }, (_, index) => task(`t-${index}`, 'Personal', index % 2 === 0 ? 'Doing' : 'Later', null, index));
  const bulkStarted = performance.now();
  const bulk = readBoards({ todoist: { listTasks: () => many }, linear: { issues: () => [] } });
  const bulkElapsed = performance.now() - bulkStarted;
  assert.equal(bulk[0]?.columns.reduce((sum, column) => sum + column.cards.length, 0), 3_000);
  assert.ok(bulkElapsed < 250, `3000 cards took ${bulkElapsed}ms`);
});

test('repeated MCP reads reuse context and boards until the database changes', () => {
  const source = readFileSync(new URL('./mcp.ts', import.meta.url), 'utf8');
  assert.equal(/DROP\s+TRIGGER|VACUUM|DELETE\s+FROM|wal_checkpoint|PRAGMA optimize/i.test(source), false);
  const store = openStore(':memory:');
  const counts = { readContext: 0, listJobs: 0, getJob: 0, getDraft: 0, listDrafts: 0, todoist: 0, linear: 0 };
  const wrapped = {
    ...store,
    readContext: (...args: Parameters<typeof store.readContext>) => {
      counts.readContext += 1;
      return store.readContext(...args);
    },
    listJobs: (...args: Parameters<typeof store.listJobs>) => {
      counts.listJobs += 1;
      return store.listJobs(...args);
    },
    getJob: (id: string) => {
      counts.getJob += 1;
      return store.getJob(id);
    },
    getDraft: (id: string) => {
      counts.getDraft += 1;
      return store.getDraft(id);
    },
    listDrafts: (...args: Parameters<typeof store.listDrafts>) => {
      counts.listDrafts += 1;
      return store.listDrafts(...args);
    },
    todoist: { ...store.todoist, listTasks: () => { counts.todoist += 1; return store.todoist.listTasks(); } },
    linear: { ...store.linear, issues: () => { counts.linear += 1; return store.linear.issues(); } },
  };
  const handler = createMcpHandler(wrapped, { now: () => new Date(at), foxAvailable: true, kickFox: () => undefined });
  const call = (name: string, args: Record<string, unknown> = {}) => handler.handle({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
  });
  try {
    store.todoist.publishSnapshot({
      accountId: 'u1', projects: [{ id: 'p1', name: 'Personal', inbox: false }], inboxProjectId: null, sections: [{ id: 's1', projectId: 'p1', name: 'Doing' }],
      tasks: [{ id: 't1', projectId: 'p1', sectionId: 's1', parentId: null, content: 'Pay rent', description: '', priority: 4,
        labels: ['home'], dueOn: '2026-11-04', dueAt: null, dueTime: null, dueString: null, recurring: false, childOrder: 1,
        addedAt: null, updatedAt: null }],
      completed: [],
    }, at);
    call('today');
    call('today');
    call('list_tasks', { filter: 'open' });
    assert.equal(counts.readContext, 1);
    call('list_boards');
    call('search_tasks', { query: 'rent' });
    call('list_boards');
    assert.equal(counts.todoist, 1);
    assert.equal(counts.linear, 1);
    assert.equal(counts.readContext, 1);
    store.todoist.publishSnapshot({
      accountId: 'u1', projects: [{ id: 'p1', name: 'Personal', inbox: false }], inboxProjectId: null, sections: [{ id: 's1', projectId: 'p1', name: 'Doing' }],
      tasks: [
        { id: 't1', projectId: 'p1', sectionId: 's1', parentId: null, content: 'Pay rent', description: '', priority: 4,
          labels: ['home'], dueOn: '2026-11-04', dueAt: null, dueTime: null, dueString: null, recurring: false, childOrder: 1,
          addedAt: null, updatedAt: null },
        { id: 't2', projectId: 'p1', sectionId: 's1', parentId: null, content: 'Buy milk', description: '', priority: 1,
          labels: [], dueOn: null, dueAt: null, dueTime: null, dueString: null, recurring: false, childOrder: 2,
          addedAt: null, updatedAt: null },
      ],
      completed: [],
    }, at);
    const refreshed = call('list_boards');
    assert.equal(counts.todoist, 2);
    const body = refreshed && 'result' in refreshed ? refreshed.result : null;
    const structured = isRecord(body) ? body.structuredContent : null;
    const boards = isRecord(structured) ? structured.boards : null;
    const titles: string[] = [];
    if (Array.isArray(boards)) {
      for (const board of boards) {
        if (!isRecord(board) || !Array.isArray(board.columns)) continue;
        for (const column of board.columns) {
          if (!isRecord(column) || !Array.isArray(column.cards)) continue;
          for (const card of column.cards) {
            if (isRecord(card) && typeof card.title === 'string') titles.push(card.title);
          }
        }
      }
    }
    assert.deepEqual(titles, ['Pay rent', 'Buy milk']);

    counts.listJobs = 0;
    counts.getJob = 0;
    counts.listDrafts = 0;
    const created = store.createJob({ title: 'Hello', instruction: 'Do the thing', taskId: null, inboxId: null }, at);
    assert.equal(created.outcome, 'created');
    if (created.outcome !== 'created') return;
    call('read_thread', { key: `job:${created.job.id}` });
    assert.equal(counts.listJobs, 1);
    assert.equal(counts.getJob, 0);
    assert.equal(counts.listDrafts, 0);

    const email = {
      expectedVersion: null,
      source: { kind: 'email' as const, accountId: 'personal', messageId: 'msg-9', threadId: 'thread-9' },
      title: 'Review the draft', summary: 'A reply is waiting.', likelyNoise: false,
      draft: {
        accountId: 'personal', threadId: 'thread-9', replyToMessageId: 'msg-9', inReplyTo: '<msg-9@example.test>',
        references: [], from: 'owner@example.test', to: ['sender@example.test'], cc: [], bcc: [],
        subject: 'Re: draft', bodyText: 'Looks good.',
      },
    };
    const upsert = store.upsertHermesInbox('email:personal:msg-9', canonicalHash(email), email, at);
    assert.equal(upsert.outcome, 'created');
    if (upsert.outcome !== 'created') return;
    counts.getDraft = 0;
    counts.listDrafts = 0;
    counts.listJobs = 0;
    const read = call('read_thread', { key: `inbox:${upsert.item.id}` });
    const readBody = read && 'result' in read ? read.result : null;
    const readStructured = readBody && typeof readBody === 'object' && 'structuredContent' in readBody ? readBody.structuredContent : null;
    const emailBody = readStructured && typeof readStructured === 'object' && readStructured && 'email' in readStructured ? readStructured.email : null;
    assert.ok(emailBody && typeof emailBody === 'object' && 'draft_reply' in emailBody);
    assert.equal(emailBody.draft_reply, 'Looks good.');
    assert.equal(counts.getDraft, 1);
    assert.equal(counts.listDrafts, 0);
    assert.equal(counts.listJobs, 1);
  } finally { store.close(); }
});
