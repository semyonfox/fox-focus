import { createHmac, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Context, Next } from 'hono';
import { basicAuth } from 'hono/basic-auth';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { dbVersionStamp, prepareArrayCached, prepareCached } from './db-perf.ts';

const COOKIE = '__Host-fox_session';
const LIFETIME_MS = 180 * 86_400_000;
const LOGOUT_PATH = '/api/v1/session/logout';

// only an HMAC of a device token keyed by the workspace password is stored. A database copy cannot sign
// anyone in, and changing the password ends every remembered device
export function createSessionStore(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS device_sessions (
    token_hash TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  ) STRICT;`);
  const validCache = new Map<string, { stamp: string; expiresAt: string }>();
  return {
    issue(hash: (token: string) => string, now: Date): string {
      const token = randomBytes(32).toString('base64url');
      const nowIso = now.toISOString();
      const expiresAt = new Date(now.getTime() + LIFETIME_MS).toISOString();
      const digest = hash(token);
      prepareCached(db, 'DELETE FROM device_sessions WHERE expires_at<=?').run(nowIso);
      prepareCached(db, 'INSERT INTO device_sessions (token_hash, created_at, expires_at) VALUES (?, ?, ?)')
        .run(digest, nowIso, expiresAt);
      validCache.clear();
      return token;
    },
    valid(hash: string, now: Date): boolean {
      const stamp = dbVersionStamp(db);
      const cached = validCache.get(hash);
      const nowIso = now.toISOString();
      if (cached && cached.stamp === stamp) return cached.expiresAt > nowIso;
      const row = prepareArrayCached(db, 'SELECT expires_at FROM device_sessions WHERE token_hash=?').get(hash) as unknown[] | undefined;
      const expiresAt = typeof row?.[0] === 'string' ? row[0] : null;
      if (expiresAt) {
        if (validCache.size > 64) validCache.clear();
        validCache.set(hash, { stamp, expiresAt });
        return expiresAt > nowIso;
      }
      validCache.delete(hash);
      return false;
    },
    revoke(hash: string): void {
      validCache.delete(hash);
      prepareCached(db, 'DELETE FROM device_sessions WHERE token_hash=?').run(hash);
    },
  };
}

export type SessionStore = ReturnType<typeof createSessionStore>;

function sameOrigin(c: Context): boolean {
  const origin = c.req.header('Origin');
  if (!origin) return false;
  try { return new URL(origin).host === c.req.header('Host'); } catch { return false; }
}

// one Basic sign-in per device, then a remembered cookie. Cookie-only writes must name this origin,
// because unlike Basic credentials a cookie rides along on requests the owner did not start
export function deviceAuth(sessions: SessionStore | undefined, password: string, now: () => Date = () => new Date()) {
  const basic = basicAuth({ username: 'fox', password, realm: 'Fox Focus workspace' });
  const hashCache = new Map<string, string>();
  const hash = (token: string) => {
    let digest = hashCache.get(token);
    if (digest === undefined) {
      digest = createHmac('sha256', password).update(token).digest('hex');
      if (hashCache.size > 64) hashCache.clear();
      hashCache.set(token, digest);
    }
    return digest;
  };
  return async (c: Context, next: Next) => {
    const token = sessions ? getCookie(c, COOKIE) : undefined;
    const digest = sessions && token ? hash(token) : undefined;
    if (sessions && digest && sessions.valid(digest, now())) {
      if (!['GET', 'HEAD'].includes(c.req.method) && !sameOrigin(c)) return c.json({ error: 'Cross-origin writes are not allowed' }, 403);
      if (c.req.method === 'POST' && c.req.path === LOGOUT_PATH) {
        sessions.revoke(digest);
        if (token) hashCache.delete(token);
        deleteCookie(c, COOKIE, { path: '/', secure: true });
        return c.body(null, 204);
      }
      return next();
    }
    return basic(c, async () => {
      if (sessions && c.req.header('Sec-Fetch-Dest') === 'document') {
        setCookie(c, COOKIE, sessions.issue(hash, now()), {
          path: '/', secure: true, httpOnly: true, sameSite: 'Strict', maxAge: LIFETIME_MS / 1000,
        });
      }
      await next();
    });
  };
}
