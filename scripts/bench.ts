import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../server/app.ts';
import { openStore } from '../server/store.ts';
import { parseWorkRows } from '../src/inbox-client.ts';
import { parseTaskRows } from '../src/row-client.ts';
import type { HermesFeed, HermesMirrorSnapshot } from '../src/hermes-model.ts';
import type { ImportedRecord } from '../server/store.ts';

type BenchRow = {
  name: string;
  iterations: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  detail: string;
};

const PASSWORD = 'benchmark-only-password-twenty-four-chars';
const AUTH = `Basic ${Buffer.from(`fox:${PASSWORD}`).toString('base64')}`;
const NOW = '2026-12-11T12:00:00.000Z';

function stats(samples: number[]): { meanMs: number; p50Ms: number; p95Ms: number } {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, value) => acc + value, 0);
  const pick = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0;
  return { meanMs: sum / sorted.length, p50Ms: pick(0.5), p95Ms: pick(0.95) };
}

function measureSync(name: string, warmup: number, iterations: number, fn: () => string | void): BenchRow {
  let detail = '';
  for (let i = 0; i < warmup; i += 1) fn();
  const samples: number[] = [];
  for (let i = 0; i < iterations; i += 1) {
    const start = performance.now();
    const out = fn();
    samples.push(performance.now() - start);
    if (typeof out === 'string') detail = out;
  }
  return { name, iterations, ...stats(samples), detail };
}

async function measureAsync(
  name: string,
  warmup: number,
  iterations: number,
  fn: () => Promise<string | void>,
): Promise<BenchRow> {
  let detail = '';
  for (let i = 0; i < warmup; i += 1) await fn();
  const samples: number[] = [];
  for (let i = 0; i < iterations; i += 1) {
    const start = performance.now();
    const out = await fn();
    samples.push(performance.now() - start);
    if (typeof out === 'string') detail = out;
  }
  return { name, iterations, ...stats(samples), detail };
}

function seedFixture(dbPath: string) {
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
      summary: `Briefing for day ${day}`,
      items: [
        { kind: 'event', id: `b-${i}-1`, title: `Key milestone ${i}`, summary: 'Important check-in', url: null },
        { kind: 'news', id: `b-${i}-2`, title: `Update ${i}`, summary: 'Background note', url: null },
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

async function run(): Promise<void> {
  const args = process.argv.slice(2);
  const saveIdx = args.indexOf('--save');
  const compareIdx = args.indexOf('--compare');
  const savePath = saveIdx >= 0 ? args[saveIdx + 1] : undefined;
  const comparePath = compareIdx >= 0 ? args[compareIdx + 1] : undefined;

  const origStdoutWrite = process.stdout.write.bind(process.stdout);
  const suppressLogs = () => {
    process.stdout.write = ((chunk: unknown) => {
      if (typeof chunk === 'string' && chunk.startsWith('{"request_id":')) return true;
      return origStdoutWrite(chunk as string);
    }) as typeof process.stdout.write;
  };
  suppressLogs();

  const dir = mkdtempSync(join(tmpdir(), 'fox-bench-'));
  const dbPath = join(dir, 'focus.sqlite');
  try {
    const { calendarRecords, taskRecords, hermesSnapshot } = seedFixture(dbPath);
    const store = openStore(dbPath);
    const hermesService = {
      feed: (): HermesFeed => store.readHermesFeed(),
      poll: async (): Promise<HermesFeed> => {
        store.replaceHermesTasks({ ...hermesSnapshot, checkedAt: new Date().toISOString() });
        return store.readHermesFeed();
      },
      updateAnnotation: store.updateHermesTaskAnnotation,
      completeTask: async () => { throw new Error('unused'); },
    };
    const integrationsMock = {
      overview: () => ({
        providers: [],
        records: [...store.listProviderRecords(2_000, 'calendar_event'), ...store.listProviderRecords(2_000, 'task')],
      }),
      listGoogleTaskDestinations: () => ({
        accountId: 'acct-1',
        connectionGeneration: 'gen-1',
        fallbackListId: 'list-personal',
        destinations: [
          { accountId: 'acct-1', listId: 'list-work', listName: 'Work', area: 'Work' as const, isFallback: false, explicitMapping: true },
          { accountId: 'acct-1', listId: 'list-personal', listName: 'Personal', area: 'Personal' as const, isFallback: true, explicitMapping: true },
        ],
      }),
    };
    const app = createApp(store, PASSWORD, hermesService, integrationsMock as never, { now: () => new Date(NOW) });
    const req = (path: string, headers: Record<string, string> = {}) =>
      app.request(path, { headers: { Authorization: AUTH, 'Accept-Encoding': 'zstd, br, gzip', ...headers } });

    const results: BenchRow[] = [];

    results.push(measureSync('db.listRowsAll', 3, 25, () => {
      const t = store.listTasks(), p = store.listTaskPlans(), i = store.listInboxItems(), d = store.listDrafts();
      const j = store.listJobs(), ju = store.listJobUpdates(), a = store.listActions(), r = store.listReminders();
      const b = store.listBriefings(), s = store.listSyncStates();
      return `${t.length}t/${i.length}i/${j.length}j/${ju.length}u/${p.length + d.length + a.length + r.length + b.length + s.length}other`;
    }));

    results.push(measureSync('db.listProviderRecords', 3, 25, () => {
      const c = store.listProviderRecords(2_000, 'calendar_event'), t = store.listProviderRecords(2_000, 'task');
      return `${c.length}cal+${t.length}task`;
    }));

    results.push(measureSync('db.readContext', 3, 25, () => {
      const ctx = store.readContext('2026-12-01', '2026-12-31', NOW);
      return `${ctx.tasks.length}t/${ctx.calendar.length}e`;
    }));

    results.push(measureSync('db.hermesPollNoop', 2, 15, () => {
      const before = store.dbStamp();
      store.replaceHermesTasks({ ...hermesSnapshot, checkedAt: new Date().toISOString() });
      return before === store.dbStamp() ? 'stamp=kept' : 'stamp=BUSTED';
    }));

    const workTasks = taskRecords.filter(r => r.containerId === 'list-work');
    const calScope = {
      provider: 'google' as const, resourceKind: 'calendar' as const, accountId: 'acct-1', containerId: 'primary',
      containerName: 'Primary', connectionGeneration: 'gen-1', fetchedAt: NOW,
      coverageFrom: '2026-09-01', coverageTo: '2027-01-31',
    };
    results.push(measureSync('db.syncProviderUnchanged', 1, 8, () => {
      store.publishProviderScope({ ...calScope, records: calendarRecords });
      store.publishProviderScope({
        provider: 'google', resourceKind: 'task-list', accountId: 'acct-1', containerId: 'list-work',
        containerName: 'Work', connectionGeneration: 'gen-1', fetchedAt: NOW,
        coverageFrom: null, coverageTo: null, records: workTasks,
      });
      return '400cal+300task';
    }));

    let calRev = 2;
    results.push(measureSync('db.syncCalendarUpdate50WithHistory', 1, 6, () => {
      calRev += 1;
      store.publishProviderScope({
        ...calScope,
        records: calendarRecords.map((rec, idx) => idx < 50
          ? { ...rec, title: `Meeting ${idx} rev ${calRev}`, sourceVersion: `etag-evt-${idx}-v${calRev}` }
          : rec),
      });
      return '50mut/15k-history';
    }));

    const firstTask = store.listTasks()[0]!;
    let planVer = store.getTaskPlan(firstTask.id)?.version ?? 1;
    let rowsEtag = '';
    let rowsRawObj: unknown = null;
    results.push(await measureAsync('http.rowsCold', 2, 15, async () => {
      const updated = store.updateTaskPlan(firstTask.id, planVer, {
        priority: planVer % 2 === 0 ? 'high' : 'medium',
        waiting: false,
        deadlineOn: null,
        plannedOn: '2026-12-11',
        plannedAt: null,
        estimateMinutes: 30,
      }, NOW);
      if (updated) planVer = updated.version;
      const res = await req('/api/v1/rows');
      rowsEtag = res.headers.get('ETag') ?? '';
      const bytes = (await res.arrayBuffer()).byteLength;
      return `${res.status} ${bytes}B ${res.headers.get('Content-Encoding') ?? 'raw'}`;
    }));

    {
      const plain = await app.request('/api/v1/rows', { headers: { Authorization: AUTH } });
      rowsRawObj = await plain.json();
    }

    results.push(await measureAsync('http.rowsWarm304', 5, 60, async () => {
      const res = await req('/api/v1/rows', { 'If-None-Match': rowsEtag });
      return `${res.status}`;
    }));

    results.push(await measureAsync('http.rowsAfterHermesNoop', 2, 20, async () => {
      store.replaceHermesTasks({ ...hermesSnapshot, checkedAt: new Date().toISOString() });
      const res = await req('/api/v1/rows', { 'If-None-Match': rowsEtag });
      const bytes = (await res.arrayBuffer()).byteLength;
      return res.status === 304 ? '304 HIT' : `${res.status} MISS ${bytes}B`;
    }));

    let intEtag = '';
    results.push(await measureAsync('http.integrationsCold', 2, 12, async () => {
      store.publishProviderScope({
        provider: 'google', resourceKind: 'calendar', accountId: 'acct-1', containerId: 'primary',
        containerName: 'Primary', connectionGeneration: 'gen-1', fetchedAt: NOW,
        coverageFrom: '2026-09-01', coverageTo: '2027-01-31',
        records: calendarRecords.map((r, i) => i === 0 ? { ...r, title: `Tick ${Math.random()}` } : r),
      });
      const res = await req('/api/v1/integrations');
      intEtag = res.headers.get('ETag') ?? '';
      const bytes = (await res.arrayBuffer()).byteLength;
      return `${res.status} ${bytes}B`;
    }));

    results.push(await measureAsync('http.integrationsWarm304', 5, 60, async () => {
      const res = await req('/api/v1/integrations', { 'If-None-Match': intEtag });
      return `${res.status}`;
    }));

    let wsEtag = '';
    results.push(await measureAsync('http.workspaceWarm', 3, 30, async () => {
      const res = await req('/api/v1/workspace', wsEtag ? { 'If-None-Match': wsEtag } : {});
      wsEtag = res.headers.get('ETag') ?? wsEtag;
      const bytes = (await res.arrayBuffer()).byteLength;
      return `${res.status} ${bytes}B etag=${wsEtag ? 'yes' : 'no'}`;
    }));

    let hermesEtag = '';
    results.push(await measureAsync('http.hermesWarm', 3, 30, async () => {
      const res = await req('/api/v1/hermes', hermesEtag ? { 'If-None-Match': hermesEtag } : {});
      hermesEtag = res.headers.get('ETag') ?? hermesEtag;
      const bytes = (await res.arrayBuffer()).byteLength;
      return `${res.status} ${bytes}B etag=${hermesEtag ? 'yes' : 'no'}`;
    }));

    let ctxEtag = '';
    results.push(await measureAsync('http.contextWarm', 3, 25, async () => {
      const res = await req('/api/v1/context?from=2026-12-01&to=2026-12-31', ctxEtag ? { 'If-None-Match': ctxEtag } : {});
      ctxEtag = res.headers.get('ETag') ?? ctxEtag;
      const bytes = (await res.arrayBuffer()).byteLength;
      return `${res.status} ${bytes}B etag=${ctxEtag ? 'yes' : 'no'}`;
    }));

    let destEtag = '';
    results.push(await measureAsync('http.taskDestinationsWarm', 3, 40, async () => {
      const res = await req('/api/v1/task-destinations', destEtag ? { 'If-None-Match': destEtag } : {});
      destEtag = res.headers.get('ETag') ?? destEtag;
      const bytes = (await res.arrayBuffer()).byteLength;
      return `${res.status} ${bytes}B etag=${destEtag ? 'yes' : 'no'}`;
    }));

    results.push(measureSync('client.parseRows', 3, 25, () => {
      const t = parseTaskRows(rowsRawObj);
      const w = parseWorkRows(rowsRawObj);
      return `${t.tasks.length}t/${w.inbox.length}i/${w.jobs.length}j`;
    }));

    store.close();

    let baseline: Map<string, BenchRow> | null = null;
    if (comparePath) {
      const parsed = JSON.parse(readFileSync(comparePath, 'utf8')) as BenchRow[];
      baseline = new Map(parsed.map(row => [row.name, row]));
    }

    console.log('\nFox Focus benchmark suite');
    console.log('='.repeat(104));
    const header = baseline
      ? `${'Benchmark'.padEnd(36)} ${'Before'.padStart(9)} ${'After'.padStart(9)} ${'Speedup'.padStart(10)} ${'p95'.padStart(9)}  Detail`
      : `${'Benchmark'.padEnd(36)} ${'Mean'.padStart(9)} ${'p50'.padStart(9)} ${'p95'.padStart(9)}  Detail`;
    console.log(header);
    console.log('-'.repeat(104));
    for (const row of results) {
      const prev = baseline?.get(row.name);
      const mean = `${row.meanMs.toFixed(2)}ms`.padStart(9);
      const p95 = `${row.p95Ms.toFixed(2)}ms`.padStart(9);
      if (prev) {
        const before = `${prev.meanMs.toFixed(2)}ms`.padStart(9);
        const speed = `${(row.meanMs > 0 ? prev.meanMs / row.meanMs : 0).toFixed(2)}x`.padStart(10);
        console.log(`${row.name.padEnd(36)} ${before} ${mean} ${speed} ${p95}  ${row.detail}`);
      } else {
        const p50 = `${row.p50Ms.toFixed(2)}ms`.padStart(9);
        console.log(`${row.name.padEnd(36)} ${mean} ${p50} ${p95}  ${row.detail}`);
      }
    }
    console.log('='.repeat(104));

    if (savePath) writeFileSync(savePath, JSON.stringify(results, null, 2));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

await run();
