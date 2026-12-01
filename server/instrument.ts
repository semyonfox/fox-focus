// loaded with `node --import` so Sentry wraps http and hono before the app imports them
import * as Sentry from '@sentry/node';

const dsn = process.env.SENTRY_DSN;
if (dsn) {
  const tracesSampleRate = Number(process.env.SENTRY_TRACES_SAMPLE_RATE ?? 0.05);
  if (!Number.isFinite(tracesSampleRate) || tracesSampleRate < 0 || tracesSampleRate > 1) {
    throw new Error('Invalid SENTRY_TRACES_SAMPLE_RATE');
  }
  Sentry.init({
    dsn,
    environment: process.env.SENTRY_ENVIRONMENT ?? 'production',
    release: process.env.SENTRY_RELEASE || undefined,
    // v11 collects nearly everything by default. Fox Focus handles private tasks, mail and calendars,
    // so send stack traces with source context and nothing taken from requests, locals or the model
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
}
