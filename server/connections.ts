import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { verifyLinearToken } from './linear.ts';
import { createLinearStore, type LinearService } from './linear-sync.ts';
import { createSessionStore } from './session.ts';
import { createTodoistMigrationStore } from './todoist-migration.ts';
import { verifyTodoistToken } from './todoist.ts';
import { createTodoistStore } from './todoist-store.ts';
import type { TodoistService } from './todoist-sync.ts';
import { dbVersionStamp, prepareCached } from './db-perf.ts';

export type ApiProvider = 'todoist' | 'linear';
const API_PROVIDERS: readonly ApiProvider[] = ['todoist', 'linear'];

export type ConnectionSummary = {
  provider: ApiProvider;
  connected: boolean;
  // a mounted file or variable wins over a key saved from the UI and cannot be replaced there
  source: 'environment' | 'saved' | null;
  connectedAt: string | null;
  canSave: boolean;
};

const ENVIRONMENT_NAMES: Record<ApiProvider, string> = { todoist: 'TODOIST_API_TOKEN', linear: 'LINEAR_API_KEY' };

// the file wins over the variable so a mounted secret never loses to a stale shell export
export function secretFromEnvironment(environment: NodeJS.ProcessEnv, name: string): string | null {
  const path = environment[`${name}_FILE`];
  if (path) {
    let value: string;
    try { value = readFileSync(path, 'utf8').trim(); } catch { throw new Error(`${name}_FILE could not be read`); }
    if (!value) throw new Error(`${name}_FILE is empty`);
    return value;
  }
  return environment[name]?.trim() || null;
}

function masterKey(value: string | null): Buffer | null {
  if (!value) return null;
  const key = Buffer.from(value, 'base64url');
  return key.length === 32 ? key : null;
}

function ensureApiKeysTable(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS api_keys (
    provider TEXT PRIMARY KEY CHECK(provider IN ('todoist', 'linear')),
    iv TEXT NOT NULL,
    ciphertext TEXT NOT NULL,
    tag TEXT NOT NULL,
    connected_at TEXT NOT NULL
  ) STRICT;`);
}

// AES-256-GCM under the OAuth token key, bound to the provider so a stored key cannot be swapped between rows
export function createApiKeyStore(db: DatabaseSync, keyText: string | null, environment: NodeJS.ProcessEnv = process.env) {
  ensureApiKeysTable(db);
  const key = masterKey(keyText);
  const fromEnvironment = Object.fromEntries(API_PROVIDERS.map(provider =>
    [provider, secretFromEnvironment(environment, ENVIRONMENT_NAMES[provider])])) as Record<ApiProvider, string | null>;
  const aad = (provider: ApiProvider) => Buffer.from(`fox-focus:api-key:v1:${provider}`);

  const savedCache = new Map<ApiProvider, { stamp: string; value: { token: string; connectedAt: string } | null }>();

  function saved(provider: ApiProvider): { token: string; connectedAt: string } | null {
    if (!key) return null;
    const stamp = dbVersionStamp(db);
    const cached = savedCache.get(provider);
    if (cached && cached.stamp === stamp) return cached.value;
    const row = prepareCached(db, 'SELECT * FROM api_keys WHERE provider=?').get(provider) as Record<string, unknown> | undefined;
    if (!row) {
      savedCache.set(provider, { stamp, value: null });
      return null;
    }
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(String(row.iv), 'base64url'));
      decipher.setAAD(aad(provider));
      decipher.setAuthTag(Buffer.from(String(row.tag), 'base64url'));
      const token = Buffer.concat([decipher.update(Buffer.from(String(row.ciphertext), 'base64url')), decipher.final()]).toString('utf8');
      const value = { token, connectedAt: String(row.connected_at) };
      savedCache.set(provider, { stamp, value });
      return value;
    } catch {
      return null;
    }
  }

  return {
    token(provider: ApiProvider): string | null {
      return fromEnvironment[provider] ?? saved(provider)?.token ?? null;
    },
    summary(provider: ApiProvider): ConnectionSummary {
      const stored = fromEnvironment[provider] ? null : saved(provider);
      return {
        provider,
        connected: Boolean(fromEnvironment[provider] || stored),
        source: fromEnvironment[provider] ? 'environment' : stored ? 'saved' : null,
        connectedAt: stored?.connectedAt ?? null,
        canSave: key !== null && !fromEnvironment[provider],
      };
    },
    save(provider: ApiProvider, token: string, now: string): void {
      if (!key) throw new Error('No token-encryption key is configured');
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(aad(provider));
      const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
      prepareCached(db, `INSERT INTO api_keys (provider, iv, ciphertext, tag, connected_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(provider) DO UPDATE SET iv=excluded.iv, ciphertext=excluded.ciphertext, tag=excluded.tag, connected_at=excluded.connected_at`)
        .run(provider, iv.toString('base64url'), ciphertext.toString('base64url'), cipher.getAuthTag().toString('base64url'), now);
      savedCache.delete(provider);
    },
    forget(provider: ApiProvider): void {
      prepareCached(db, 'DELETE FROM api_keys WHERE provider=?').run(provider);
      savedCache.delete(provider);
    },
  };
}

export type ApiKeyStore = ReturnType<typeof createApiKeyStore>;

export function apiStores(db: DatabaseSync) {
  ensureApiKeysTable(db);
  return {
    todoist: createTodoistStore(db),
    linear: createLinearStore(db),
    sessions: createSessionStore(db),
    todoistMigrations: createTodoistMigrationStore(db),
    apiKeys: (keyText: string | null, environment?: NodeJS.ProcessEnv) => createApiKeyStore(db, keyText, environment),
  };
}

type Overview<P, R> = { providers: P[]; records: R[] };

export function createConnections(keys: ApiKeyStore, services: { todoist: TodoistService; linear: LinearService }, input: {
  fetch?: typeof fetch;
  now?: () => Date;
} = {}) {
  const fetchImpl = input.fetch ?? globalThis.fetch;
  const now = input.now ?? (() => new Date());
  const isProvider = (value: string): value is ApiProvider => (API_PROVIDERS as readonly string[]).includes(value);

  async function verify(provider: ApiProvider, token: string): Promise<boolean | 'unreachable'> {
    const client = { token, fetch: fetchImpl, signal: AbortSignal.timeout(15_000) };
    try {
      const result = provider === 'todoist' ? await verifyTodoistToken(client) : await verifyLinearToken(client);
      return result.ok ? true : result.failure === 'unauthorized' ? false : 'unreachable';
    } catch {
      return 'unreachable';
    }
  }

  const routes = new Hono();
  routes.get('/', (c) => c.json({ connections: API_PROVIDERS.map(provider => keys.summary(provider)) }));
  routes.put('/:provider', async (c) => {
    const provider = c.req.param('provider');
    if (!isProvider(provider)) return c.json({ error: 'Unknown provider' }, 404);
    if (!keys.summary(provider).canSave) return c.json({ error: 'This connection is managed by the server configuration' }, 409);
    if (!c.req.header('Content-Type')?.startsWith('application/json')) return c.json({ error: 'Expected application/json' }, 415);
    let body: unknown;
    try { body = await c.req.json(); } catch { return c.json({ error: 'Invalid JSON' }, 400); }
    const token = typeof body === 'object' && body !== null && 'token' in body && typeof body.token === 'string' ? body.token.trim() : '';
    if (token.length < 8 || token.length > 512 || /\s/.test(token)) return c.json({ error: 'Paste the whole key' }, 400);
    const verified = await verify(provider, token);
    if (verified === 'unreachable') return c.json({ error: 'The provider could not be reached. Try again.' }, 503);
    if (!verified) return c.json({ error: 'The provider rejected that key' }, 400);
    keys.save(provider, token, now().toISOString());
    const sync = await services[provider].sync();
    return c.json({ connection: keys.summary(provider), sync });
  });
  routes.post('/:provider/disconnect', (c) => {
    const provider = c.req.param('provider');
    if (!isProvider(provider)) return c.json({ error: 'Unknown provider' }, 404);
    if (keys.summary(provider).source === 'environment') return c.json({ error: 'This connection is managed by the server configuration' }, 409);
    keys.forget(provider);
    return c.json({ connection: keys.summary(provider) });
  });

  return {
    routes,
    connected: (provider: ApiProvider) => keys.token(provider) !== null,
    sync(provider: string) {
      return isProvider(provider) && keys.token(provider) ? services[provider].sync : undefined;
    },
    // connected providers sit beside the OAuth ones. Unconnected ones stay hidden
    overview<P, R>(base: Overview<P, R>) {
      const providers: unknown[] = [...base.providers];
      const records: unknown[] = [...base.records];
      for (const provider of API_PROVIDERS) {
        if (!keys.token(provider)) continue;
        const entry = services[provider].overviewEntry();
        providers.push(entry.status);
        records.push(...entry.records);
      }
      return { providers, records };
    },
    isSyncing: () => services.todoist.isSyncing() || services.linear.isSyncing(),
  };
}

export type Connections = ReturnType<typeof createConnections>;
