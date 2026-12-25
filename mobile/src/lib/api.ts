import { apiFetch, setApiFetch } from "@shared/api-transport";
import { loadTaskDestinations, parseWorkRows, type TaskDestination, type WorkRowsSnapshot } from "@shared/inbox-client";
import { isOverview, type ImportedRecord } from "@shared/integration-model";
import { isPrototypeData, isRecord, type PrototypeData } from "@shared/model";
import { parseTaskRows, type RowResponse } from "@shared/row-client";
import type { TaskCreateInput, TaskPlanRow, TaskRow } from "@shared/row-model";
import { maxGetAttempts, nextGetAttempt } from "./retry";
import type { Connection } from "./settings";

const timeoutMs = 15_000;

function wait(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error("Could not reach Fox Focus"));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Could not reach Fox Focus"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort);
  });
}

function basicAuth({ username, password }: Connection): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(`${username}:${password}`)) binary += String.fromCharCode(byte);
  return `Basic ${btoa(binary)}`;
}

const cachedJson = new Map<string, { etag: string; value: unknown }>();
const inFlightJson = new Map<string, Promise<unknown>>();
let cachedTaskRecords: { raw: unknown; records: ImportedRecord[] } | null = null;
let cachedRowsResult: { raw: unknown; records: ImportedRecord[]; destinationsKey: string; result: Rows } | null = null;
let cachedCalendarResult: { workspace: unknown; integrations: unknown; result: CalendarSource } | null = null;

function destinationsSignature(destinations: readonly TaskDestination[]): string {
  return destinations.map(d => `${d.accountId}\0${d.listId}\0${d.listName}\0${d.area}\0${d.isFallback ? 1 : 0}`).join("\n");
}

export function configureServer(connection: Connection | null): void {
  cachedJson.clear();
  inFlightJson.clear();
  cachedTaskRecords = null;
  cachedRowsResult = null;
  cachedCalendarResult = null;
  setApiFetch(async (path, init = {}) => {
    if (!connection) throw new Error("Connect to Fox Focus in Settings");
    // React Native serialises the browser cache option into the request query
    const { cache: _cache, signal, headers, ...rest } = init;
    const merged = new Headers(headers);
    merged.set("Authorization", basicAuth(connection));
    merged.set("Accept", "application/json");
    const method = typeof rest.method === "string" ? rest.method : undefined;
    const hasBody = rest.body != null;
    for (let attempt = 1; attempt <= maxGetAttempts; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const onAbort = () => controller.abort();
      signal?.addEventListener("abort", onAbort);
      try {
        const response = await fetch(`${connection.baseUrl}${path}`, { ...rest, headers: merged, signal: controller.signal });
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (response.status === 401) throw new Error("Wrong username or password");
        if (response.status < 400) return response;
        const decision = nextGetAttempt({ method, hasBody, attempt, kind: "http", status: response.status });
        if (!decision.retry) return response;
        await response.arrayBuffer().catch(() => undefined);
        await wait(decision.delayMs, signal);
      } catch (error) {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (error instanceof Error && error.message === "Wrong username or password") throw error;
        const timedOut = controller.signal.aborted && signal?.aborted !== true;
        const decision = nextGetAttempt({
          method, hasBody, attempt, kind: signal?.aborted ? "aborted" : timedOut ? "timeout" : "network",
        });
        if (!decision.retry || attempt === maxGetAttempts) {
          throw new Error(timedOut ? "Fox Focus took too long to answer" : "Could not reach Fox Focus");
        }
        await wait(decision.delayMs, signal);
      }
    }
    throw new Error("Could not reach Fox Focus");
  });
}

export type Rows = WorkRowsSnapshot & {
  tasks: TaskRow[];
  taskPlans: TaskPlanRow[];
  destinations: TaskDestination[];
  listNames: Record<string, string>;
  failedScopes: string[];
  taskRecords: ImportedRecord[];
};

export const emptyRows: Rows = {
  inbox: [], questions: [], drafts: [], jobs: [], jobUpdates: [], actions: [], reminders: [], briefings: [],
  capabilities: { emailSendEnabled: false, assistants: [] },
  tasks: [], taskPlans: [], destinations: [], listNames: {}, failedScopes: [], taskRecords: [],
};

function errorText(value: unknown): string | null {
  return typeof value === "object" && value !== null && typeof (value as { error?: unknown }).error === "string"
    ? (value as { error: string }).error
    : null;
}

function scopes(value: unknown): Pick<Rows, "listNames" | "failedScopes"> {
  const listNames: Record<string, string> = {};
  const failedScopes: string[] = [];
  const freshness = typeof value === "object" && value !== null ? (value as { freshness?: unknown }).freshness : null;
  if (Array.isArray(freshness)) {
    for (const scope of freshness) {
      if (typeof scope !== "object" || scope === null) continue;
      const { resourceKind, containerId, containerName, state } = scope as Record<string, unknown>;
      if (typeof containerName !== "string") continue;
      if (resourceKind === "task-list" && typeof containerId === "string") listNames[containerId] = containerName;
      if (state === "failed") failedScopes.push(containerName);
    }
  }
  return { listNames, failedScopes };
}

async function taskRecords(): Promise<ImportedRecord[]> {
  try {
    const value = await readJson("/api/v1/integrations");
    if (cachedTaskRecords && cachedTaskRecords.raw === value) return cachedTaskRecords.records;
    const records = isOverview(value) ? value.records.filter(record => record.kind === "task") : [];
    cachedTaskRecords = { raw: value, records };
    return records;
  } catch {
    return [];
  }
}

export async function fetchRows(): Promise<Rows> {
  const [value, destinations, records] = await Promise.all([
    readJson("/api/v1/rows"),
    loadTaskDestinations().then(result => result.destinations, () => [] as TaskDestination[]),
    taskRecords(),
  ]);
  if (value === null) throw new Error("This server doesn't have the row API");
  const destinationsKey = destinationsSignature(destinations);
  if (
    cachedRowsResult &&
    cachedRowsResult.raw === value &&
    cachedRowsResult.records === records &&
    cachedRowsResult.destinationsKey === destinationsKey
  ) {
    return cachedRowsResult.result;
  }
  const work = parseWorkRows(value);
  const task = parseTaskRows(value);
  const result: Rows = { ...work, tasks: task.tasks, taskPlans: task.taskPlans, destinations, taskRecords: records, ...scopes(value) };
  cachedRowsResult = { raw: value, records, destinationsKey, result };
  return result;
}

export type CalendarSource = {
  events: PrototypeData["events"];
  legacyTasks: PrototypeData["tasks"];
  listAreas: PrototypeData["listAreas"];
  records: ImportedRecord[];
  failed: boolean;
};

export const emptyCalendar: CalendarSource = { events: [], legacyTasks: [], listAreas: undefined, records: [], failed: false };

async function readJson(path: string): Promise<unknown> {
  const pending = inFlightJson.get(path);
  if (pending) return pending;
  const cached = cachedJson.get(path);
  const request = (async () => {
    const headers = cached ? { "If-None-Match": cached.etag } : undefined;
    const response = await apiFetch(path, headers ? { headers } : undefined);
    if (response.status === 304 && cached) return cached.value;
    let value: unknown = null;
    try { value = await response.json(); } catch {}
    if (!response.ok) throw new Error(errorText(value) ?? `Fox Focus answered ${response.status}`);
    const etag = response.headers.get("ETag");
    if (etag) cachedJson.set(path, { etag, value });
    return value;
  })().finally(() => {
    if (inFlightJson.get(path) === request) inFlightJson.delete(path);
  });
  inFlightJson.set(path, request);
  return request;
}

// a part that fails to load keeps its previous values, so one dropped request never empties the calendar
export async function fetchCalendar(previous: CalendarSource): Promise<CalendarSource> {
  const [workspace, integrations] = await Promise.allSettled([readJson("/api/v1/workspace"), readJson("/api/v1/integrations")]);
  const workspaceValue = workspace.status === "fulfilled" ? workspace.value : null;
  const integrationsValue = integrations.status === "fulfilled" ? integrations.value : null;
  if (
    cachedCalendarResult &&
    cachedCalendarResult.workspace === workspaceValue &&
    cachedCalendarResult.integrations === integrationsValue
  ) {
    return cachedCalendarResult.result;
  }
  const data = isRecord(workspaceValue) && isPrototypeData(workspaceValue.data) ? workspaceValue.data : null;
  const overview = isOverview(integrationsValue) ? integrationsValue : null;
  const configured = new Set(overview?.providers.filter(provider => provider.configured).map(provider => provider.provider) ?? []);
  const result: CalendarSource = {
    events: data ? data.events : previous.events,
    legacyTasks: data ? data.tasks : previous.legacyTasks,
    listAreas: data ? data.listAreas : previous.listAreas,
    records: overview?.records.filter(record => record.kind === "calendar_event" && configured.has(record.provider)) ?? previous.records,
    failed: !data || !overview,
  };
  if (!result.failed) cachedCalendarResult = { workspace: workspaceValue, integrations: integrationsValue, result };
  return result;
}

export function expectOk(result: RowResponse, fallback: string): void {
  if (!result.ok) throw new Error(errorText(result.value) ?? fallback);
}

export function defaultDestination(rows: Rows): TaskDestination | null {
  return rows.destinations[0] ?? null;
}

export const noDestination = "New tasks go to Todoist, which is not ready. Your text is still here. Check Todoist under Sources on the website, then try again.";

export const defaultPlan: TaskCreateInput["plan"] = {
  priority: "medium", waiting: false, deadlineOn: null, plannedOn: null, plannedAt: null, estimateMinutes: null,
};

// idempotency keys and task nonces; the server only needs uniqueness, [a-z0-9] fits the nonce rule
export function randomKey(): string {
  let key = "";
  while (key.length < 24) key += Math.random().toString(36).slice(2);
  return key.slice(0, 24);
}

export const oneLine = (text: string, maximum: number) => text.replace(/\s+/g, " ").trim().slice(0, maximum);
