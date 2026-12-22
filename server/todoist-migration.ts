import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { dublinDateKey } from '../src/calendar-time.ts';
import { hermesDueOn, isTask } from '../src/model.ts';
import { rollbackOpenTransaction } from './db-perf.ts';
import { reportFailure } from './sentry.ts';
import type { Store } from './store.ts';
import {
  createTodoistProject, createTodoistTask, getActiveTodoistTask, listActiveTodoistTasks, listTodoistProjects, nonceLine,
  type TodoistClient, type TodoistProject,
} from './todoist.ts';

type Source = 'google' | 'fox-focus' | 'hermes';
type SourceTask = { sourceKey: string; source: Source; title: string; notes: string; dueOn: string | null; listName: string };
export type MigrationItem = SourceTask & { projectName: string; createProject: boolean };
type Skipped = { sourceKey: string; source: Source; title: string; reason: string };
export type MigrationPreview = { generatedAt: string; items: MigrationItem[]; skipped: Skipped[]; hash: string };
type ItemState = 'queued' | 'succeeded' | 'failed' | 'unknown';

const normalize = (title: string) => title.trim().replace(/\s+/g, ' ').toLocaleLowerCase();

export function createTodoistMigrationStore(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS todoist_migrations (
      id TEXT PRIMARY KEY,
      approved_at TEXT NOT NULL,
      approval_text TEXT NOT NULL,
      preview_hash TEXT NOT NULL,
      finished_at TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS todoist_migration_items (
      migration_id TEXT NOT NULL REFERENCES todoist_migrations(id),
      position INTEGER NOT NULL,
      source_key TEXT NOT NULL,
      item_json TEXT NOT NULL CHECK(json_valid(item_json)),
      nonce TEXT NOT NULL UNIQUE,
      state TEXT NOT NULL CHECK(state IN ('queued', 'succeeded', 'failed', 'unknown')),
      todoist_id TEXT,
      error TEXT,
      PRIMARY KEY(migration_id, source_key)
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS todoist_migration_item_transition BEFORE UPDATE OF state ON todoist_migration_items
    WHEN OLD.state<>NEW.state AND (OLD.state IN ('succeeded', 'failed') OR (NEW.state='succeeded' AND OLD.state<>'unknown'))
    BEGIN SELECT RAISE(ABORT, 'mark a Todoist create unknown before sending it'); END;
  `);
  return db;
}

// every open task Fox Focus can see outside Todoist. Hermes cards that mirror a Google task are left to the Google copy
function sourceTasks(store: Store, now: Date): SourceTask[] {
  const listNames = new Map(store.listProviderRecords(5_000, 'task').map(record => [`${record.accountId}\0${record.containerId}`, record.containerName]));
  const rows = store.listTasks();
  const tasks: SourceTask[] = [];
  for (const row of rows) {
    if (row.unavailableAt || row.observed?.status === 'completed') continue;
    if (row.binding.kind === 'google' && row.observed) {
      const { accountId, listId, externalId } = row.binding.ref;
      tasks.push({ sourceKey: `google:${accountId}:${externalId}`, source: 'google', title: row.observed.title,
        notes: row.observed.notes ?? '', dueOn: row.observed.doOn, listName: listNames.get(`${accountId}\0${listId}`) ?? 'Google Tasks' });
    }
    if (row.binding.kind === 'legacy' && isTask(row.binding.source) && !row.binding.source.completed &&
      !row.binding.source.externalLinks?.some(link => link.provider === 'google_tasks')) {
      const task = row.binding.source;
      tasks.push({ sourceKey: `fox-focus:${row.id}`, source: 'fox-focus', title: task.title, notes: '', dueOn: task.deadlineDate ?? null, listName: task.area });
    }
  }
  const rowIds = new Set(rows.map(row => row.id));
  for (const task of store.read().data.tasks) {
    if (rowIds.has(task.id) || task.completed || task.externalLinks?.some(link => link.provider === 'google_tasks')) continue;
    tasks.push({ sourceKey: `fox-focus:${task.id}`, source: 'fox-focus', title: task.title, notes: '', dueOn: task.deadlineDate ?? null, listName: task.area });
  }
  const feed = store.withoutMigratedHermesTasks(store.readHermesFeed());
  const today = dublinDateKey(now);
  for (const task of feed.board?.tasks ?? []) {
    if (task.status === 'done' || task.sourceProvider) continue;
    tasks.push({ sourceKey: `hermes:${task.id}`, source: 'hermes', title: task.title, notes: task.parentTitle ? `Part of: ${task.parentTitle}` : '',
      dueOn: hermesDueOn(task.due, today), listName: task.area });
  }
  return tasks.filter(task => task.title.trim());
}

export function planMigration(sources: readonly SourceTask[], projects: readonly TodoistProject[], todoistTitles: ReadonlySet<string>, generatedAt: string): MigrationPreview {
  const items: MigrationItem[] = [];
  const skipped: Skipped[] = [];
  const planned = new Map<string, Source>();
  for (const task of sources) {
    const title = normalize(task.title);
    if (todoistTitles.has(title)) {
      skipped.push({ sourceKey: task.sourceKey, source: task.source, title: task.title, reason: 'Already in Todoist' });
      continue;
    }
    const earlier = planned.get(title);
    if (earlier) {
      skipped.push({ sourceKey: task.sourceKey, source: task.source, title: task.title, reason: `Same title as a ${earlier} task in this batch` });
      continue;
    }
    planned.set(title, task.source);
    const project = projects.find(candidate => normalize(candidate.name) === normalize(task.listName));
    items.push({ ...task, projectName: project?.name ?? task.listName.trim(), createProject: !project });
  }
  const hash = createHash('sha256').update(JSON.stringify([items, skipped.map(entry => entry.sourceKey)])).digest('base64url');
  return { generatedAt, items, skipped, hash };
}

export function approvalText(preview: MigrationPreview): string {
  return preview.items.map(item =>
    `Create "${item.title}" in Todoist project "${item.projectName}"${item.createProject ? ' (new project)' : ''}` +
    `${item.dueOn ? `, due ${item.dueOn}` : ''}${item.notes ? ', with its notes' : ''}. From ${item.source}: ${item.listName}. The original is left as it is.`,
  ).join('\n');
}

export function createTodoistMigration(store: Store, input: {
  token: () => string | null;
  fetch?: typeof fetch;
  now?: () => Date;
  afterRun?: () => void;
}) {
  const db = store.todoistMigrations;
  const now = input.now ?? (() => new Date());
  const client = (): TodoistClient | null => {
    const token = input.token();
    return token ? { token, fetch: input.fetch ?? globalThis.fetch, signal: AbortSignal.timeout(120_000) } : null;
  };
  let running: Promise<void> | null = null;

  async function preview(): Promise<MigrationPreview | string> {
    const api = client();
    if (!api) return 'Connect Todoist first.';
    const [projects, active] = await Promise.all([listTodoistProjects(api), listActiveTodoistTasks(api)]);
    if (!projects.ok || !active.ok) return 'Todoist could not be read. Nothing was changed.';
    return planMigration(sourceTasks(store, now()), projects.value, new Set(active.value.map(task => normalize(task.content))), now().toISOString());
  }

  function status() {
    const migration = db.prepare('SELECT * FROM todoist_migrations ORDER BY approved_at DESC LIMIT 1').get() as Record<string, unknown> | undefined;
    if (!migration) return null;
    const items = (db.prepare('SELECT * FROM todoist_migration_items WHERE migration_id=? ORDER BY position').all(String(migration.id)) as Record<string, unknown>[])
      .map(row => ({ ...JSON.parse(String(row.item_json)) as MigrationItem, state: row.state as ItemState, todoistId: row.todoist_id ?? null, error: row.error ?? null }));
    const counts = { total: items.length, queued: 0, succeeded: 0, failed: 0, unknown: 0 };
    for (const item of items) counts[item.state] += 1;
    return {
      id: String(migration.id), approvedAt: String(migration.approved_at), finishedAt: migration.finished_at ?? null,
      running: running !== null, counts, items,
    };
  }

  function setItem(id: string, sourceKey: string, state: ItemState, todoistId: string | null, error: string | null) {
    db.prepare('UPDATE todoist_migration_items SET state=?, todoist_id=?, error=? WHERE migration_id=? AND source_key=?')
      .run(state, todoistId, error, id, sourceKey);
  }

  async function runOnce(): Promise<void> {
    const current = status();
    const api = client();
    if (!current || !api) return;
    const pending = current.items.filter(item => item.state === 'queued' || item.state === 'unknown');
    const projects = await listTodoistProjects(api);
    if (!projects.ok) return;
    const known = [...projects.value];
    const unconfirmed = new Set<string>();
    for (const item of pending) {
      const nonce = String((db.prepare('SELECT nonce FROM todoist_migration_items WHERE migration_id=? AND source_key=?').get(current.id, item.sourceKey) as Record<string, unknown>).nonce);
      let project = known.find(candidate => normalize(candidate.name) === normalize(item.projectName));
      if (!project && item.createProject) {
        // a create that may have landed is found by name on the next run. creating it again now would duplicate it
        if (unconfirmed.has(normalize(item.projectName))) continue;
        const created = await createTodoistProject(api, item.projectName);
        if (!created.ok) {
          if (created.status === 400 || created.failure === 'unauthorized' || created.failure === 'not-found') {
            setItem(current.id, item.sourceKey, 'failed', null, `Project "${item.projectName}" could not be created`);
            continue;
          }
          setItem(current.id, item.sourceKey, 'queued', null, `Project "${item.projectName}" was not confirmed yet and will be retried`);
          if (created.failure === 'rate-limited' || created.failure === 'network-error') return;
          unconfirmed.add(normalize(item.projectName));
          continue;
        }
        project = created.value;
        known.push(project);
      }
      if (!project) { setItem(current.id, item.sourceKey, 'failed', null, `Project "${item.projectName}" is missing`); continue; }
      if (item.state === 'unknown') {
        const existing = await listActiveTodoistTasks(api, project.id);
        if (!existing.ok) return;
        const found = existing.value.find(task => task.description.includes(nonceLine(nonce)));
        if (found) { setItem(current.id, item.sourceKey, 'succeeded', found.id, null); continue; }
      }
      const description = [item.notes, nonceLine(nonce)].filter(Boolean).join('\n\n');
      setItem(current.id, item.sourceKey, 'unknown', null, 'Todoist has not confirmed the create yet');
      const created = await createTodoistTask(api, { content: item.title, description, projectId: project.id, dueOn: item.dueOn });
      if (!created.ok) {
        // a refused request never reached Todoist. Anything else might have, so it is reconciled before a retry
        if (created.failure === 'unauthorized' || created.failure === 'rate-limited') {
          setItem(current.id, item.sourceKey, 'queued', null, null);
          return;
        }
        const refused = created.status === 400 || created.failure === 'not-found';
        setItem(current.id, item.sourceKey, refused ? 'failed' : 'unknown', null, refused ? 'Todoist refused the task' : 'Todoist did not confirm the create');
        continue;
      }
      const readback = await getActiveTodoistTask(api, created.value.id);
      const confirmed = readback.ok && readback.value?.content === item.title && readback.value.description.includes(nonceLine(nonce));
      setItem(current.id, item.sourceKey, confirmed ? 'succeeded' : 'unknown', created.value.id, confirmed ? null : 'Readback did not match yet');
    }
    const after = status();
    if (after && after.counts.queued === 0 && after.counts.unknown === 0) {
      db.prepare('UPDATE todoist_migrations SET finished_at=? WHERE id=? AND finished_at IS NULL').run(now().toISOString(), current.id);
    }
  }

  function run(): Promise<void> {
    running ??= runOnce().catch(error => reportFailure('Todoist migration failed', error)).finally(() => { running = null; input.afterRun?.(); });
    return running;
  }

  // approval only counts for the exact preview the owner saw, so it is rebuilt and compared before anything is stored
  async function approve(hash: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const open = status();
    if (open && !open.finishedAt) return { ok: false, error: 'A migration is still running. Let it finish first.' };
    const current = await preview();
    if (typeof current === 'string') return { ok: false, error: current };
    if (current.hash !== hash) return { ok: false, error: 'Tasks changed since the preview. Preview again before approving.' };
    if (!current.items.length) return { ok: false, error: 'Nothing to migrate.' };
    const id = randomUUID();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('INSERT INTO todoist_migrations (id, approved_at, approval_text, preview_hash) VALUES (?, ?, ?, ?)')
        .run(id, now().toISOString(), approvalText(current), hash);
      const insert = db.prepare(`INSERT INTO todoist_migration_items (migration_id, position, source_key, item_json, nonce, state)
        VALUES (?, ?, ?, ?, ?, 'queued')`);
      current.items.forEach((item, index) => insert.run(id, index, item.sourceKey, JSON.stringify(item), randomUUID()));
      db.exec('COMMIT');
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
    void run();
    return { ok: true };
  }

  const routes = new Hono();
  routes.get('/', (c) => c.json({ migration: status() }));
  routes.post('/preview', async (c) => {
    const result = await preview();
    return typeof result === 'string' ? c.json({ error: result }, 409) : c.json({ preview: result, approvalText: approvalText(result) });
  });
  routes.post('/approve', async (c) => {
    if (!c.req.header('Content-Type')?.startsWith('application/json')) return c.json({ error: 'Expected application/json' }, 415);
    let body: unknown;
    try { body = await c.req.json(); } catch { return c.json({ error: 'Invalid JSON' }, 400); }
    const hash = typeof body === 'object' && body !== null && 'hash' in body && typeof body.hash === 'string' ? body.hash : '';
    const result = await approve(hash);
    return result.ok ? c.json({ migration: status() }, 202) : c.json({ error: result.error }, 409);
  });
  routes.post('/retry', (c) => { void run(); return c.json({ migration: status() }, 202); });

  return { preview, approve, status, run, routes };
}

export type TodoistMigration = ReturnType<typeof createTodoistMigration>;
