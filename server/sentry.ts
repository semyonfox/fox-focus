import { errorFields, log, type LogFields } from './log.ts';

type SentryLike = {
  getClient: () => unknown;
  getIsolationScope: () => { setTag: (key: string, value: string) => void };
  captureException: (error: unknown, hint?: { tags?: Record<string, string> }) => unknown;
};

let activeSentry: SentryLike | null = null;

export function registerSentry(sentry: SentryLike): void {
  activeSentry = sentry;
}

export function isSentryActive(): boolean {
  return Boolean(activeSentry?.getClient());
}

export function setRequestIdTag(requestId: string): void {
  activeSentry?.getIsolationScope().setTag('request_id', requestId);
}

export function captureException(error: unknown, hint?: { tags?: Record<string, string> }): void {
  activeSentry?.captureException(error, hint);
}

export function reportFailure(message: string, error: unknown, fields: LogFields = {}): void {
  captureException(error);
  log('error', message, { ...fields, ...errorFields(error) });
}
