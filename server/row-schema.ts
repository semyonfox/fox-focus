import type { DatabaseSync } from 'node:sqlite';
import { rollbackOpenTransaction } from './db-perf.ts';

// added in schema 12 for in-process agent requests; nullable or defaulted so old rows stay valid
const JOB_EXTRA_COLUMNS = [
  { name: 'assistant', definition: "TEXT NOT NULL DEFAULT 'hermes' CHECK(assistant IN ('hermes', 'fox'))" },
  { name: 'prompt_json', definition: 'TEXT CHECK(prompt_json IS NULL OR json_valid(prompt_json))' },
  { name: 'result_kind', definition: "TEXT CHECK(result_kind IS NULL OR result_kind IN ('complete', 'failed'))" },
  { name: 'result_note', definition: 'TEXT CHECK(result_note IS NULL OR length(result_note) BETWEEN 1 AND 500)' },
  { name: 'snoozed_until', definition: 'TEXT' },
  { name: 'snoozed_at', definition: 'TEXT' },
  { name: 'attention_at', definition: 'TEXT' },
] as const;

function addMissingJobColumns(db: DatabaseSync): void {
  const existing = new Set((db.prepare('PRAGMA table_info(jobs)').all() as Record<string, unknown>[])
    .map(column => column.name));
  for (const column of JOB_EXTRA_COLUMNS) {
    if (!existing.has(column.name)) db.exec(`ALTER TABLE jobs ADD COLUMN ${column.name} ${column.definition}`);
  }
}

export function ensureSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      version INTEGER NOT NULL CHECK(version >= 1),
      binding_kind TEXT NOT NULL CHECK(binding_kind IN ('legacy', 'pending', 'google', 'todoist')),
      account_id TEXT,
      list_id TEXT,
      external_id TEXT,
      create_action_id TEXT,
      legacy_source_json TEXT CHECK(legacy_source_json IS NULL OR json_valid(legacy_source_json)),
      title TEXT,
      notes TEXT,
      status TEXT CHECK(status IS NULL OR status IN ('open', 'completed')),
      completed_at TEXT,
      do_on TEXT,
      parent_id TEXT,
      position TEXT,
      source_url TEXT,
      etag TEXT,
      observed_at TEXT,
      completion_writable INTEGER NOT NULL DEFAULT 0 CHECK(completion_writable IN (0, 1)),
      unavailable_at TEXT,
      intent_version INTEGER NOT NULL DEFAULT 0 CHECK(intent_version >= 0),
      origin_inbox_id TEXT REFERENCES inbox_items(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK(
        (binding_kind='legacy' AND legacy_source_json IS NOT NULL AND account_id IS NULL AND list_id IS NULL AND external_id IS NULL AND create_action_id IS NULL) OR
        (binding_kind='pending' AND legacy_source_json IS NULL AND account_id IS NOT NULL AND list_id IS NOT NULL AND external_id IS NULL AND create_action_id IS NOT NULL AND observed_at IS NULL) OR
        (binding_kind IN ('google', 'todoist') AND legacy_source_json IS NULL AND account_id IS NOT NULL AND list_id IS NOT NULL AND external_id IS NOT NULL AND create_action_id IS NULL AND observed_at IS NOT NULL)
      ),
      CHECK((observed_at IS NULL AND title IS NULL AND status IS NULL) OR
        (observed_at IS NOT NULL AND title IS NOT NULL AND status IS NOT NULL)),
      CHECK(do_on IS NULL OR (length(do_on)=10 AND substr(do_on,5,1)='-' AND substr(do_on,8,1)='-'))
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS tasks_google_identity
      ON tasks(account_id, list_id, external_id) WHERE binding_kind='google';
    CREATE UNIQUE INDEX IF NOT EXISTS tasks_todoist_identity
      ON tasks(account_id, external_id) WHERE binding_kind='todoist';

    CREATE TABLE IF NOT EXISTS task_plans (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      version INTEGER NOT NULL CHECK(version >= 1),
      priority TEXT NOT NULL CHECK(priority IN ('low', 'medium', 'high')),
      waiting INTEGER NOT NULL CHECK(waiting IN (0, 1)),
      deadline_on TEXT,
      planned_on TEXT,
      planned_at TEXT,
      estimate_minutes INTEGER CHECK(estimate_minutes IS NULL OR estimate_minutes BETWEEN 1 AND 1440),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK(NOT(planned_on IS NOT NULL AND planned_at IS NOT NULL))
    ) STRICT;

    CREATE TABLE IF NOT EXISTS inbox_items (
      id TEXT PRIMARY KEY,
      version INTEGER NOT NULL CHECK(version >= 1),
      source_kind TEXT NOT NULL CHECK(source_kind IN ('email', 'hermes', 'capture')),
      account_id TEXT,
      message_id TEXT,
      thread_id TEXT,
      source_reference TEXT,
      title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 500),
      summary TEXT NOT NULL CHECK(length(summary) <= 10000),
      state TEXT NOT NULL CHECK(state IN ('open', 'waiting', 'resolved')),
      outcome TEXT CHECK(outcome IS NULL OR outcome IN ('sent', 'task', 'dismissed', 'noise', 'read')),
      task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
      current_draft_id TEXT,
      likely_noise INTEGER NOT NULL DEFAULT 0 CHECK(likely_noise IN (0, 1)),
      snoozed_until TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK(
        (source_kind='email' AND account_id IS NOT NULL AND message_id IS NOT NULL AND thread_id IS NOT NULL AND source_reference IS NULL) OR
        (source_kind IN ('hermes', 'capture') AND account_id IS NULL AND message_id IS NULL AND thread_id IS NULL AND source_reference IS NOT NULL)
      ),
      CHECK((state='resolved' AND outcome IS NOT NULL) OR (state<>'resolved' AND outcome IS NULL))
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS inbox_email_identity
      ON inbox_items(account_id, message_id) WHERE source_kind='email';
    CREATE UNIQUE INDEX IF NOT EXISTS inbox_reference_identity
      ON inbox_items(source_kind, source_reference) WHERE source_kind<>'email';

    CREATE TABLE IF NOT EXISTS reply_drafts (
      id TEXT PRIMARY KEY,
      inbox_id TEXT NOT NULL REFERENCES inbox_items(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL CHECK(revision >= 1),
      author TEXT NOT NULL CHECK(author IN ('owner', 'hermes')),
      reply_json TEXT NOT NULL CHECK(json_valid(reply_json)),
      created_at TEXT NOT NULL,
      UNIQUE(inbox_id, revision)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS actions (
      id TEXT PRIMARY KEY,
      version INTEGER NOT NULL CHECK(version >= 1),
      kind TEXT NOT NULL CHECK(kind IN ('task-create', 'task-status', 'email-send', 'task-migration')),
      task_id TEXT REFERENCES tasks(id) ON DELETE RESTRICT,
      inbox_id TEXT REFERENCES inbox_items(id) ON DELETE RESTRICT,
      operation_key TEXT NOT NULL UNIQUE,
      request_hash TEXT NOT NULL,
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
      approval_json TEXT NOT NULL CHECK(json_valid(approval_json)),
      state TEXT NOT NULL CHECK(state IN ('queued', 'running', 'succeeded', 'failed', 'conflict', 'unknown', 'superseded', 'cancelled')),
      attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count >= 0),
      next_attempt_at TEXT,
      claim_id TEXT,
      lease_until TEXT,
      receipt_json TEXT CHECK(receipt_json IS NULL OR json_valid(receipt_json)),
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK((claim_id IS NULL AND lease_until IS NULL) OR (claim_id IS NOT NULL AND lease_until IS NOT NULL))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS actions_ready ON actions(state, next_attempt_at, created_at);
    CREATE INDEX IF NOT EXISTS actions_task_intent ON actions(task_id, kind, created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS actions_one_unsettled_send_per_inbox
      ON actions(inbox_id)
      WHERE kind='email-send' AND state IN ('queued', 'running', 'unknown');

    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      version INTEGER NOT NULL CHECK(version >= 1),
      title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 200),
      instruction TEXT NOT NULL CHECK(length(instruction) BETWEEN 1 AND 2000),
      task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
      inbox_id TEXT REFERENCES inbox_items(id) ON DELETE SET NULL,
      state TEXT NOT NULL CHECK(state IN ('queued', 'working', 'needs_you', 'review', 'settled')),
      outcome TEXT CHECK(outcome IS NULL OR outcome IN ('accepted', 'dropped')),
      question TEXT CHECK(question IS NULL OR length(question) BETWEEN 1 AND 280),
      claim_id TEXT,
      lease_until TEXT,
      ${JOB_EXTRA_COLUMNS.map(column => `${column.name} ${column.definition},`).join('\n      ')}
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK((state='settled' AND outcome IS NOT NULL) OR (state<>'settled' AND outcome IS NULL)),
      CHECK((state='needs_you' AND question IS NOT NULL) OR (state<>'needs_you' AND question IS NULL)),
      CHECK((claim_id IS NULL AND lease_until IS NULL) OR (claim_id IS NOT NULL AND lease_until IS NOT NULL))
    ) STRICT;

    CREATE TABLE IF NOT EXISTS job_updates (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      author TEXT NOT NULL CHECK(author IN ('hermes', 'owner')),
      kind TEXT NOT NULL CHECK(kind IN ('progress', 'question', 'answer', 'result', 'sent_back', 'settled')),
      text TEXT NOT NULL CHECK(length(text) BETWEEN 1 AND 280),
      url TEXT,
      at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS job_updates_job ON job_updates(job_id, seq);

    CREATE TABLE IF NOT EXISTS job_messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
      content_json TEXT NOT NULL CHECK(json_valid(content_json) AND json_type(content_json)='array'),
      usage_json TEXT CHECK(usage_json IS NULL OR json_valid(usage_json)),
      model TEXT,
      at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS job_messages_job ON job_messages(job_id, seq);

    CREATE TABLE IF NOT EXISTS reminders (
      id TEXT PRIMARY KEY,
      version INTEGER NOT NULL CHECK(version >= 1),
      target_kind TEXT NOT NULL CHECK(target_kind IN ('task', 'local-event')),
      target_id TEXT NOT NULL,
      fire_at TEXT,
      state TEXT NOT NULL CHECK(state IN ('scheduled', 'fired', 'cancelled')),
      legacy_json TEXT CHECK(legacy_json IS NULL OR json_valid(legacy_json)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK(fire_at IS NOT NULL OR legacy_json IS NOT NULL)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS reminders_due ON reminders(state, fire_at);

    CREATE TABLE IF NOT EXISTS briefings (
      day TEXT PRIMARY KEY CHECK(length(day)=10 AND substr(day,5,1)='-' AND substr(day,8,1)='-' AND date(day)=day),
      version INTEGER NOT NULL CHECK(version >= 1),
      entries_json TEXT NOT NULL CHECK(json_valid(entries_json) AND json_type(entries_json)='array'),
      expires_at TEXT NOT NULL CHECK(substr(expires_at,-1)='Z'),
      created_at TEXT NOT NULL CHECK(substr(created_at,-1)='Z'),
      updated_at TEXT NOT NULL CHECK(substr(updated_at,-1)='Z')
    ) STRICT;

    CREATE TABLE IF NOT EXISTS changes (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      actor TEXT NOT NULL CHECK(actor IN ('owner', 'hermes', 'provider', 'system')),
      mutation_key TEXT NOT NULL UNIQUE,
      mutation_hash TEXT NOT NULL,
      entity_kind TEXT NOT NULL CHECK(entity_kind IN ('task', 'task-plan', 'calendar', 'inbox', 'draft', 'action', 'job', 'reminder', 'briefing')),
      entity_id TEXT NOT NULL,
      entity_version INTEGER NOT NULL CHECK(entity_version >= 0),
      operation TEXT NOT NULL CHECK(operation IN ('upsert', 'transition', 'remove')),
      snapshot_json TEXT CHECK(snapshot_json IS NULL OR json_valid(snapshot_json)),
      details_json TEXT CHECK(details_json IS NULL OR json_valid(details_json)),
      at TEXT NOT NULL,
      CHECK((operation='remove' AND snapshot_json IS NULL) OR (operation<>'remove' AND snapshot_json IS NOT NULL))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS changes_entity ON changes(entity_kind, entity_id, seq);

    CREATE TABLE IF NOT EXISTS sync_state (
      scope_key TEXT PRIMARY KEY,
      provider TEXT NOT NULL CHECK(provider IN ('google', 'microsoft')),
      resource_kind TEXT NOT NULL CHECK(resource_kind IN ('task-list', 'calendar')),
      account_id TEXT NOT NULL,
      container_id TEXT NOT NULL,
      container_name TEXT NOT NULL,
      connection_generation TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('fresh', 'failed')),
      successful_fetch_at TEXT,
      coverage_from TEXT,
      coverage_to TEXT,
      error TEXT,
      updated_at TEXT NOT NULL,
      UNIQUE(provider, resource_kind, account_id, container_id)
    ) STRICT;

    CREATE TRIGGER IF NOT EXISTS changes_immutable_update BEFORE UPDATE ON changes
    BEGIN SELECT RAISE(ABORT, 'changes are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS changes_immutable_delete BEFORE DELETE ON changes
    BEGIN SELECT RAISE(ABORT, 'changes are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS reply_drafts_immutable_update BEFORE UPDATE ON reply_drafts
    BEGIN SELECT RAISE(ABORT, 'draft revisions are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS reply_drafts_immutable_delete BEFORE DELETE ON reply_drafts
    BEGIN SELECT RAISE(ABORT, 'draft revisions are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS job_updates_immutable_update BEFORE UPDATE ON job_updates
    BEGIN SELECT RAISE(ABORT, 'job updates are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS job_updates_immutable_delete BEFORE DELETE ON job_updates
    BEGIN SELECT RAISE(ABORT, 'job updates are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS job_messages_immutable_update BEFORE UPDATE ON job_messages
    BEGIN SELECT RAISE(ABORT, 'job messages are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS action_payload_immutable BEFORE UPDATE OF kind, task_id, inbox_id, operation_key, request_hash, payload_json, approval_json ON actions
    WHEN OLD.kind<>NEW.kind OR OLD.task_id IS NOT NEW.task_id OR OLD.inbox_id IS NOT NEW.inbox_id OR
      OLD.operation_key<>NEW.operation_key OR OLD.request_hash<>NEW.request_hash OR
      OLD.payload_json<>NEW.payload_json OR OLD.approval_json<>NEW.approval_json
    BEGIN SELECT RAISE(ABORT, 'action payloads are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS task_create_action_transition BEFORE UPDATE OF state ON actions
    WHEN OLD.kind IN ('task-create', 'task-migration') AND OLD.state<>NEW.state AND NOT (
      (OLD.state='queued' AND NEW.state IN ('running', 'conflict')) OR
      (OLD.state='failed' AND NEW.state IN ('running', 'conflict', 'superseded')) OR
      (OLD.state='unknown' AND NEW.state IN ('running', 'conflict', 'succeeded')) OR
      (OLD.state='running' AND NEW.state IN ('unknown', 'conflict', 'succeeded', 'failed')) OR
      (OLD.state='conflict' AND NEW.state='superseded')
    )
    BEGIN SELECT RAISE(ABORT, 'illegal task create action transition'); END;
    CREATE TRIGGER IF NOT EXISTS briefings_versioned_update BEFORE UPDATE ON briefings
    WHEN NEW.day<>OLD.day OR NEW.version<>OLD.version+1 OR NEW.created_at<>OLD.created_at
    BEGIN SELECT RAISE(ABORT, 'briefings require a new version'); END;
    CREATE TRIGGER IF NOT EXISTS briefings_history_retained BEFORE DELETE ON briefings
    BEGIN SELECT RAISE(ABORT, 'briefing history is retained'); END;
  `);
  addMissingJobColumns(db);
  allowTodoistBinding(db);
}

// a CHECK can only widen through a table rebuild. Foreign keys stay off for the copy
// because dropping the old tasks table would otherwise cascade into task_plans
function allowTodoistBinding(db: DatabaseSync): void {
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='tasks'").get() as Record<string, unknown> | undefined;
  const sql = typeof table?.sql === 'string' ? table.sql : '';
  if (sql.includes("'todoist'")) return;
  // a table renamed by an earlier rebuild is stored with a quoted name
  let next = sql.replace(/^CREATE TABLE "?tasks"? \(/, 'CREATE TABLE tasks_next (');
  for (const [from, to] of [
    ['CREATE TABLE tasks_next (', 'CREATE TABLE tasks_next ('],
    ["binding_kind IN ('legacy', 'pending', 'google')", "binding_kind IN ('legacy', 'pending', 'google', 'todoist')"],
    ["(binding_kind='google' AND", "(binding_kind IN ('google', 'todoist') AND"],
  ]) {
    if (next.split(from).length !== 2) throw new Error('Unexpected tasks schema. The Todoist binding migration did not run.');
    next = next.replace(from, to);
  }
  const dependents = (db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name='tasks' AND type IN ('index', 'trigger') AND sql IS NOT NULL")
    .all() as Record<string, unknown>[]).flatMap(row => typeof row.sql === 'string' ? [row.sql] : []);
  db.exec('PRAGMA foreign_keys=OFF');
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`${next};
        INSERT INTO tasks_next SELECT * FROM tasks;
        DROP TABLE tasks;
        ALTER TABLE tasks_next RENAME TO tasks;`);
      for (const statement of dependents) db.exec(statement);
      if (db.prepare('PRAGMA foreign_key_check').all().length > 0) throw new Error('The tasks rebuild broke a foreign key');
      db.exec('COMMIT');
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  } finally {
    db.exec('PRAGMA foreign_keys=ON');
  }
}
