import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { createApp } from './app.ts';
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
import { adoptedTaskIdForHermes } from './task-management.ts';
import { createTaskStatusActionWorker } from './action-worker.ts';
import Anthropic from '@anthropic-ai/sdk';
import { createAgentWorker, type AgentWorker } from './agent-worker.ts';
import * as Sentry from '@sentry/node';
import { errorFields, log } from './log.ts';

const PUSH_REQUEST_TIMEOUT_MS = 10_000;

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
const store = openStore(join(dataDir, 'focus.sqlite'));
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
const todoist = createTodoistService(store.todoist, { token: () => apiKeys.token('todoist') });
const linear = createLinearService(store.linear, { token: () => apiKeys.token('linear') });
const connections = createConnections(apiKeys, { todoist, linear });
const migration = createTodoistMigration(store, { token: () => apiKeys.token('todoist'), afterRun: () => { void todoist.sync(); } });
connections.routes.route('/todoist/migration', migration.routes);
const actionWorker = createTaskStatusActionWorker(store, {
  updateTodoistTaskCompletion: todoist.updateTodoistTaskCompletion,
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
const app = createApp(store, password, hermes, integrations, {
  pushPublicKey: vapid.publicKey,
  taskStatusToken,
  emailSendEnabled,
  connections,
  actionWorker,
  agentWorker,
  mcpToken,
});
actionWorker.start();
agentWorker?.start();
// Establish a current or explicitly stale mirror before the first reminder
// tick, so persisted rows from a previous run can never fire unchecked.
// ADR-0003
if (hermes) await hermes.poll();
// vite content-hashes every file under /assets, so a name never changes meaning
app.get('/assets/*', serveStatic({
  root: './dist',
  onFound: (_path, c) => { c.header('Cache-Control', 'public, max-age=31536000, immutable'); },
}));
app.get('/favicon.svg', serveStatic({ path: './dist/favicon.svg' }));
// both files come from public/ via the vite build; read once so a missing file is a clean 404
function readDistFile(name: string): string | null {
  try { return readFileSync(join('./dist', name), 'utf8'); } catch { return null; }
}
const serviceWorkerSource = readDistFile('sw.js');
const manifestSource = readDistFile('manifest.webmanifest');
app.get('/sw.js', (c) => serviceWorkerSource === null
  ? c.notFound()
  : c.body(serviceWorkerSource, 200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Service-Worker-Allowed': '/',
    }));
app.get('/manifest.webmanifest', (c) => manifestSource === null
  ? c.notFound()
  : c.body(manifestSource, 200, { 'Content-Type': 'application/manifest+json', 'Cache-Control': 'no-cache' }));
app.get('/', (c, next) => { c.header('Cache-Control', 'no-store'); return serveStatic({ path: './dist/index.html' })(c, next); });
const port = Number(process.env.PORT ?? 8789);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
const server = serve({ fetch: app.fetch, port, hostname: '0.0.0.0' }, () => log('info', 'Fox Focus listening', {
  port,
  release: process.env.SENTRY_RELEASE,
  sentry: Boolean(Sentry.getClient()),
  agent: Boolean(agentWorker),
  mcp: Boolean(mcpToken),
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
        const legacyTitle = task?.binding.kind === 'legacy' ? task.binding.source.title : null;
        title = task?.observed?.title ??
          (createAction?.payload.kind === 'task-create' ? createAction.payload.title : null) ??
          (typeof legacyTitle === 'string' ? legacyTitle : null) ??
          'Task reminder';
      } else {
        title = snapshot.data.events.find(event => event.id === reminder.target.id)?.title ?? 'Calendar reminder';
      }
      const projected = projectRowReminder(reminder, title, formatPushReminderTime(reminder.fireAt));
      return projected ? [projected] : [];
    });
    const notificationReminders = mergeReminderSources(snapshot.data.reminders, rowReminders, hermesReminders);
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
    Sentry.captureException(error);
    log('error', 'push tick failed', errorFields(error));
  } finally {
    pushTickRunning = false;
  }
}
const pushTimer = setInterval(() => { void sendDuePushNotifications(); }, 60_000);
pushTimer.unref();
void sendDuePushNotifications();
let hermesTimer: NodeJS.Timeout | undefined;
if (hermes) {
  hermesTimer = setInterval(() => { void hermes.poll(); }, 60_000);
  hermesTimer.unref();
}
if (integrations) {
  // Polling keeps inbound sync private and avoids public webhooks.
  const initialSync = setTimeout(() => { void integrations.syncConnected(); }, 5_000);
  initialSync.unref();
  const syncTimer = setInterval(() => { void integrations.syncConnected(); }, 15 * 60_000);
  syncTimer.unref();
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => clearInterval(syncTimer));
  }
}
// each service syncs on its own so one provider's outage never delays the other
const syncConnected = () => {
  if (connections.connected('todoist')) void todoist.sync();
  // an approved migration left with unconfirmed creates resumes here, reconciling before any new create
  const pending = migration.status();
  if (pending && !pending.finishedAt) void migration.run();
  if (connections.connected('linear')) void linear.sync();
};
setTimeout(syncConnected, 5_000).unref();
const apiTimer = setInterval(syncConnected, 15 * 60_000);
apiTimer.unref();
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  clearInterval(apiTimer);
  clearInterval(pushTimer);
  actionWorker.stop();
  agentWorker?.stop();
  if (hermesTimer) clearInterval(hermesTimer);
  server.close(() => { store.close(); process.exit(0); });
});
