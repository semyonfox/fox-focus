import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { brotliCompressSync, constants as zlibConstants, gzipSync, zstdCompressSync } from 'node:zlib';
import type { Context } from 'hono';
import type { TableVersions } from './db-perf.ts';
import { inboxExpiry } from '../src/inbox-time.ts';
import type { InboxItem } from '../src/model.ts';

export function tokenMatches(value: string, expected: string): boolean {
  const supplied = Buffer.from(value);
  const wanted = Buffer.from(expected);
  return supplied.length === wanted.length && timingSafeEqual(supplied, wanted);
}

export function isHermesApiRequest(method: string, path: string): boolean {
  return (method === 'GET' && (path === '/api/v1/context' || path === '/api/v1/changes')) ||
    (method === 'PUT' && /^\/api\/v1\/inbox\/[^/]+$/.test(path)) ||
    (method === 'PUT' && /^\/api\/v1\/briefings\/\d{4}-\d{2}-\d{2}$/.test(path)) ||
    (method === 'POST' && /^\/api\/v1\/requests\/[^/]+\/(?:claim|result)$/.test(path));
}

export type Encoding = 'zstd' | 'br' | 'gzip' | null;

const ZSTD_RE = /(?:^|,)\s*zstd(?:\s*;[^,]*)?/i;
const BR_RE = /(?:^|,)\s*br(?:\s*;[^,]*)?/i;
const GZIP_RE = /(?:^|,)\s*gzip(?:\s*;[^,]*)?/i;
const Q_ZERO_RE = /;\s*q\s*=\s*0(?:\.0*)?(?:\s*;|\s*$)/i;

function acceptsCoding(header: string, pattern: RegExp): boolean {
  const match = pattern.exec(header);
  if (!match) return false;
  return !Q_ZERO_RE.test(match[0]);
}

export function negotiateEncoding(acceptEncoding: string | undefined): Encoding {
  if (!acceptEncoding) return null;
  if (acceptsCoding(acceptEncoding, ZSTD_RE)) return 'zstd';
  if (acceptsCoding(acceptEncoding, BR_RE)) return 'br';
  if (acceptsCoding(acceptEncoding, GZIP_RE)) return 'gzip';
  return null;
}

function compressBuffer(raw: Buffer, encoding: Exclude<Encoding, null>, staticAsset: boolean): Buffer {
  if (encoding === 'zstd') {
    return zstdCompressSync(raw, { params: { [zlibConstants.ZSTD_c_compressionLevel]: staticAsset ? 6 : 1 } });
  }
  if (encoding === 'br') {
    return brotliCompressSync(raw, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: staticAsset ? 6 : 4 },
    });
  }
  return gzipSync(raw, { level: staticAsset ? 6 : 1 });
}

function toUint8View(buf: Buffer): Uint8Array<ArrayBuffer> {
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) as Uint8Array<ArrayBuffer>;
}

export const emptyIntegrationsOverview = {
  providers: (['google', 'microsoft'] as const).map(provider => ({
    provider,
    displayName: provider === 'google' ? 'Google' : 'Microsoft',
    configured: false,
    connection: null,
    sync: { provider, state: 'idle' as const, startedAt: null, completedAt: null, recordCount: 0, lastError: null },
    calendarEventCount: 0,
    taskCount: 0,
  })),
  records: [],
};

export type JsonCacheEntry = {
  key: string;
  etag: string;
  raw: Buffer;
  encoded: Partial<Record<Exclude<Encoding, null>, Buffer>>;
};

export type JsonRouteCache = {
  current: JsonCacheEntry | null;
};

export function createJsonRouteCache(): JsonRouteCache {
  return { current: null };
}

export type KeyedJsonRouteCache = {
  maxEntries: number;
  entries: Map<string, JsonCacheEntry>;
};

export function createKeyedJsonRouteCache(maxEntries = 16): KeyedJsonRouteCache {
  return { maxEntries, entries: new Map() };
}

export type ExpiringJsonRouteCache = {
  maxEntries: number;
  entries: Map<string, JsonCacheEntry & { validUntilMs: number }>;
};

export function createExpiringJsonRouteCache(maxEntries = 16): ExpiringJsonRouteCache {
  return { maxEntries, entries: new Map() };
}

export function serveExpiringCachedJson(
  c: Context,
  cache: ExpiringJsonRouteCache,
  cacheKey: string,
  nowMs: number,
  compute: () => { payload: unknown; validUntilMs: number },
): Response {
  const ifNoneMatch = c.req.header('If-None-Match');
  let entry = cache.entries.get(cacheKey) ?? null;
  if (entry && nowMs < entry.validUntilMs) {
    if (etagMatches(ifNoneMatch, entry.etag)) {
      c.header('ETag', entry.etag);
      c.header('Vary', 'Accept-Encoding');
      return c.body(null, 304);
    }
    return respondFromEntry(c, entry);
  }
  const { payload, validUntilMs } = compute();
  const raw = Buffer.from(JSON.stringify(payload));
  const etag = `"${createHash('sha1').update(raw).digest('base64url')}"`;
  entry = { key: cacheKey, etag, raw, encoded: {}, validUntilMs };
  if (cache.entries.size >= cache.maxEntries && !cache.entries.has(cacheKey)) {
    const oldest = cache.entries.keys().next().value;
    if (oldest !== undefined) cache.entries.delete(oldest);
  }
  cache.entries.set(cacheKey, entry);
  if (etagMatches(ifNoneMatch, etag)) {
    c.header('ETag', etag);
    c.header('Vary', 'Accept-Encoding');
    return c.body(null, 304);
  }
  return respondFromEntry(c, entry);
}

type RowsSectionLoaders = {
  capabilities: unknown;
  tasks: () => unknown;
  taskPlans: () => unknown;
  inbox: () => unknown;
  drafts: () => unknown;
  jobs: () => unknown;
  jobUpdates: () => unknown;
  actions: () => unknown;
  reminders: () => unknown;
  briefings: () => unknown;
  freshness: () => unknown;
};

type SectionFragment = { stamp: string; json: string };

export type RowsSectionCache = {
  route: JsonRouteCache;
  capabilitiesJson: string | null;
  sections: Partial<Record<keyof Omit<RowsSectionLoaders, 'capabilities'>, SectionFragment>>;
};

export function createRowsSectionCache(): RowsSectionCache {
  return { route: createJsonRouteCache(), capabilitiesJson: null, sections: {} };
}

export function serveRowsSectionsCached(
  c: Context,
  cache: RowsSectionCache,
  versions: TableVersions,
  loaders: RowsSectionLoaders,
): Response {
  const t = versions.tables;
  const dv = versions.dataVersion;
  const routeKey = `rows:${dv}:${t.tasks},${t.task_plans},${t.inbox_items},${t.reply_drafts},${t.jobs},${t.job_updates},${t.actions},${t.reminders},${t.briefings},${t.sync_state}`;
  const ifNoneMatch = c.req.header('If-None-Match');
  let entry = cache.route.current?.key === routeKey ? cache.route.current : null;
  if (entry && etagMatches(ifNoneMatch, entry.etag)) {
    c.header('ETag', entry.etag);
    c.header('Vary', 'Accept-Encoding');
    return c.body(null, 304);
  }
  if (!entry) {
    const keyEtag = etagForKey(routeKey);
    if (ifNoneMatch && etagMatches(ifNoneMatch, keyEtag)) {
      c.header('ETag', keyEtag);
      c.header('Vary', 'Accept-Encoding');
      return c.body(null, 304);
    }
    const readPart = (name: keyof Omit<RowsSectionLoaders, 'capabilities'>, ver: number, load: () => unknown): string => {
      const stamp = `${dv}:${ver}`;
      const hit = cache.sections[name];
      if (hit && hit.stamp === stamp) return hit.json;
      const json = JSON.stringify(load());
      cache.sections[name] = { stamp, json };
      return json;
    };
    const capJson = cache.capabilitiesJson ??= JSON.stringify(loaders.capabilities);
    const json = `{"capabilities":${capJson}` +
      `,"tasks":${readPart('tasks', t.tasks, loaders.tasks)}` +
      `,"taskPlans":${readPart('taskPlans', t.task_plans, loaders.taskPlans)}` +
      `,"inbox":${readPart('inbox', t.inbox_items, loaders.inbox)}` +
      `,"drafts":${readPart('drafts', t.reply_drafts, loaders.drafts)}` +
      `,"jobs":${readPart('jobs', t.jobs, loaders.jobs)}` +
      `,"jobUpdates":${readPart('jobUpdates', t.job_updates, loaders.jobUpdates)}` +
      `,"actions":${readPart('actions', t.actions, loaders.actions)}` +
      `,"reminders":${readPart('reminders', t.reminders, loaders.reminders)}` +
      `,"briefings":${readPart('briefings', t.briefings, loaders.briefings)}` +
      `,"freshness":${readPart('freshness', t.sync_state, loaders.freshness)}}`;
    entry = { key: routeKey, etag: keyEtag, raw: Buffer.from(json), encoded: {} };
    cache.route.current = entry;
  }
  return respondFromEntry(c, entry);
}

export function integrationsKeyFromVersions(versions: TableVersions): string {
  const t = versions.tables;
  return `int:${versions.dataVersion}:${t.provider_records},${t.provider_connections},${t.provider_sync_state},${t.task_adoption_requests},${t.workspace},${t.todoist_tasks},${t.todoist_sync},${t.linear_sync},${t.api_keys}`;
}

export function contextKeyFromVersions(versions: TableVersions, from: string, to: string): string {
  const t = versions.tables;
  return `ctx:${versions.dataVersion}:${from}:${to}:${t.tasks},${t.task_plans},${t.inbox_items},${t.reply_drafts},${t.jobs},${t.job_updates},${t.actions},${t.briefings},${t.sync_state},${t.provider_records},${t.workspace},${t.todoist_tasks}`;
}

export function earliestInboxExpiryMs(items: readonly InboxItem[]): number {
  let validUntilMs = Infinity;
  for (let i = 0; i < items.length; i += 1) {
    const exp = inboxExpiry(items[i]!);
    if (exp) {
      const at = Date.parse(exp.moveAt);
      if (at < validUntilMs) validUntilMs = at;
    }
  }
  return validUntilMs;
}

export function earliestBriefingExpiryMs(briefings: ReadonlyArray<{ expiresAt: string }>): number {
  let validUntilMs = Infinity;
  for (let i = 0; i < briefings.length; i += 1) {
    const at = Date.parse(briefings[i]!.expiresAt);
    if (at < validUntilMs) validUntilMs = at;
  }
  return validUntilMs;
}

export function buildWorkspaceResponse(
  store: {
    read: () => { revision: number; data: { inboxItems: InboxItem[] } & Record<string, unknown> };
    listProviderRecords: (limit: number) => readonly never[];
    save: (rev: number, data: never) => ({ revision: number; data: { inboxItems: InboxItem[] } & Record<string, unknown> }) | null;
  },
  currentNow: Date,
  enrich: (item: InboxItem, records: readonly never[]) => InboxItem,
  expire: (items: InboxItem[], now: Date) => InboxItem[],
): { payload: unknown; validUntilMs: number } {
  let snapshot = store.read();
  if (snapshot.data.inboxItems.length > 0) {
    const needsEnrich = snapshot.data.inboxItems.some(i => i.sourceContext?.containerId && i.sourceContext.connectionId);
    const enriched = needsEnrich
      ? snapshot.data.inboxItems.map(item => enrich(item, store.listProviderRecords(2000)))
      : snapshot.data.inboxItems;
    const inboxItems = expire(enriched, currentNow);
    if (inboxItems !== snapshot.data.inboxItems && JSON.stringify(inboxItems) !== JSON.stringify(snapshot.data.inboxItems)) {
      snapshot = store.save(snapshot.revision, { ...snapshot.data, inboxItems } as never) ?? store.read();
    }
  }
  return { payload: snapshot, validUntilMs: earliestInboxExpiryMs(snapshot.data.inboxItems) };
}

export function mapTaskDestinations(catalogue: {
  fallbackListId: string | null;
  destinations: ReadonlyArray<{
    fresh: boolean; accountId: string; listId: string; name: string; area: string; fallback: boolean; explicitMapping: boolean;
  }>;
}) {
  const destinations = catalogue.destinations.filter(d => d.fresh).map(d => ({
    accountId: d.accountId, listId: d.listId, listName: d.name, area: d.area,
    isFallback: d.fallback, explicitMapping: d.explicitMapping,
  }));
  return { destinations, fallback: destinations.find(d => d.listId === catalogue.fallbackListId) ?? null };
}

function etagForKey(cacheKey: string): string {
  return `"${createHash('sha1').update(cacheKey).digest('base64url')}"`;
}

function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header === etag || header === `W/${etag}` || header === '*') return true;
  return header.split(',').some(part => {
    const trimmed = part.trim();
    return trimmed === etag || trimmed === `W/${etag}`;
  });
}

function respondFromEntry(c: Context, entry: JsonCacheEntry): Response {
  const encoding = negotiateEncoding(c.req.header('Accept-Encoding'));
  c.header('ETag', entry.etag);
  c.header('Vary', 'Accept-Encoding');
  c.header('Content-Type', 'application/json; charset=UTF-8');
  if (encoding && entry.raw.length >= 512) {
    let body = entry.encoded[encoding];
    if (!body) {
      body = compressBuffer(entry.raw, encoding, false);
      entry.encoded[encoding] = body;
    }
    c.header('Content-Encoding', encoding);
    return c.body(toUint8View(body), 200);
  }
  return c.body(toUint8View(entry.raw), 200);
}

export function serveCachedJson(
  c: Context,
  cache: JsonRouteCache,
  cacheKey: string | null,
  compute: () => unknown,
): Response {
  const ifNoneMatch = c.req.header('If-None-Match');
  let entry = cacheKey !== null && cache.current?.key === cacheKey ? cache.current : null;
  if (entry && etagMatches(ifNoneMatch, entry.etag)) {
    c.header('ETag', entry.etag);
    c.header('Vary', 'Accept-Encoding');
    return c.body(null, 304);
  }
  if (!entry) {
    if (cacheKey !== null && ifNoneMatch) {
      const keyEtag = etagForKey(cacheKey);
      if (etagMatches(ifNoneMatch, keyEtag)) {
        c.header('ETag', keyEtag);
        c.header('Vary', 'Accept-Encoding');
        return c.body(null, 304);
      }
    }
    const raw = Buffer.from(JSON.stringify(compute()));
    const etag = cacheKey !== null
      ? etagForKey(cacheKey)
      : `"${createHash('sha1').update(raw).digest('base64url')}"`;
    entry = { key: cacheKey ?? '', etag, raw, encoded: {} };
    if (cacheKey !== null) cache.current = entry;
    if (etagMatches(ifNoneMatch, etag)) {
      c.header('ETag', etag);
      c.header('Vary', 'Accept-Encoding');
      return c.body(null, 304);
    }
  }
  return respondFromEntry(c, entry);
}

export function serveKeyedCachedJson(
  c: Context,
  cache: KeyedJsonRouteCache,
  cacheKey: string | null,
  compute: () => unknown,
): Response {
  const ifNoneMatch = c.req.header('If-None-Match');
  let entry = cacheKey !== null ? cache.entries.get(cacheKey) ?? null : null;
  if (entry && etagMatches(ifNoneMatch, entry.etag)) {
    c.header('ETag', entry.etag);
    c.header('Vary', 'Accept-Encoding');
    return c.body(null, 304);
  }
  if (!entry) {
    if (cacheKey !== null && ifNoneMatch) {
      const keyEtag = etagForKey(cacheKey);
      if (etagMatches(ifNoneMatch, keyEtag)) {
        c.header('ETag', keyEtag);
        c.header('Vary', 'Accept-Encoding');
        return c.body(null, 304);
      }
    }
    const raw = Buffer.from(JSON.stringify(compute()));
    const etag = cacheKey !== null
      ? etagForKey(cacheKey)
      : `"${createHash('sha1').update(raw).digest('base64url')}"`;
    entry = { key: cacheKey ?? '', etag, raw, encoded: {} };
    if (cacheKey !== null) {
      if (cache.entries.size >= cache.maxEntries) {
        const oldest = cache.entries.keys().next().value;
        if (oldest !== undefined) cache.entries.delete(oldest);
      }
      cache.entries.set(cacheKey, entry);
    }
    if (etagMatches(ifNoneMatch, etag)) {
      c.header('ETag', etag);
      c.header('Vary', 'Accept-Encoding');
      return c.body(null, 304);
    }
  }
  return respondFromEntry(c, entry);
}

export function compressJsonResponse(c: Context, payload: unknown): Response {
  const raw = Buffer.from(JSON.stringify(payload));
  const encoding = negotiateEncoding(c.req.header('Accept-Encoding'));
  c.header('Vary', 'Accept-Encoding');
  c.header('Content-Type', 'application/json; charset=UTF-8');
  if (encoding && raw.length >= 512) {
    c.header('Content-Encoding', encoding);
    return c.body(toUint8View(compressBuffer(raw, encoding, false)), 200);
  }
  return c.body(toUint8View(raw), 200);
}

const STATIC_MIME: Record<string, string> = {
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
};

const ALREADY_COMPRESSED = new Set(['.woff2', '.png', '.jpg', '.jpeg', '.webp', '.avif', '.gz', '.br', '.zst']);

type StaticEntry = {
  contentType: string;
  compressible: boolean;
  raw: Buffer;
  encoded: Partial<Record<Exclude<Encoding, null>, Buffer>>;
};

export function createStaticAssetCache(distDir: string) {
  const root = resolve(distDir);
  const files = new Map<string, StaticEntry | null>();

  function load(relPath: string): StaticEntry | null {
    const existing = files.get(relPath);
    if (existing !== undefined) return existing;
    const fullPath = resolve(root, relPath);
    if (!fullPath.startsWith(root + '/') && fullPath !== root) {
      files.set(relPath, null);
      return null;
    }
    try {
      const raw = readFileSync(fullPath);
      const ext = extname(fullPath).toLowerCase();
      const entry: StaticEntry = {
        contentType: STATIC_MIME[ext] ?? 'application/octet-stream',
        compressible: !ALREADY_COMPRESSED.has(ext) && raw.length >= 512,
        raw,
        encoded: {},
      };
      files.set(relPath, entry);
      return entry;
    } catch {
      files.set(relPath, null);
      return null;
    }
  }

  return function serveAsset(c: Context, relPath: string, headers: Record<string, string> = {}): Response | Promise<Response> {
    const entry = load(relPath);
    if (!entry) return c.notFound();
    for (const [k, v] of Object.entries(headers)) c.header(k, v);
    c.header('Content-Type', entry.contentType);
    if (entry.compressible) {
      c.header('Vary', 'Accept-Encoding');
      const encoding = negotiateEncoding(c.req.header('Accept-Encoding'));
      if (encoding) {
        let body = entry.encoded[encoding];
        if (!body) {
          body = compressBuffer(entry.raw, encoding, true);
          entry.encoded[encoding] = body;
        }
        c.header('Content-Encoding', encoding);
        return c.body(toUint8View(body), 200);
      }
    }
    return c.body(toUint8View(entry.raw), 200);
  };
}

export function assetPathFromRequest(reqPath: string): string | null {
  if (!reqPath.startsWith('/assets/')) return null;
  const rel = reqPath.slice(1);
  if (rel.includes('..') || rel.includes('\0') || rel.includes('\\')) return null;
  return join(rel);
}
