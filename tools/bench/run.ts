import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { arch, availableParallelism, loadavg, release, tmpdir, type as osType } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createApp } from '../../server/app.ts';
import type { IntegrationService } from '../../server/integrations.ts';
import { openStore } from '../../server/store.ts';
import { parseWorkRows } from '../../src/inbox-client.ts';
import { parseTaskRows } from '../../src/row-client.ts';
import type { HermesFeed } from '../../src/hermes-model.ts';
import { NOW, seedFixture } from './fixture.ts';
import { measureFrontend } from './frontend.ts';
import { measureAsync, measureSync, round, stats, type Metrics } from './stats.ts';

type BenchReport = {
  commit: string;
  branch: string;
  dirty: boolean;
  variant: string | null;
  timestamp: string;
  node: string;
  host: {
    cores: number;
    load1_start: number;
    load1_end: number;
    kernel: string;
    runtime: string;
  };
  scenarios: Record<string, Metrics>;
};

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const PASSWORD = 'benchmark-only-password-twenty-four-chars';
const MCP_TOKEN = 'benchmark-only-mcp-token-twenty-four-chars';
const AUTH = `Basic ${Buffer.from(`fox:${PASSWORD}`).toString('base64')}`;
const MCP_AUTH = `Bearer ${MCP_TOKEN}`;

function gitMetadata(): { commit: string; branch: string; dirty: boolean } {
  const runGit = (gitArgs: string[], fallback: string): string => {
    try {
      return execFileSync('git', gitArgs, { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      return fallback;
    }
  };
  const commit = runGit(['rev-parse', '--short', 'HEAD'], 'unknown');
  const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], 'unknown');
  const status = runGit(['status', '--porcelain'], '');
  return { commit, branch, dirty: status.length > 0 };
}

function memoryMetrics(): Metrics {
  const mem = process.memoryUsage();
  const maxRssRaw = process.resourceUsage().maxRSS;
  const peakRssMb = process.platform === 'darwin' ? maxRssRaw / (1024 * 1024) : maxRssRaw / 1024;
  return {
    rss_mb: round(mem.rss / (1024 * 1024), 2),
    peak_rss_mb: round(peakRssMb, 2),
    heap_used_mb: round(mem.heapUsed / (1024 * 1024), 2),
    heap_total_mb: round(mem.heapTotal / (1024 * 1024), 2),
  };
}

function measureStartup(dbPath: string, runs = 5): Metrics {
  const probeScript = `
    import { createApp } from ${JSON.stringify(join(REPO_ROOT, 'server/app.ts'))};
    import { openStore } from ${JSON.stringify(join(REPO_ROOT, 'server/store.ts'))};
    const store = openStore(${JSON.stringify(dbPath)});
    const app = createApp(store, ${JSON.stringify(PASSWORD)}, undefined, undefined, { now: () => new Date(${JSON.stringify(NOW)}) });
    const res = await app.request('/healthz');
    if (res.status !== 200) process.exit(2);
    store.close();
  `;
  const samples: number[] = [];
  for (let i = 0; i < runs; i += 1) {
    const start = performance.now();
    execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], {
      cwd: REPO_ROOT,
      stdio: 'ignore',
    });
    samples.push(performance.now() - start);
  }
  return stats(samples);
}

function printTable(report: BenchReport): void {
  const variantLabel = report.variant ? `, variant ${report.variant}` : '';
  const dirtyLabel = report.dirty ? ' [dirty]' : '';
  console.log(`\nFox Focus Benchmark Harness (commit ${report.commit}${dirtyLabel}, branch ${report.branch}${variantLabel}, ${report.host.runtime}, ${report.host.cores} cores, load ${report.host.load1_start} -> ${report.host.load1_end})`);
  console.log('='.repeat(112));
  console.log(`${'Scenario'.padEnd(36)} ${'Metrics'}`);
  console.log('-'.repeat(112));
  for (const [name, metrics] of Object.entries(report.scenarios)) {
    const formatted = Object.entries(metrics)
      .map(([k, v]) => `${k}=${Number.isInteger(v) ? v : v.toFixed(2)}`)
      .join('  ');
    console.log(`${name.padEnd(36)} ${formatted}`);
  }
  console.log('='.repeat(112));
}

function readFlagValue(args: string[], names: readonly string[]): { present: boolean; value: string | undefined } {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    for (const name of names) {
      if (arg === name) {
        const next = args[i + 1];
        return { present: true, value: next && !next.startsWith('--') ? next : undefined };
      }
      if (arg.startsWith(`${name}=`)) {
        return { present: true, value: arg.slice(name.length + 1) || undefined };
      }
    }
  }
  return { present: false, value: undefined };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const outFlag = readFlagValue(args, ['--out', '--save']);
  const tagFlag = readFlagValue(args, ['--tag', '--variant']);
  const variant = tagFlag.value ?? null;
  const jsonOnly = args.includes('--json');
  const skipBuild = args.includes('--skip-build');
  const skipStartup = args.includes('--skip-startup');

  const origStdoutWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: unknown) => {
    if (typeof chunk === 'string' && chunk.startsWith('{"request_id":')) return true;
    return origStdoutWrite(chunk as string);
  }) as typeof process.stdout.write;

  const load1Start = loadavg()[0] ?? 0;
  const dir = mkdtempSync(join(tmpdir(), 'fox-focus-bench-'));
  const dbPath = join(dir, 'focus.sqlite');

  try {
    const { calendarRecords, taskRecords, hermesSnapshot } = seedFixture(dbPath);
    const scenarios: Record<string, Metrics> = {};

    scenarios['db.sqliteSize'] = { db_bytes: statSync(dbPath).size };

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
    const unused = async (): Promise<never> => { throw new Error('unused in the benchmark'); };
    const integrationsMock: IntegrationService = {
      overview: () => ({
        providers: [],
        records: [...store.listProviderRecords(2_000, 'calendar_event'), ...store.listProviderRecords(2_000, 'task')],
      }),
      listGoogleTaskDestinations: () => ({
        accountId: 'acct-1',
        connectionGeneration: 'gen-1',
        fallbackListId: 'list-personal',
        destinations: [
          { accountId: 'acct-1', listId: 'list-work', name: 'Work', area: 'Work', fallback: false, fresh: true, explicitMapping: true },
          { accountId: 'acct-1', listId: 'list-personal', name: 'Personal', area: 'Personal', fallback: true, fresh: true, explicitMapping: true },
        ],
      }),
      startAuthorization: () => null,
      completeAuthorization: unused,
      sync: unused,
      syncConnected: unused,
      updateGoogleTaskCompletion: unused,
      createGoogleTask: unused,
      reconcileGoogleTaskCreate: unused,
    };
    const app = createApp(store, PASSWORD, hermesService, integrationsMock, {
      now: () => new Date(NOW),
      mcpToken: MCP_TOKEN,
    });
    const req = (path: string, headers: Record<string, string> = {}) =>
      app.request(path, { headers: { Authorization: AUTH, 'Accept-Encoding': 'zstd, br, gzip', ...headers } });

    let rpcId = 0;
    const mcpReq = (method: string, params?: Record<string, unknown>) => {
      rpcId += 1;
      return app.request('/mcp', {
        method: 'POST',
        headers: { Authorization: MCP_AUTH, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method, ...(params ? { params } : {}) }),
      });
    };

    scenarios['db.listRowsAll'] = measureSync(3, 25, () => {
      store.listTasks(); store.listTaskPlans(); store.listInboxItems(); store.listDrafts();
      store.listJobs(); store.listJobUpdates(); store.listActions(); store.listReminders();
      store.listBriefings(); store.listSyncStates();
    });

    scenarios['db.listProviderRecords'] = measureSync(3, 25, () => {
      store.listProviderRecords(2_000, 'calendar_event');
      store.listProviderRecords(2_000, 'task');
    });

    scenarios['db.readContext'] = measureSync(3, 25, () => {
      store.readContext('2026-12-01', '2026-12-31', NOW);
    });

    scenarios['db.hermesPollNoop'] = measureSync(2, 15, () => {
      const before = store.dbStamp();
      store.replaceHermesTasks({ ...hermesSnapshot, checkedAt: new Date().toISOString() });
      return { stamp_kept: before === store.dbStamp() ? 1 : 0 };
    });

    const workTasks = taskRecords.filter(r => r.containerId === 'list-work');
    const calScope = {
      provider: 'google' as const, resourceKind: 'calendar' as const, accountId: 'acct-1', containerId: 'primary',
      containerName: 'Primary', connectionGeneration: 'gen-1', fetchedAt: NOW,
      coverageFrom: '2026-09-01', coverageTo: '2027-01-31',
    };
    scenarios['db.syncProviderUnchanged'] = measureSync(1, 8, () => {
      store.publishProviderScope({ ...calScope, records: calendarRecords });
      store.publishProviderScope({
        provider: 'google', resourceKind: 'task-list', accountId: 'acct-1', containerId: 'list-work',
        containerName: 'Work', connectionGeneration: 'gen-1', fetchedAt: NOW,
        coverageFrom: null, coverageTo: null, records: workTasks,
      });
    });

    let calRev = 2;
    scenarios['db.syncCalendarUpdate50WithHistory'] = measureSync(1, 6, () => {
      calRev += 1;
      store.publishProviderScope({
        ...calScope,
        records: calendarRecords.map((rec, idx) => idx < 50
          ? { ...rec, title: `Meeting ${idx} rev ${calRev}`, sourceVersion: `etag-evt-${idx}-v${calRev}` }
          : rec),
      });
    });

    scenarios['mcp.toolsList'] = await measureAsync(3, 30, async () => {
      const res = await mcpReq('tools/list');
      return { bytes: (await res.arrayBuffer()).byteLength };
    });

    scenarios['mcp.today'] = await measureAsync(2, 20, async () => {
      const res = await mcpReq('tools/call', { name: 'today', arguments: {} });
      return { bytes: (await res.arrayBuffer()).byteLength };
    });

    scenarios['mcp.listTasks'] = await measureAsync(2, 20, async () => {
      const res = await mcpReq('tools/call', { name: 'list_tasks', arguments: { filter: 'open' } });
      return { bytes: (await res.arrayBuffer()).byteLength };
    });

    scenarios['mcp.listBoards'] = await measureAsync(2, 20, async () => {
      const res = await mcpReq('tools/call', { name: 'list_boards', arguments: {} });
      return { bytes: (await res.arrayBuffer()).byteLength };
    });

    scenarios['mcp.searchTasks'] = await measureAsync(2, 20, async () => {
      const res = await mcpReq('tools/call', { name: 'search_tasks', arguments: { query: 'milestone' } });
      return { bytes: (await res.arrayBuffer()).byteLength };
    });

    scenarios['mcp.listThreads'] = await measureAsync(2, 20, async () => {
      const res = await mcpReq('tools/call', { name: 'list_threads', arguments: { include: 'active' } });
      return { bytes: (await res.arrayBuffer()).byteLength };
    });

    const firstTask = store.listTasks()[0]!;
    let planVer = store.getTaskPlan(firstTask.id)?.version ?? 1;
    let rowsEtag = '';
    scenarios['api.rowsCold'] = await measureAsync(2, 15, async () => {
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
      return { bytes: (await res.arrayBuffer()).byteLength };
    });

    const plainRowsRes = await app.request('/api/v1/rows', { headers: { Authorization: AUTH } });
    const rowsRawObj = await plainRowsRes.json();

    scenarios['api.rowsWarm304'] = await measureAsync(5, 60, async () => {
      await req('/api/v1/rows', { 'If-None-Match': rowsEtag });
    });

    scenarios['api.rowsAfterHermesNoop'] = await measureAsync(2, 20, async () => {
      store.replaceHermesTasks({ ...hermesSnapshot, checkedAt: new Date().toISOString() });
      const res = await req('/api/v1/rows', { 'If-None-Match': rowsEtag });
      await res.arrayBuffer();
      return { hit_304: res.status === 304 ? 1 : 0 };
    });

    let intEtag = '';
    scenarios['api.integrationsCold'] = await measureAsync(2, 12, async () => {
      store.publishProviderScope({
        ...calScope,
        records: calendarRecords.map((r, i) => i === 0 ? { ...r, title: `Tick ${Math.random()}` } : r),
      });
      const res = await req('/api/v1/integrations');
      intEtag = res.headers.get('ETag') ?? '';
      return { bytes: (await res.arrayBuffer()).byteLength };
    });

    scenarios['api.integrationsWarm304'] = await measureAsync(5, 60, async () => {
      await req('/api/v1/integrations', { 'If-None-Match': intEtag });
    });

    let wsEtag = '';
    scenarios['api.workspaceWarm'] = await measureAsync(3, 30, async () => {
      const res = await req('/api/v1/workspace', wsEtag ? { 'If-None-Match': wsEtag } : {});
      wsEtag = res.headers.get('ETag') ?? wsEtag;
      return { bytes: (await res.arrayBuffer()).byteLength };
    });

    let hermesEtag = '';
    scenarios['api.hermesWarm'] = await measureAsync(3, 30, async () => {
      const res = await req('/api/v1/hermes', hermesEtag ? { 'If-None-Match': hermesEtag } : {});
      hermesEtag = res.headers.get('ETag') ?? hermesEtag;
      return { bytes: (await res.arrayBuffer()).byteLength };
    });

    let ctxEtag = '';
    scenarios['api.contextWarm'] = await measureAsync(3, 25, async () => {
      const res = await req('/api/v1/context?from=2026-12-01&to=2026-12-31', ctxEtag ? { 'If-None-Match': ctxEtag } : {});
      ctxEtag = res.headers.get('ETag') ?? ctxEtag;
      return { bytes: (await res.arrayBuffer()).byteLength };
    });

    let destEtag = '';
    scenarios['api.taskDestinationsWarm'] = await measureAsync(3, 40, async () => {
      const res = await req('/api/v1/task-destinations', destEtag ? { 'If-None-Match': destEtag } : {});
      destEtag = res.headers.get('ETag') ?? destEtag;
      return { bytes: (await res.arrayBuffer()).byteLength };
    });

    scenarios['client.parseRows'] = measureSync(3, 25, () => {
      parseTaskRows(rowsRawObj);
      parseWorkRows(rowsRawObj);
    });

    scenarios['process.memory'] = memoryMetrics();

    store.close();

    if (!skipStartup) {
      scenarios['startup.coldServerInit'] = measureStartup(dbPath, 5);
    }

    Object.assign(scenarios, measureFrontend(dir, skipBuild));

    const git = gitMetadata();
    const timestamp = new Date().toISOString();
    const report: BenchReport = {
      commit: git.commit,
      branch: git.branch,
      dirty: git.dirty,
      variant,
      timestamp,
      node: process.version,
      host: {
        cores: availableParallelism(),
        load1_start: round(load1Start, 2),
        load1_end: round(loadavg()[0] ?? 0, 2),
        kernel: `${osType()} ${release()} ${arch()}`,
        runtime: `node ${process.version}`,
      },
      scenarios,
    };

    const safeLabel = (variant ?? git.commit).replace(/[^A-Za-z0-9._-]+/g, '-');
    const stampSlug = timestamp.replace(/[:.]/g, '').replace('Z', 'Z');
    const outPath = outFlag.present
      ? (outFlag.value ?? join(REPO_ROOT, 'tools', 'bench', 'results', `${safeLabel}-${stampSlug}.json`))
      : undefined;

    if (outPath) {
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);
    }

    if (jsonOnly) {
      origStdoutWrite(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      printTable(report);
      if (outPath) console.log(`Saved JSON report to ${outPath}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

await main();
