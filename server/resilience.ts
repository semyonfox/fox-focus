import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { type SQLOutputValue } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { reportFailure } from './sentry.ts';
import { openDatabase, openReadonlyDatabase } from './store.ts';

export const backgroundProviders = ['todoist', 'linear', 'hermes', 'google', 'microsoft'] as const;
export type BackgroundProvider = typeof backgroundProviders[number];
export type GuardPhase = 'closed' | 'open' | 'half-open';
export type GuardTrigger = 'background' | 'manual';

export type ProviderGuardHealth = {
  provider: BackgroundProvider;
  phase: GuardPhase;
  consecutiveFailures: number;
  inFlight: boolean;
  nextProbeAt: string | null;
};

export type GuardRunResult<T> =
  | { status: 'completed'; value: T }
  | { status: 'failed'; value: T }
  | { status: 'threw'; error: unknown }
  | { status: 'skipped'; reason: 'in-flight' | 'cooling-down' };

type Slot = {
  phase: GuardPhase;
  consecutiveFailures: number;
  epoch: number;
  inFlight: Promise<void> | null;
  nextProbeAt: number | null;
};

export type ProviderGuardOptions = {
  baseDelayMs?: number;
  maxDelayMs?: number;
  now?: () => number;
  random?: () => number;
};

function freshSlot(): Slot {
  return { phase: 'closed', consecutiveFailures: 0, epoch: 0, inFlight: null, nextProbeAt: null };
}

export function isBackgroundProvider(value: string): value is BackgroundProvider {
  return (backgroundProviders as readonly string[]).includes(value);
}

export function createProviderGuard(options: ProviderGuardOptions = {}) {
  const baseDelayMs = options.baseDelayMs ?? 30_000;
  const maxDelayMs = options.maxDelayMs ?? 15 * 60_000;
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const slots = new Map<BackgroundProvider, Slot>(backgroundProviders.map(provider => [provider, freshSlot()]));

  function slotFor(provider: BackgroundProvider): Slot {
    const slot = slots.get(provider);
    if (!slot) throw new Error('Unknown provider');
    return slot;
  }

  function backoff(failures: number): number {
    const power = Math.min(Math.max(0, failures - 1), 10);
    const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** power);
    const ratio = Math.min(1, Math.max(0, random()));
    return Math.round(ceiling * (0.5 + ratio * 0.5));
  }

  function recordSuccess(slot: Slot): void {
    slot.phase = 'closed';
    slot.consecutiveFailures = 0;
    slot.nextProbeAt = null;
  }

  function recordFailure(slot: Slot): void {
    slot.consecutiveFailures += 1;
    slot.phase = 'open';
    slot.nextProbeAt = now() + backoff(slot.consecutiveFailures);
  }

  function reset(provider: string): void {
    if (!isBackgroundProvider(provider)) return;
    const slot = slotFor(provider);
    slot.epoch += 1;
    recordSuccess(slot);
  }

  function health(): ProviderGuardHealth[] {
    return backgroundProviders.map(provider => {
      const slot = slotFor(provider);
      return {
        provider,
        phase: slot.phase,
        consecutiveFailures: slot.consecutiveFailures,
        inFlight: slot.inFlight !== null,
        nextProbeAt: slot.nextProbeAt === null ? null : new Date(slot.nextProbeAt).toISOString(),
      };
    });
  }

  async function run<T>(input: {
    provider: BackgroundProvider;
    task: () => Promise<T>;
    trigger?: GuardTrigger;
    failed?: (value: T) => boolean;
  }): Promise<GuardRunResult<T>> {
    const trigger = input.trigger ?? 'background';
    switch (trigger) {
      case 'manual':
        reset(input.provider);
        break;
      case 'background':
        break;
      default: {
        const unreachable: never = trigger;
        return unreachable;
      }
    }
    const slot = slotFor(input.provider);
    if (slot.inFlight) return { status: 'skipped', reason: 'in-flight' };
    const at = now();
    if (slot.phase === 'open' && (slot.nextProbeAt === null || at < slot.nextProbeAt)) {
      return { status: 'skipped', reason: 'cooling-down' };
    }
    if (slot.phase === 'open') slot.phase = 'half-open';
    const seen = slot.epoch;
    let finish = (): void => {};
    const flight = new Promise<void>(resolve => { finish = resolve; });
    slot.inFlight = flight;
    try {
      const value = await input.task();
      let bad = false;
      try { bad = input.failed?.(value) ?? false; } catch { bad = true; }
      if (slot.epoch === seen) {
        if (bad) recordFailure(slot);
        else recordSuccess(slot);
      }
      return bad ? { status: 'failed', value } : { status: 'completed', value };
    } catch (error) {
      if (slot.epoch === seen) recordFailure(slot);
      return { status: 'threw', error };
    } finally {
      if (slot.inFlight === flight) slot.inFlight = null;
      finish();
    }
  }

  return { run, reset, health };
}

export type HealthProbe = {
  startedAt: number;
  dbOk: () => boolean;
};

export function healthPayload(probe?: HealthProbe, now = Date.now()): {
  ok: boolean;
  mode: 'workspace';
  dbOk: boolean;
  uptimeSeconds: number;
} {
  let dbOk = true;
  if (probe) {
    try { dbOk = probe.dbOk() === true; } catch { dbOk = false; }
  }
  const startedAt = probe?.startedAt ?? now;
  return {
    ok: dbOk,
    mode: 'workspace',
    dbOk,
    uptimeSeconds: Math.max(0, Math.floor((now - startedAt) / 1000)),
  };
}

export function databaseReadable(path: string): boolean {
  if (path === ':memory:') return true;
  let db: ReturnType<typeof openReadonlyDatabase> | undefined;
  try {
    db = openReadonlyDatabase(path);
    db.exec('PRAGMA busy_timeout=2000');
    const row = db.prepare('SELECT 1 AS ok').get();
    return row?.ok === 1;
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

type SqliteRow = Record<string, SQLOutputValue>;

type SqliteSession = {
  exec: (sql: string) => void;
  prepare: (sql: string) => { all: () => SqliteRow[] };
  close: () => void;
};

function sameFile(left: string, right: string): boolean {
  if (left === right) return true;
  try { return realpathSync(left) === realpathSync(right); } catch { return false; }
}

function quoteSqlitePath(path: string): string {
  if (path.includes('\0')) throw new Error('invalid backup path');
  return `'${path.replaceAll("'", "''")}'`;
}

const backupName = /^focus-(\d{4}-\d{2}-\d{2})\.sqlite$/;
const partialName = /^\.partial-[0-9a-f]{16}\.sqlite$/;

function removeFile(path: string): void {
  try {
    const info = lstatSync(path);
    if (!info.isSymbolicLink() && info.isFile()) rmSync(path);
  } catch {
    return;
  }
}

function clampKeep(keep: number): number {
  if (!Number.isInteger(keep) || keep < 1) return 1;
  if (keep > 30) return 30;
  return keep;
}

function quickCheckPassed(rows: readonly SqliteRow[]): boolean {
  return rows.length === 1 && rows[0]?.quick_check === 'ok';
}

export type BackupResult =
  | { ok: true; day: string; retained: number }
  | { ok: false; reason: 'busy' | 'missing' | 'refused' | 'too-large' | 'check-failed' | 'io' };

export type BackupManagerOptions = {
  sourcePath: string;
  directory: string;
  keep: number;
  maxSourceBytes?: number;
  denyPaths?: readonly string[];
  now?: () => Date;
  open?: (path: string, purpose: 'source' | 'check') => SqliteSession;
};

const storeModuleUrl = new URL('./store.ts', import.meta.url).href;

const backupWorkerCode = `
(async () => {
  const { parentPort, workerData } = await import('node:worker_threads');
  const { chmodSync } = await import('node:fs');
  const { openReadonlyDatabase } = await import(workerData.storeModuleUrl);
  const { sourcePath, tempPath, quotedTemp } = workerData;
  const source = openReadonlyDatabase(sourcePath);
  try {
    source.exec('VACUUM INTO ' + quotedTemp);
  } finally {
    source.close();
  }
  chmodSync(tempPath, 0o600);
  const check = openReadonlyDatabase(tempPath);
  let passed = false;
  try {
    const rows = check.prepare('PRAGMA quick_check').all();
    passed = rows.length === 1 && rows[0]?.quick_check === 'ok';
  } finally {
    check.close();
  }
  parentPort.postMessage({ passed });
})().catch((error) => {
  setImmediate(() => { throw error; });
});
`;

function runBackupInWorker(sourcePath: string, tempPath: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(backupWorkerCode, {
      eval: true,
      workerData: { sourcePath, tempPath, quotedTemp: quoteSqlitePath(tempPath), storeModuleUrl },
    });
    let settled = false;
    worker.once('message', (msg: { passed?: boolean }) => {
      settled = true;
      resolve(msg?.passed === true);
    });
    worker.once('error', (error) => {
      if (!settled) { settled = true; reject(error); }
    });
    worker.once('exit', (code) => {
      if (!settled) {
        settled = true;
        reject(new Error(`backup worker exited with code ${code}`));
      }
    });
  });
}

export function createBackupManager(options: BackupManagerOptions) {
  const keep = clampKeep(options.keep);
  const now = options.now ?? (() => new Date());
  const customOpen = options.open;
  const denyPaths = options.denyPaths ?? [];
  const maxSourceBytes = options.maxSourceBytes;
  let running = false;

  function prune(written: string): number {
    const names = readdirSync(options.directory).filter(name => backupName.test(name)).sort();
    const ranked = [...names.filter(name => name !== written), written];
    const saved = new Set(ranked.slice(-keep));
    for (const name of names) {
      if (!saved.has(name)) removeFile(join(options.directory, name));
    }
    return saved.size;
  }

  async function run(): Promise<BackupResult> {
    if (running) return { ok: false, reason: 'busy' };
    running = true;
    let tempPath: string | undefined;
    try {
      await Promise.resolve();
      if (denyPaths.some(path => path.length > 0 && sameFile(options.sourcePath, path))) {
        return { ok: false, reason: 'refused' };
      }
      if (options.sourcePath === ':memory:' || !existsSync(options.sourcePath)) {
        return { ok: false, reason: 'missing' };
      }
      if (maxSourceBytes !== undefined && maxSourceBytes > 0 && statSync(options.sourcePath).size > maxSourceBytes) {
        return { ok: false, reason: 'too-large' };
      }
      mkdirSync(options.directory, { recursive: true });
      chmodSync(options.directory, 0o700);
      for (const name of readdirSync(options.directory)) {
        if (partialName.test(name)) removeFile(join(options.directory, name));
      }
      const day = now().toISOString().slice(0, 10);
      tempPath = join(options.directory, `.partial-${randomBytes(8).toString('hex')}.sqlite`);
      let passed = false;
      if (customOpen) {
        const source = customOpen(options.sourcePath, 'source');
        try {
          source.exec(`VACUUM INTO ${quoteSqlitePath(tempPath)}`);
        } finally {
          source.close();
        }
        chmodSync(tempPath, 0o600);
        const check = customOpen(tempPath, 'check');
        try {
          passed = quickCheckPassed(check.prepare('PRAGMA quick_check').all());
        } finally {
          check.close();
        }
      } else {
        passed = await runBackupInWorker(options.sourcePath, tempPath);
      }
      if (!passed) {
        removeFile(tempPath);
        tempPath = undefined;
        return { ok: false, reason: 'check-failed' };
      }
      const fileName = `focus-${day}.sqlite`;
      renameSync(tempPath, join(options.directory, fileName));
      tempPath = undefined;
      chmodSync(join(options.directory, fileName), 0o600);
      return { ok: true, day, retained: prune(fileName) };
    } catch (error) {
      reportFailure('sqlite backup failed', error);
      if (tempPath) removeFile(tempPath);
      return { ok: false, reason: 'io' };
    } finally {
      running = false;
    }
  }

  return { run };
}

export function checkpointDatabase(path: string, denyPaths: readonly string[] = []): void {
  if (path.length === 0 || path === ':memory:') return;
  if (denyPaths.some(denied => denied.length > 0 && sameFile(path, denied))) return;
  const db = openDatabase(path);
  try {
    db.exec('PRAGMA busy_timeout=5000');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
}

export type ShutdownCoordinatorOptions = {
  timeoutMs: number;
  stopTimers: () => void;
  stopWorkers: () => void;
  inflight: () => readonly Promise<unknown>[];
  closeServer: () => Promise<void>;
  checkpoint: () => void;
  closeDatabase: () => void;
  onError?: (error: unknown) => void;
  exit?: (code: number) => void;
  listen?: (signal: NodeJS.Signals, handler: () => void) => void;
};

export function createShutdownCoordinator(options: ShutdownCoordinatorOptions) {
  const tracked = new Set<Promise<unknown>>();
  let started = false;
  const listen = options.listen ?? ((signal, handler) => { process.once(signal, handler); });

  function track<T>(work: Promise<T>): Promise<T> {
    tracked.add(work);
    const done = () => { tracked.delete(work); };
    work.then(done, done);
    return work;
  }

  async function shutdown(): Promise<void> {
    if (started) return;
    started = true;
    options.stopTimers();
    options.stopWorkers();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>(resolve => {
      timer = setTimeout(resolve, options.timeoutMs);
      timer.unref();
    });
    await Promise.race([
      Promise.allSettled([options.closeServer(), ...tracked, ...options.inflight()]).then(() => undefined),
      timeout,
    ]);
    if (timer) clearTimeout(timer);
    try { options.checkpoint(); } catch (error) { options.onError?.(error); }
    try { options.closeDatabase(); } catch (error) { options.onError?.(error); }
    options.exit?.(0);
  }

  function install(signals: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM']): void {
    for (const signal of signals) listen(signal, () => { void shutdown(); });
  }

  return { track, shutdown, install, started: () => started };
}
