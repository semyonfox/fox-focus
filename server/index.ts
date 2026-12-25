import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { serve, type ServerType } from '@hono/node-server';
import { createApp } from './app.ts';
import { assetPathFromRequest, createStaticAssetCache } from './http-perf.ts';
import { createIntegrationService, integrationConfigFromEnvironment } from './integrations.ts';
import { createConnections } from './connections.ts';
import { createLinearService } from './linear-sync.ts';
import { createTodoistService } from './todoist-sync.ts';
import { createTodoistMigration } from './todoist-migration.ts';
import { openStore } from './store.ts';
import { createHermesActionClient, createHermesMirrorService, type HermesActionClient } from './hermes.ts';
import * as webPush from 'web-push';
import {
  deliverDuePushNotifications,
  deliveryKey,
  formatPushReminderTime,
  mergeReminderSources,
  projectRowReminder,
  subscriptionDeliveryKey,
} from './push.ts';
import { closedTaskReminderIds, taskReminderTitle } from '../src/task-projection.ts';
import { adoptedTaskIdForHermes } from './task-management.ts';
import { createTaskStatusActionWorker } from './action-worker.ts';
import Anthropic from '@anthropic-ai/sdk';
import { parseAgentKeys } from './agent-mcp.ts';
import { createAgentWorker, type AgentWorker } from './agent-worker.ts';
import { isSentryActive, reportFailure } from './sentry.ts';
import { errorFields, log } from './log.ts';
import {
  checkpointDatabase,
  type GuardRunResult,
  createBackupManager,
  createProviderGuard,
  createShutdownCoordinator,
  type BackgroundProvider,
} from './resilience.ts';

const PUSH_REQUEST_TIMEOUT_MS = 10_000;

const bootedAt = Date.now();
const dataDir = process.env.DATA_DIR ?? './data';
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const passwordPath = join(dataDir, 'workspace-password');
try { writeFileSync(passwordPath, randomBytes(32).toString('base64url'), { flag: 'wx', mode: 0o600 }); }
catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error; }
const password = readFileSync(passwordPath, 'utf8').trim();
const vapidPath = join(dataDir, 'vapid.json');
try {
  writeFileSync(vapidPath, JSON.stringify(webPush.generateVAPIDKeys()), { flag: 'wx', mode: 0o600 });
} catch (error) {
  if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
}
chmodSync(vapidPath, 0o600);
const vapid: unknown = JSON.parse(readFileSync(vapidPath, 'utf8'));
if (typeof vapid !== 'object' || vapid === null || !('publicKey' in vapid) || !('privateKey' in vapid) ||
  typeof vapid.publicKey !== 'string' || typeof vapid.privateKey !== 'string') throw new Error('Invalid VAPID key file');
webPush.setVapidDetails('mailto:semyon.fox@gmail.com', vapid.publicKey, vapid.privateKey);
const taskStatusTokenPath = process.env.HERMES_STATUS_TOKEN_FILE;
const emailSendRequested = process.env.EMAIL_SEND_ENABLED === 'true';
let taskStatusToken: string | undefined;
if (taskStatusTokenPath) {
  taskStatusToken = readFileSync(taskStatusTokenPath, 'utf8').trim();
  if (!taskStatusToken) throw new Error('Hermes API token file is empty');
}
if (emailSendRequested && !taskStatusToken) throw new Error('EMAIL_SEND_ENABLED requires HERMES_STATUS_TOKEN_FILE');
const emailSendEnabled = emailSendRequested;
const focusPath = join(dataDir, 'focus.sqlite');
const store = openStore(focusPath);
const hermesPath = process.env.HERMES_KANBAN_DB;
const hermesActionUrl = process.env.HERMES_ACTION_API_URL;
const hermesActionTokenFile = process.env.HERMES_ACTION_TOKEN_FILE;
let hermesActionClient: HermesActionClient | undefined;
if (hermesActionUrl && hermesActionTokenFile) {
  const token = readFileSync(hermesActionTokenFile, 'utf8').trim();
  hermesActionClient = createHermesActionClient(hermesActionUrl, token);
} else if (hermesActionUrl || hermesActionTokenFile) {
  log('warn', 'Hermes completion needs both HERMES_ACTION_API_URL and HERMES_ACTION_TOKEN_FILE. Completion is disabled.');
}
const hermes = hermesPath
  ? createHermesMirrorService(store, { dbPath: hermesPath }, hermesActionClient)
  : undefined;
const integrationConfig = integrationConfigFromEnvironment();
const integrations = integrationConfig ? createIntegrationService(store, integrationConfig) : undefined;
const tokenKeyPath = process.env.OAUTH_TOKEN_KEY_FILE;
const apiKeys = store.apiKeys(tokenKeyPath ? readFileSync(tokenKeyPath, 'utf8').trim() : null);
const guard = createProviderGuard();
function noteBackoff(provider: BackgroundProvider, result: GuardRunResult<unknown>): void {
  if (result.status !== 'failed' && result.status !== 'threw') return;
  if (result.status === 'threw') reportFailure('provider sync failed', result.error, { provider });
  const item = guard.health().find(entry => entry.provider === provider);
  if (!item || item.phase === 'closed') return;
  log('warn', 'provider sync backing off', { provider, phase: item.phase, failures: item.consecutiveFailures });
}
const todoist = createTodoistService(store.todoist, { token: () => apiKeys.token('todoist') });
const linear = createLinearService(store.linear, { token: () => apiKeys.token('linear') });
const connections = createConnections(apiKeys, {
  todoist: { ...todoist, sync: () => { guard.reset('todoist'); return todoist.sync(); } },
  linear: { ...linear, sync: () => { guard.reset('linear'); return linear.sync(); } },
});
const migration = createTodoistMigration(store, {
  token: () => apiKeys.token('todoist'),
  afterRun: () => { guard.reset('todoist'); void todoist.sync().catch(error => reportFailure('Todoist sync failed', error)); },
});
connections.routes.route('/todoist/migration', migration.routes);
const actionWorker = createTaskStatusActionWorker(store, {
  updateTodoistTaskCompletion: todoist.updateTodoistTaskCompletion,
  createTodoistTask: todoist.createTodoistTask,
  reconcileTodoistTaskCreate: todoist.reconcileTodoistTaskCreate,
  ...integrations ?? {
  updateGoogleTaskCompletion: async () => ({
    outcome: 'failed',
    notice: 'Google Tasks is not configured.',
    retryable: false,
  }),
  createGoogleTask: async () => ({
    outcome: 'failed',
    notice: 'Google Tasks is not configured.',
    retryable: false,
  }),
  reconcileGoogleTaskCreate: async () => ({
    outcome: 'unknown',
    notice: 'Google Tasks is not configured. Reconnect the original account to reconcile this create.',
  }),
  },
});
const anthropicKeyPath = process.env.ANTHROPIC_API_KEY_FILE;
let agentWorker: AgentWorker | undefined;
if (anthropicKeyPath) {
  const apiKey = readFileSync(anthropicKeyPath, 'utf8').trim();
  if (!apiKey) throw new Error('Anthropic API key file is empty');
  const anthropic = new Anthropic({ apiKey });
  const dailyBudget = Number(process.env.FOX_AGENT_DAILY_BUDGET_USD ?? 5);
  const concurrency = Number(process.env.FOX_AGENT_CONCURRENCY ?? 3);
  if (!Number.isFinite(dailyBudget) || dailyBudget <= 0) throw new Error('Invalid FOX_AGENT_DAILY_BUDGET_USD');
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 10) throw new Error('Invalid FOX_AGENT_CONCURRENCY');
  agentWorker = createAgentWorker(store, { create: (params) => anthropic.beta.messages.create(params) }, {
    dailyBudgetUsd: dailyBudget,
    maxConcurrent: concurrency,
  });
}
const mcpTokenPath = process.env.MCP_TOKEN_FILE;
let mcpToken: string | undefined;
if (mcpTokenPath) {
  mcpToken = readFileSync(mcpTokenPath, 'utf8').trim();
  if (!mcpToken) throw new Error('MCP token file is empty');
}
const agentKeysPath = process.env.AGENT_KEYS_FILE;
const agentKeys = agentKeysPath ? parseAgentKeys(readFileSync(agentKeysPath, 'utf8')) : undefined;
const app = createApp(store, password, hermes, integrations, {
  pushPublicKey: vapid.publicKey,
  taskStatusToken,
  emailSendEnabled,
  connections,
  todoistInbox: todoist.inbox,
  actionWorker,
  agentWorker,
  mcpToken,
  agentKeys,
  health: { startedAt: bootedAt, dbOk: () => store.ping() },
  resetProvider: (provider) => { guard.reset(provider); },
});
actionWorker.start();
agentWorker?.start();
// Establish a current or explicitly stale mirror before the first reminder
// tick, so persisted rows from a previous run can never fire unchecked.
// ADR-0003
if (hermes) {
  const result = await guard.run({
    provider: 'hermes',
    task: () => hermes.poll(),
    failed: (feed) => feed.state !== 'connected',
  });
  noteBackoff('hermes', result);
}
// vite content-hashes every file under /assets, so a name never changes meaning
const serveAsset = createStaticAssetCache('./dist');
app.get('/assets/*', (c) => {
  const rel = assetPathFromRequest(c.req.path);
  return rel ? serveAsset(c, rel, { 'Cache-Control': 'public, max-age=31536000, immutable' }) : c.notFound();
});
app.get('/favicon.svg', (c) => serveAsset(c, 'favicon.svg', { 'Cache-Control': 'public, max-age=86400' }));
// both files come from public/ via the vite build; read once so a missing file is a clean 404
app.get('/sw.js', (c) => serveAsset(c, 'sw.js', { 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' }));
app.get('/manifest.webmanifest', (c) => serveAsset(c, 'manifest.webmanifest', { 'Cache-Control': 'no-cache' }));
app.get('/', (c) => serveAsset(c, 'index.html', { 'Cache-Control': 'no-store' }));
const port = Number(process.env.PORT ?? 8789);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
const timers: NodeJS.Timeout[] = [];
function later(ms: number, fn: () => void): void {
  const timer = setTimeout(fn, ms);
  timer.unref();
  timers.push(timer);
}
function repeat(ms: number, fn: () => void): void {
  const timer = setInterval(fn, ms);
  timer.unref();
  timers.push(timer);
}
function backupKeep(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 7;
  const parsed = Number(raw);
  return Number.isInteger(parsed) ? parsed : 7;
}
function backupMaxBytes(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 512 * 1024 * 1024;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed * 1024 * 1024) : 512 * 1024 * 1024;
}
const backup = createBackupManager({
  sourcePath: focusPath,
  directory: join(dataDir, 'backups'),
  keep: backupKeep(process.env.BACKUP_KEEP),
  maxSourceBytes: backupMaxBytes(process.env.BACKUP_MAX_MB),
  denyPaths: hermesPath ? [hermesPath] : [],
});
let listening: ServerType | undefined;
const shutdown = createShutdownCoordinator({
  timeoutMs: 10_000,
  stopTimers: () => { for (const timer of timers) clearTimeout(timer); },
  stopWorkers: () => { actionWorker.stop(); agentWorker?.stop(); },
  inflight: () => [actionWorker.settled(), ...(agentWorker ? [agentWorker.settled()] : [])],
  closeServer: () => new Promise(resolve => {
    if (!listening) { resolve(); return; }
    if ('closeIdleConnections' in listening && typeof listening.closeIdleConnections === 'function') {
      listening.closeIdleConnections();
    }
    listening.close(() => resolve());
  }),
  checkpoint: () => { checkpointDatabase(focusPath, hermesPath ? [hermesPath] : []); },
  closeDatabase: () => { store.close(); },
  onError: (error) => { log('error', 'shutdown step failed', errorFields(error)); },
  exit: (code) => { process.exit(code); },
});
function backgroundSync<T>(provider: BackgroundProvider, task: () => Promise<T>, failed: (value: T) => boolean): void {
  if (shutdown.started()) return;
  void shutdown.track(guard.run({ provider, task, failed }).then(result => { noteBackoff(provider, result); }));
}
listening = serve({
  fetch: (request, env) => shutdown.track(Promise.resolve().then(() => app.fetch(request, env))),
  port,
  hostname: '0.0.0.0',
}, () => log('info', 'Fox Focus listening', {
  port,
  release: process.env.SENTRY_RELEASE,
  sentry: isSentryActive(),
  agent: Boolean(agentWorker),
  mcp: Boolean(mcpToken),
  asking_agents: agentKeys?.size ?? 0,
}));
let pushTickRunning = false;
async function sendDuePushNotifications(): Promise<void> {
  if (pushTickRunning) return;
  pushTickRunning = true;
  try {
    const snapshot = store.read();
    const hermesBoardSlug = hermes?.feed().board?.slug;
    const belongsToAdoptedTask = (targetId: string) => Boolean(
      hermesBoardSlug && targetId.startsWith('hermes:') &&
      adoptedTaskIdForHermes(snapshot, hermesBoardSlug, targetId.slice('hermes:'.length)),
    );
    const hermesReminders = (hermes ? store.listHermesReminders() : [])
      .filter(reminder => !belongsToAdoptedTask(reminder.targetId));
    const retainedHermesReminders = store.listHermesReminders(true)
      .filter(reminder => !belongsToAdoptedTask(reminder.targetId));
    const rowReminders = store.listReminders().flatMap(reminder => {
      let title = 'Reminder';
      if (reminder.target.kind === 'task') {
        const task = store.getTask(reminder.target.id);
        const createAction = task?.binding.kind === 'pending' ? store.getAction(task.binding.createActionId) : null;
        title = taskReminderTitle(task, createAction);
      } else {
        title = snapshot.data.events.find(event => event.id === reminder.target.id)?.title ?? 'Calendar reminder';
      }
      const projected = projectRowReminder(reminder, title, formatPushReminderTime(reminder.fireAt));
      return projected ? [projected] : [];
    });
    // closed tasks are only left out here. pruning still sees them, so a reopened task is not reminded twice
    const closedReminderIds = closedTaskReminderIds(store.listReminders(), store.listTasks());
    const notificationReminders = mergeReminderSources(snapshot.data.reminders, rowReminders, hermesReminders)
      .filter(reminder => !closedReminderIds.has(reminder.id));
    const notificationData = { reminders: notificationReminders };
    // Keep delivery keys for the last good Hermes mirror while polling is
    // stale or disabled, but never send reminders from that unverified view.
    store.prunePushDeliveries(mergeReminderSources(
      snapshot.data.reminders,
      rowReminders,
      retainedHermesReminders,
    ).map(deliveryKey));
    const summary = await deliverDuePushNotifications({
      data: notificationData,
      now: new Date(),
      subscriptions: store.listPushSubscriptions().map(record => record.subscription),
      delivered: new Set(store.listPushDeliveries().map(subscriptionDeliveryKey)),
      send: (subscription, payload) => webPush.sendNotification(subscription, payload, { timeout: PUSH_REQUEST_TIMEOUT_MS }).then(() => undefined),
      markDelivered: store.markPushDelivered,
      deleteSubscription: store.deletePushSubscription,
    });
    if (summary.due > 0) {
      log(summary.failed > 0 ? 'warn' : 'info', 'push tick', { ...summary });
    }
  } catch (error) {
    reportFailure('push tick failed', error);
  } finally {
    pushTickRunning = false;
  }
}
repeat(60_000, () => { void shutdown.track(sendDuePushNotifications()); });
void shutdown.track(sendDuePushNotifications());
if (hermes) {
  repeat(60_000, () => {
    backgroundSync('hermes', () => hermes.poll(), (feed) => feed.state !== 'connected');
  });
}
if (integrations) {
  // Polling keeps inbound sync private and avoids public webhooks.
  const syncIntegrations = () => {
    if (shutdown.started()) return;
    for (const provider of ['google', 'microsoft'] as const) {
      if (store.getConnection(provider)?.state !== 'connected') continue;
      backgroundSync(provider, () => integrations.sync(provider), (result) => result.outcome === 'failed');
    }
  };
  later(5_000, syncIntegrations);
  repeat(15 * 60_000, syncIntegrations);
}
// each service syncs on its own so one provider's outage never delays the other
const syncConnected = () => {
  if (shutdown.started()) return;
  if (connections.connected('todoist')) {
    backgroundSync('todoist', () => todoist.sync(), (result) => result.outcome === 'failed');
  }
  // an approved migration left with unconfirmed creates resumes here, reconciling before any new create
  const pending = migration.status();
  if (pending && !pending.finishedAt) void shutdown.track(migration.run());
  if (connections.connected('linear')) {
    backgroundSync('linear', () => linear.sync(), (result) => result.outcome === 'failed');
  }
};
later(5_000, syncConnected);
repeat(15 * 60_000, syncConnected);
const runBackup = () => {
  if (shutdown.started()) return;
  void shutdown.track(backup.run().then(result => {
    if (result.ok) log('info', 'sqlite backup finished', { retained: result.retained });
    else log('warn', 'sqlite backup skipped', { reason: result.reason });
  }));
};
later(60_000, runBackup);
repeat(24 * 60 * 60_000, runBackup);
// a failed rollback closes the connection. exit so the restart policy brings up a clean one
repeat(5_000, () => {
  if (shutdown.started() || store.ping()) return;
  log('error', 'database connection lost, shutting down');
  void shutdown.shutdown();
});
shutdown.install();
