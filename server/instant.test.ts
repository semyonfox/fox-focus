import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import { isIsoInstant } from "../src/model.ts";
import { parseWorkRows } from "../src/inbox-client.ts";
import { parseTaskRows } from "../src/row-client.ts";
import { isUtcInstant } from "../src/row-model.ts";

const legacyPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function legacyIsoInstant(value: unknown): boolean {
  if (typeof value !== "string" || !legacyPattern.test(value) || !Number.isFinite(Date.parse(value))) return false;
  const [, year, month, day] = value.match(/^(\d{4})-(\d{2})-(\d{2})T/) ?? [];
  if (!year || !month || !day) return false;
  const calendarDate = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  return calendarDate.getUTCFullYear() === Number(year) &&
    calendarDate.getUTCMonth() === Number(month) - 1 &&
    calendarDate.getUTCDate() === Number(day);
}

function legacyUtcInstant(value: unknown): boolean {
  return typeof value === "string" && value.endsWith("Z") && legacyIsoInstant(value);
}

test("fast ISO instants match the Date.parse and Date.UTC check", () => {
  const years = [0, 99, 100, 1900, 1996, 2000, 2024, 2026, 9999];
  const months = [0, 1, 2, 4, 6, 11, 12, 13];
  const days = [0, 1, 28, 29, 30, 31, 32];
  const times = ["00:00:00", "23:59:59", "24:00:00", "24:00:01", "24:01:00", "25:00:00", "12:60:00", "12:00:60"];
  const fractions = ["", ".0", ".00", ".000", ".001", ".5", ".999", ".1234"];
  const zones = ["Z", "z", "+00:00", "-05:30", "+23:59", "+24:00", "+00:60", "+14:00"];
  const pad = (value: number) => String(value).padStart(2, "0");
  for (const year of years) {
    for (const month of months) {
      for (const day of days) {
        for (const time of times) {
          for (const fraction of fractions) {
            for (const zone of zones) {
              const sample = `${String(year).padStart(4, "0")}-${pad(month)}-${pad(day)}T${time}${fraction}${zone}`;
              assert.equal(isIsoInstant(sample), legacyIsoInstant(sample), sample);
              assert.equal(isUtcInstant(sample), legacyUtcInstant(sample), sample);
            }
          }
        }
      }
    }
  }
  for (const value of [null, undefined, 1, {}, [], true, ""]) {
    assert.equal(isIsoInstant(value), legacyIsoInstant(value));
    assert.equal(isUtcInstant(value), legacyUtcInstant(value));
  }
  assert.equal(isIsoInstant("2026-09-14T10:00:00+01:00"), true);
  assert.equal(isUtcInstant("2026-09-14T10:00:00+01:00"), false);
  assert.equal(isIsoInstant("0099-01-01T00:00:00.000Z"), false);
  assert.equal(isIsoInstant("0100-01-01T00:00:00.000Z"), true);
});

test("instant checks do not call Date.parse", () => {
  const original = Date.parse;
  let calls = 0;
  Date.parse = ((value: string) => {
    calls += 1;
    return original(value);
  }) as typeof Date.parse;
  try {
    assert.equal(isIsoInstant("2026-09-14T10:00:00.000Z"), true);
    assert.equal(isIsoInstant("2026-02-30T10:00:00.000Z"), false);
    assert.equal(isIsoInstant("2026-09-14T24:00:00.001Z"), false);
    assert.equal(isUtcInstant("2026-09-14T10:00:00.000Z"), true);
    assert.equal(isUtcInstant("2026-09-14T10:00:00+00:00"), false);
    assert.equal(calls, 0);
  } finally {
    Date.parse = original;
  }
});

test("row parsers accept UTC instants and reject a broken one", () => {
  const instant = "2026-09-14T10:00:00.000Z";
  const task = {
    id: "task-1",
    version: 1,
    binding: { kind: "google", ref: { accountId: "acc", listId: "list", externalId: "ext-1" } },
    observed: {
      title: "Ship the validator",
      notes: null,
      status: "open",
      completedAt: null,
      doOn: "2026-09-14",
      parentId: null,
      position: null,
      sourceUrl: null,
      etag: "etag-1",
      observedAt: instant,
      completionWritable: true,
    },
    unavailableAt: null,
    intentVersion: 0,
    originInboxId: null,
    createdAt: instant,
    updatedAt: instant,
  };
  const parsed = parseTaskRows({
    tasks: [task],
    taskPlans: [{
      taskId: "task-1",
      version: 1,
      priority: "medium",
      waiting: false,
      deadlineOn: null,
      plannedOn: null,
      plannedAt: instant,
      estimateMinutes: 30,
      createdAt: instant,
      updatedAt: instant,
    }],
    actions: [],
  });
  assert.equal(parsed.tasks.length, 1);
  assert.throws(() => parseTaskRows({ tasks: [{ ...task, createdAt: "2026-02-30T00:00:00.000Z" }], taskPlans: [], actions: [] }), /task rows/);

  const work = parseWorkRows({
    inbox: [{
      id: "inbox-1",
      version: 1,
      source: { kind: "capture", reference: "cap-1" },
      title: "Note",
      summary: "A note",
      state: "open",
      outcome: null,
      taskId: null,
      currentDraftId: null,
      likelyNoise: false,
      snoozedUntil: null,
      createdAt: instant,
      updatedAt: instant,
    }],
    drafts: [],
    jobs: [],
    jobUpdates: [],
    actions: [],
    reminders: [],
    briefings: [],
    capabilities: { emailSendEnabled: false, assistants: [] },
  });
  assert.equal(work.inbox.length, 1);
  assert.throws(() => parseWorkRows({ ...work, inbox: [{ ...work.inbox[0], updatedAt: "yesterday" }] }), /Inbox rows/);
});

test("the service worker caches hashed assets and leaves pages and API reads alone", async () => {
  const stores = new Map<string, Map<string, Response>>();
  const listeners = new Map<string, (event: Record<string, unknown>) => void>();
  const fetched: string[] = [];
  const context = {
    self: {
      location: { origin: "https://fox.test" },
      addEventListener(type: string, listener: (event: Record<string, unknown>) => void) {
        listeners.set(type, listener);
      },
      skipWaiting() { return Promise.resolve(); },
      clients: { claim() { return Promise.resolve(); } },
      registration: { showNotification() { return Promise.resolve(); } },
    },
    caches: {
      async open(name: string) {
        let store = stores.get(name);
        if (!store) {
          store = new Map();
          stores.set(name, store);
        }
        return {
          async match(request: Request) { return store?.get(request.url); },
          async put(request: Request, response: Response) { store?.set(request.url, response); },
        };
      },
      async keys() { return [...stores.keys()]; },
      async delete(name: string) { return stores.delete(name); },
    },
    clients: { async matchAll() { return []; }, openWindow() { return Promise.resolve(null); } },
    fetch(request: Request) {
      fetched.push(request.url);
      return Promise.resolve(new Response("asset", { status: 200, headers: { "Cache-Control": "public, max-age=31536000, immutable" } }));
    },
    URL,
    Response,
    Request,
  };
  vm.runInNewContext(readFileSync(new URL("../public/sw.js", import.meta.url), "utf8"), context);

  stores.set("fox-focus-assets-v0", new Map([["https://fox.test/assets/old-aaaaaaaa.js", new Response("old")]]));
  const waited: Array<Promise<unknown>> = [];
  listeners.get("activate")?.({ waitUntil(work: Promise<unknown>) { waited.push(work); } });
  await Promise.all(waited);
  assert.equal(stores.has("fox-focus-assets-v0"), false);
  assert.equal(stores.has("fox-focus-assets-v1"), false);

  async function dispatch(url: string, method = "GET") {
    let body: Promise<Response> | undefined;
    listeners.get("fetch")?.({
      request: new Request(url, { method }),
      respondWith(value: Promise<Response>) { body = value; },
    });
    return body;
  }

  const asset = "https://fox.test/assets/index-B1miky9t.js";
  const first = await dispatch(asset);
  assert.ok(first);
  assert.equal(await first.text(), "asset");
  const before = fetched.length;
  const second = await dispatch(asset);
  assert.equal(await second?.text(), "asset");
  assert.equal(fetched.length, before);

  for (const url of [
    "https://fox.test/",
    "https://fox.test/api/v1/rows",
    "https://fox.test/sw.js",
    "https://fox.test/assets/app.js",
    "https://other.test/assets/index-B1miky9t.js",
  ]) {
    assert.equal(await dispatch(url), undefined, url);
  }
  assert.equal(await dispatch(asset, "POST"), undefined);
  assert.equal(stores.get("fox-focus-assets-v1")?.size, 1);
});
