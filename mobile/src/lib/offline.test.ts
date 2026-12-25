import assert from "node:assert/strict";
import { test } from "node:test";
import type { ImportedRecord } from "@shared/integration-model";
import type { TaskPlanRow, TaskRow } from "@shared/row-model";
import { boardsFor } from "./board-view";
import { createRefreshGate } from "./refresh-gate";
import { isIdempotentGet, nextGetAttempt } from "./retry";
import { cacheKey, parseSnapshot, serializeSnapshot } from "./snapshot";
import type { Rows } from "./api";

const today = "2026-12-11";
const secret = "s3cret-password";

function task(overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    id: "t1",
    version: 1,
    binding: { kind: "todoist", ref: { accountId: "acct", listId: "personal-list", externalId: "ext" } },
    observed: {
      title: "Buy milk",
      notes: null,
      status: "open",
      completedAt: null,
      doOn: "2026-12-01",
      parentId: null,
      position: null,
      sourceUrl: null,
      etag: null,
      observedAt: "2026-12-01T00:00:00.000Z",
      completionWritable: true,
    },
    unavailableAt: null,
    intentVersion: 1,
    originInboxId: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function plan(overrides: Partial<TaskPlanRow> = {}): TaskPlanRow {
  return {
    taskId: "t1",
    version: 1,
    priority: "high",
    waiting: false,
    deadlineOn: "2026-12-10",
    plannedOn: null,
    plannedAt: null,
    estimateMinutes: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function record(overrides: Partial<ImportedRecord> = {}): ImportedRecord {
  return {
    id: 1,
    provider: "todoist",
    connectionId: null,
    kind: "task",
    containerId: "project",
    containerName: "Personal",
    externalId: "ext",
    title: "Buy milk",
    status: "open",
    startsAt: null,
    endsAt: null,
    startsOn: null,
    endsOn: null,
    dueOn: "2026-12-01",
    allDay: false,
    adoptedTaskId: null,
    sectionName: "Errands",
    ...overrides,
  };
}

function rows(overrides: Partial<Rows> = {}): Rows {
  return {
    inbox: [], questions: [], drafts: [], jobs: [], jobUpdates: [], actions: [], reminders: [], briefings: [],
    capabilities: { emailSendEnabled: false, assistants: [] },
    tasks: [task()],
    taskPlans: [plan()],
    destinations: [],
    listNames: { "personal-list": "Personal" },
    failedScopes: [],
    taskRecords: [],
    ...overrides,
  };
}

test("snapshot round-trip drops secrets and rejects a different server", () => {
  const key = cacheKey({ baseUrl: "https://fox.example/", username: "semyon" });
  assert.equal(key, cacheKey({ baseUrl: "https://fox.example", username: "semyon" }));
  assert.notEqual(key, cacheKey({ baseUrl: "https://fox.example", username: "other" }));
  const raw = serializeSnapshot({
    cacheKey: key,
    savedAt: "2026-12-11T08:00:00.000Z",
    rows: { ...rows(), tasks: [{ ...task(), password: secret }] },
    calendar: { events: [], legacyTasks: [], records: [], failed: false, password: secret },
  });
  assert.equal(raw.includes(secret), false);
  assert.equal(raw.includes("semyon"), false);
  const parsed = parseSnapshot(raw, key);
  if (parsed === null) throw new Error("snapshot rejected");
  assert.equal(parsed.savedAt, "2026-12-11T08:00:00.000Z");
  assert.equal(parsed.rows.tasks[0]?.observed?.title, "Buy milk");
  assert.equal(parsed.rows.tasks[0]?.binding.kind, "todoist");
  assert.equal("password" in parsed.rows.tasks[0], false);
  assert.equal(parseSnapshot(raw, cacheKey({ baseUrl: "https://other.example", username: "semyon" })), null);
  assert.equal(parseSnapshot("{", key), null);
  assert.equal(parseSnapshot(JSON.stringify({ version: 2, cacheKey: key, savedAt: "2026-12-11T08:00:00.000Z", rows: rows(), calendar: {} }), key), null);
});

test("retries idempotent GET failures and leaves writes alone", () => {
  assert.equal(isIdempotentGet(undefined, false), true);
  assert.equal(isIdempotentGet("POST", false), false);
  assert.equal(isIdempotentGet("GET", true), false);
  const steady = () => 0;
  const again = nextGetAttempt({ method: "GET", hasBody: false, attempt: 1, kind: "http", status: 503, random: steady });
  assert.deepEqual(again, { retry: true, delayMs: 200 });
  assert.deepEqual(nextGetAttempt({ method: "POST", hasBody: true, attempt: 1, kind: "http", status: 503, random: steady }), { retry: false });
  assert.deepEqual(nextGetAttempt({ method: "GET", hasBody: false, attempt: 1, kind: "http", status: 401, random: steady }), { retry: false });
  assert.deepEqual(nextGetAttempt({ method: "GET", hasBody: false, attempt: 1, kind: "http", status: 400, random: steady }), { retry: false });
  assert.equal(nextGetAttempt({ method: "GET", hasBody: false, attempt: 1, kind: "timeout", random: steady }).retry, true);
  assert.equal(nextGetAttempt({ method: "GET", hasBody: false, attempt: 2, kind: "timeout", random: steady }).retry, false);
  assert.equal(nextGetAttempt({ method: "GET", hasBody: false, attempt: 3, kind: "network", random: steady }).retry, false);
  assert.equal(nextGetAttempt({ method: "HEAD", hasBody: false, attempt: 1, kind: "network", random: steady }).retry, true);
  assert.equal(nextGetAttempt({ method: "GET", hasBody: false, attempt: 1, kind: "aborted", random: steady }).retry, false);
});

test("concurrent refreshes share one run and play the latest follow-up once", async () => {
  const gate = createRefreshGate();
  let active = 0;
  let maxActive = 0;
  let runs = 0;
  const job = () => new Promise<void>(resolve => {
    runs += 1;
    active += 1;
    maxActive = Math.max(maxActive, active);
    setTimeout(() => {
      active -= 1;
      resolve();
    }, 30);
  });
  await Promise.all([gate.run(job), gate.run(job), gate.run(job)]);
  assert.equal(maxActive, 1);
  assert.equal(runs, 2);
});

test("boards keep source, priority and overdue cues and switch with the query", () => {
  const openTask = task();
  const doneTask = task({
    id: "t2",
    binding: { kind: "google", ref: { accountId: "acct", listId: "work-list", externalId: "g1" } },
    observed: {
      title: "Invoice",
      notes: null,
      status: "completed",
      completedAt: "2026-12-02T00:00:00.000Z",
      doOn: null,
      parentId: null,
      position: null,
      sourceUrl: null,
      etag: null,
      observedAt: "2026-12-02T00:00:00.000Z",
      completionWritable: true,
    },
  });
  const data = rows({
    tasks: [openTask, doneTask],
    taskPlans: [plan(), plan({ taskId: "t2", priority: "low", deadlineOn: null })],
    listNames: { "personal-list": "Personal", "work-list": "Work" },
  });
  const records = [
    record(),
    record({
      id: 2,
      provider: "linear",
      externalId: "FOX-3",
      title: "Fix login",
      containerName: "Fox Focus",
      sectionName: "In Progress",
      dueOn: "2026-12-01",
      sourceUrl: "https://linear.app/fox/issue/FOX-3",
    }),
  ];
  const open = boardsFor(data, records, "", "open", today);
  const milk = open.find(board => board.source === "Todoist")?.columns.flatMap(column => column.cards).find(card => card.title === "Buy milk");
  if (!milk) throw new Error("missing Buy milk");
  assert.equal(milk.overdue, true);
  assert.match(milk.detail, /Todoist/);
  assert.match(milk.detail, /High/);
  assert.match(milk.detail, /Overdue/);
  assert.equal(open.some(board => board.columns.some(column => column.cards.some(card => card.title === "Invoice"))), false);
  const linear = open.find(board => board.source === "Linear")?.columns[0]?.cards[0];
  assert.equal(linear?.title, "Fix login");
  assert.equal(linear?.overdue, true);
  assert.match(linear?.detail ?? "", /Linear/);
  assert.equal(boardsFor(data, records, "nope", "open", today).length, 0);
  const done = boardsFor(data, records, "", "done", today);
  assert.equal(done.some(board => board.columns.some(column => column.cards.some(card => card.title === "Invoice"))), true);
  assert.equal(done.some(board => board.columns.some(column => column.cards.some(card => card.title === "Buy milk"))), false);
});
