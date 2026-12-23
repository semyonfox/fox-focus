import { readFileSync } from 'node:fs';
import { isRecord } from '../src/model.ts';
import { isOAuthTokenMasterKey } from './oauth.ts';
import { TASK_ACTION_LEASE_MS, type Provider } from './store.ts';

// Leave time for response handling and the final SQLite write before recovery.
const DEFAULT_TASK_ACTION_TIMEOUT_MS = TASK_ACTION_LEASE_MS - 30_000;
const DEFAULT_PROVIDER_READ_TIMEOUT_MS = 30_000;
const MAX_PROVIDER_READ_TIMEOUT_MS = 5 * 60_000;

const googleScopes = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  'https://www.googleapis.com/auth/calendar',
  'https://www.googleapis.com/auth/tasks',
] as const;

const microsoftScopes = [
  'offline_access',
  'Calendars.ReadBasic',
  'Tasks.Read',
] as const;

type ProviderOAuthConfig = {
  clientId: string;
  clientSecret: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  scopes: readonly string[];
  additionalAuthorizationParameters: Readonly<Record<string, string>>;
};

export type IntegrationConfig = {
  appBaseUrl: string;
  tokenMasterKey: string;
  providers: Partial<Record<Provider, ProviderOAuthConfig>>;
  fetch?: typeof fetch;
  now?: () => Date;
  syncWindowPastDays?: number;
  syncWindowFutureDays?: number;
  providerReadTimeoutMs?: number;
  taskActionTimeoutMs?: number;
};

export type RuntimeConfig = IntegrationConfig & {
  fetch: typeof fetch;
  now: () => Date;
  syncWindowPastDays: number;
  syncWindowFutureDays: number;
  providerReadTimeoutMs: number;
  taskActionTimeoutMs: number;
};

function cleanNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function httpsUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.hash && !url.search
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}

function appBaseUrl(value: string | undefined): string | null {
  const parsed = value === undefined ? null : httpsUrl(value);
  if (!parsed) return null;
  return parsed.endsWith('/') ? parsed.slice(0, -1) : parsed;
}

function readSecretText(path: string | undefined): string | null {
  if (!path) return null;
  try {
    const value = readFileSync(path, 'utf8').trim();
    return value || null;
  } catch {
    return null;
  }
}

function readGoogleWebClient(path: string | undefined): { clientId: string; clientSecret: string } | null {
  if (!path) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isRecord(parsed) || !isRecord(parsed.web)) return null;
    const clientId = cleanNonEmptyString(parsed.web.client_id);
    const clientSecret = cleanNonEmptyString(parsed.web.client_secret);
    return clientId && clientSecret ? { clientId, clientSecret } : null;
  } catch {
    return null;
  }
}

function readMicrosoftClient(path: string | undefined): { clientId: string; clientSecret: string } | null {
  if (!path) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isRecord(parsed)) return null;
    const clientId = cleanNonEmptyString(parsed.clientId ?? parsed.client_id);
    const clientSecret = cleanNonEmptyString(parsed.clientSecret ?? parsed.client_secret);
    return clientId && clientSecret ? { clientId, clientSecret } : null;
  } catch {
    return null;
  }
}

function providerConfigFromEnvironment(
  environment: NodeJS.ProcessEnv,
  provider: Provider,
): ProviderOAuthConfig | null {
  if (provider === 'google') {
    const fileClient = readGoogleWebClient(environment.GOOGLE_OAUTH_CLIENT_FILE);
    const clientId = fileClient?.clientId ?? null;
    const clientSecret = fileClient?.clientSecret ?? null;
    if (!clientId || !clientSecret) return null;
    return {
      clientId,
      clientSecret,
      authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenEndpoint: 'https://oauth2.googleapis.com/token',
      scopes: googleScopes,
      additionalAuthorizationParameters: {
        access_type: 'offline',
        // A new connection needs this to reliably receive its own refresh token.
        prompt: 'consent',
      },
    };
  }

  const fileClient = readMicrosoftClient(environment.MICROSOFT_OAUTH_CLIENT_FILE);
  const clientId = fileClient?.clientId ?? null;
  const clientSecret = fileClient?.clientSecret ?? null;
  if (!clientId || !clientSecret) return null;
  return {
    clientId,
    clientSecret,
    authorizationEndpoint: 'https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize',
    tokenEndpoint: 'https://login.microsoftonline.com/consumers/oauth2/v2.0/token',
    scopes: microsoftScopes,
    additionalAuthorizationParameters: { prompt: 'select_account' },
  };
}

// read only named private files and keep their values out of errors
// missing credentials leave the corresponding provider unavailable
export function integrationConfigFromEnvironment(environment: NodeJS.ProcessEnv = process.env): IntegrationConfig | null {
  const baseUrl = appBaseUrl(environment.APP_BASE_URL);
  const tokenMasterKey = readSecretText(environment.OAUTH_TOKEN_KEY_FILE);
  if (!baseUrl || !tokenMasterKey) return null;
  if (!isOAuthTokenMasterKey(tokenMasterKey)) throw new Error('Invalid OAuth token-encryption key');

  const providers: Partial<Record<Provider, ProviderOAuthConfig>> = {};
  for (const provider of ['google', 'microsoft'] as const) {
    const config = providerConfigFromEnvironment(environment, provider);
    if (config) providers[provider] = config;
  }
  return Object.keys(providers).length > 0
    ? { appBaseUrl: baseUrl, tokenMasterKey, providers }
    : null;
}

export function normalizeConfig(config: IntegrationConfig): RuntimeConfig {
  const baseUrl = appBaseUrl(config.appBaseUrl);
  if (!baseUrl || !isOAuthTokenMasterKey(config.tokenMasterKey)) throw new Error('Invalid integration configuration');
  const past = config.syncWindowPastDays ?? 14;
  const future = config.syncWindowFutureDays ?? 90;
  const providerReadTimeoutMs = config.providerReadTimeoutMs ?? DEFAULT_PROVIDER_READ_TIMEOUT_MS;
  const taskActionTimeoutMs = config.taskActionTimeoutMs ?? DEFAULT_TASK_ACTION_TIMEOUT_MS;
  if (!Number.isSafeInteger(past) || past < 0 || past > 366 || !Number.isSafeInteger(future) || future < 1 || future > 366) {
    throw new Error('Invalid integration sync window');
  }
  if (!Number.isSafeInteger(taskActionTimeoutMs) || taskActionTimeoutMs < 1 || taskActionTimeoutMs > DEFAULT_TASK_ACTION_TIMEOUT_MS) {
    throw new Error('Invalid task action timeout');
  }
  if (!Number.isSafeInteger(providerReadTimeoutMs) || providerReadTimeoutMs < 1 || providerReadTimeoutMs > MAX_PROVIDER_READ_TIMEOUT_MS) {
    throw new Error('Invalid provider read timeout');
  }
  return {
    ...config,
    appBaseUrl: baseUrl,
    tokenMasterKey: config.tokenMasterKey,
    fetch: config.fetch ?? globalThis.fetch,
    now: config.now ?? (() => new Date()),
    syncWindowPastDays: past,
    syncWindowFutureDays: future,
    providerReadTimeoutMs,
    taskActionTimeoutMs,
  };
}

export function callbackUrl(config: RuntimeConfig, provider: Provider): string {
  return `${config.appBaseUrl}/api/v1/integrations/${provider}/callback`;
}

export function providerConfig(config: RuntimeConfig, provider: Provider): ProviderOAuthConfig | null {
  return config.providers[provider] ?? null;
}
