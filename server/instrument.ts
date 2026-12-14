// loaded with `node --import` so Sentry wraps http and hono before the app imports them
import { registerSentry } from './sentry.ts';

const dsn = process.env.SENTRY_DSN;
if (dsn) {
  const Sentry = await import('@sentry/node');
  const tracesSampleRate = Number(process.env.SENTRY_TRACES_SAMPLE_RATE ?? 0.05);
  if (!Number.isFinite(tracesSampleRate) || tracesSampleRate < 0 || tracesSampleRate > 1) {
    throw new Error('Invalid SENTRY_TRACES_SAMPLE_RATE');
  }
  Sentry.init({
    dsn,
    environment: process.env.SENTRY_ENVIRONMENT ?? 'production',
    release: process.env.SENTRY_RELEASE || undefined,
    // tasks, mail and calendars are private. Send stack traces with source context
    // and exclude request data, locals and model inputs and outputs
    // ADR-0002
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      genAI: { inputs: false, outputs: false },
      mcp: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
    },
    tracesSampleRate,
    integrations: defaults => [
      // the Anthropic integration would attach Fox prompts and replies to spans
      ...defaults.filter(integration => integration.name !== 'Anthropic_AI' && integration.name !== 'Http'),
      // the container healthcheck hits /healthz every 30 seconds and would eat the span quota
      Sentry.httpIntegration({ ignoreIncomingRequests: url => new URL(url, 'http://local').pathname === '/healthz' }),
    ],
  });
  registerSentry(Sentry);
}
