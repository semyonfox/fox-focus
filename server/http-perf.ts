import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { brotliCompressSync, constants as zlibConstants, gzipSync, zstdCompressSync } from 'node:zlib';
import type { Context } from 'hono';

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

function codingAccepted(header: string, coding: string): boolean {
  const pattern = new RegExp(`\\b${coding}\\b(?:\\s*;\\s*q\\s*=\\s*([0-9]*\\.?[0-9]+))?`, 'gi');
  for (const match of header.matchAll(pattern)) {
    const quality = match[1] === undefined ? 1 : Number(match[1]);
    if (Number.isFinite(quality) && quality > 0) return true;
  }
  return false;
}

export function negotiateEncoding(acceptEncoding: string | undefined): Encoding {
  if (!acceptEncoding) return null;
  const header = acceptEncoding.toLowerCase();
  if (codingAccepted(header, 'zstd')) return 'zstd';
  if (codingAccepted(header, 'br')) return 'br';
  if (codingAccepted(header, 'gzip')) return 'gzip';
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

function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header === etag || header === `W/${etag}` || header === '*') return true;
  return header.split(',').some(part => {
    const trimmed = part.trim();
    return trimmed === etag || trimmed === `W/${etag}`;
  });
}

export function serveCachedJson(
  c: Context,
  cache: JsonRouteCache,
  cacheKey: string | null,
  compute: () => unknown,
): Response {
  const encoding = negotiateEncoding(c.req.header('Accept-Encoding'));
  let entry = cacheKey !== null && cache.current?.key === cacheKey ? cache.current : null;
  if (entry && etagMatches(c.req.header('If-None-Match'), entry.etag)) {
    c.header('ETag', entry.etag);
    c.header('Vary', 'Accept-Encoding');
    return c.body(null, 304);
  }
  if (!entry) {
    const raw = Buffer.from(JSON.stringify(compute()));
    const etag = cacheKey !== null
      ? `"${createHash('sha1').update(cacheKey).digest('base64url')}"`
      : `"${createHash('sha1').update(raw).digest('base64url')}"`;
    entry = { key: cacheKey ?? '', etag, raw, encoded: {} };
    if (cacheKey !== null) cache.current = entry;
    if (etagMatches(c.req.header('If-None-Match'), etag)) {
      c.header('ETag', etag);
      c.header('Vary', 'Accept-Encoding');
      return c.body(null, 304);
    }
  }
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
