# Self-hosting Fox Focus

Fox Focus is one Node process with a SQLite workspace file. It does not need a database server, Redis, or a separate worker service for the current single-user deployment.

## Run it safely

Use the Docker quick start in the [README](../README.md) for a clean local install. It creates a named volume at `/data`. That volume holds `focus.sqlite` and the generated workspace password.

For access outside the host, bind port 8789 to loopback or a private network. Put a TLS reverse proxy, Tailscale, or another private access layer in front of it. Do not publish the container port directly to the internet.

The first startup creates a random password at `/data/workspace-password` with mode `0600`. Sign in with the fixed username `fox`. To choose your own password, replace that file with at least 24 characters and restart the container. This is a single-user privacy gate, not account management.

- `/` is the password-protected workspace.
- `/app` redirects to `/` for older bookmarks.
- All application-data APIs require authentication. Owner routes use Basic authentication; the six Hermes routes also accept the scoped bearer token described below.
- `/healthz` is public and returns no workspace data.
- If SQLite cannot roll back a failed write, the server closes the database, `/healthz` returns 503 and the process exits within seconds. The Compose `restart: unless-stopped` policy starts it again, so keep a restart policy if you run it another way.

## Hermes task mirror

Mount the Hermes Personal Tasks board directory read-only and set `HERMES_KANBAN_DB` to its SQLite database path. The directory mount must include any WAL and shared-memory sidecars. Fox Focus polls the source on startup and every 60 seconds, then upserts a normalized mirror by stable Hermes task ID. A failed or bounded read keeps the last good mirror. Task bodies never leave the adapter.

Hermes owns each unadopted task's title and completion status. Fox Focus can store area, due label, duration, planning, and reminder annotations against that stable ID. Google-backed cards use their `google-task:<external ID>` provenance to join the read-only provider record when the match is unambiguous. Fox Focus never deduplicates them by title.

The codebase also contains one optional legacy remote write for unadopted Hermes tasks. It uses a dedicated action route, a separately scoped bearer token, optimistic version checking, an idempotency key, a persisted approval record, and readback. If an HTTP result is lost while Hermes is waiting on its database, Fox Focus leaves the checkbox unchanged and reconciles the durable action receipt on later polls. A task covered by an approved migration or legacy adoption cannot use this route.

To configure the bridge, install [`integrations/hermes/fox-focus-sync`](../integrations/hermes/fox-focus-sync/README.md) as the Hermes user plugin, then set:

```dotenv
HERMES_ACTION_API_URL=http://host.docker.internal:9119/api/plugins/fox-focus-sync/task-completion
HERMES_ACTION_TOKEN_FILE=/run/secrets/fox-focus/hermes-action-token
HERMES_ACTION_TOKEN_FILE_HOST=/absolute/private/hermes-action-token
```

The token must carry only `kanban:personal-tasks:complete`. Do not reuse a dashboard session token. Compose maps `host.docker.internal` to the Docker host and mounts the token file read-only. Hermes's default loopback bind is not reachable from a bridge-network container. Run the dashboard on a host interface Docker can reach, then firewall port 9119 so only the Docker bridge and intended local clients can reach it. Restart Hermes and Fox Focus after token rotation because both read the token at startup.

Deploying the Fox Focus image alone does not enable legacy completion. The plugin runs in Hermes, and Jenkins uses an operator-owned production Compose file. Install and validate the plugin, token, private endpoint, firewall rule, environment values, and read-only token mount as one separate runtime change. The approval preview must describe every completion effect in the installed Hermes version, including run, dependency, workspace cleanup, and lifecycle hook effects. Leave the bridge off if it does not.

## Hermes API token

Keep the Hermes credential separate from the browser password. Set `HERMES_STATUS_TOKEN_FILE` to an owner-only file containing at least 24 characters. The server accepts that bearer token only for these exact method and path pairs:

- `GET /api/v1/context`;
- `GET /api/v1/changes`;
- `PUT /api/v1/inbox/:proposalKey`;
- `POST /api/v1/requests/:id/claim`;
- `POST /api/v1/requests/:id/result`;
- `PUT /api/v1/briefings/:day`.

The owner can use Basic authentication on every private route. The compatibility routes `/api/v1/task-status` and `/api/v1/task-proposals` are Basic-only. Supply the bearer token to Hermes through its own secret configuration; this repository configures only the Fox Focus side.

For the supplied Compose file, set `HERMES_STATUS_TOKEN_FILE_HOST` to the absolute host path. Compose mounts it read-only and sets the internal `HERMES_STATUS_TOKEN_FILE` path. For a direct container deployment, mount that one file read-only and set `HERMES_STATUS_TOKEN_FILE` to its container path. Do not pass the token value in the environment. Fox Focus publishes no API catalog, OpenAPI document or `llms.txt`. The optional `/mcp` endpoint below is owner-only and off by default.

`EMAIL_SEND_ENABLED` defaults to `false` in Compose and the server. Set it to `true` only after verifying the Hermes hash, MIME, receipt, and reconciliation contract. Startup fails closed if sending is enabled without `HERMES_STATUS_TOKEN_FILE`. A timed-out send becomes `unknown`; disabling new sends does not disable reconciliation claims. See [Hermes integration contract](hermes-task-sync-request.md).

## Fox assistant

Fox runs inside the Fox Focus process and calls the Claude API. It stays off, makes no API calls and shows as not configured until you mount an API key file:

```dotenv
ANTHROPIC_API_KEY_FILE_HOST=/absolute/private/anthropic-api-key
FOX_AGENT_DAILY_BUDGET_USD=5
FOX_AGENT_CONCURRENCY=3
```

Compose mounts the file read-only at `/run/secrets/fox-focus/anthropic-api-key` and sets `ANTHROPIC_API_KEY_FILE`. Do not pass the key value in the environment. The budget caps estimated spend over the last 24 hours. Requests already running when the cap is reached still finish, so it can go over by up to one request per running thread. Concurrency is how many threads run at once. Fox can read tasks, calendar and Inbox context and ask questions. It cannot write to any provider.

## Todoist and Linear

Both stay hidden until connected. Use Sources, then Connect, to paste a key. That needs `OAUTH_TOKEN_KEY_FILE`, which encrypts the saved key. A mounted file wins over a saved key and cannot be changed from the UI:

```dotenv
TODOIST_API_TOKEN_FILE_HOST=/absolute/private/todoist-token
```

Compose mounts the file read-only at `/run/secrets/fox-focus/todoist-token` and sets `TODOIST_API_TOKEN_FILE`. `LINEAR_API_KEY_FILE` works the same way. Do not pass key values in the environment. See [Provider connections](integrations.md#todoist).

## Remembered devices

A browser that signs in with the workspace password gets a `__Host-fox_session` cookie for 180 days. It is `HttpOnly`, `Secure` and `SameSite=Strict`, and only an HMAC of it, keyed by the workspace password, is stored in `device_sessions`. Requests that write with only the cookie must carry an `Origin` from the same host. `POST /api/v1/session/logout` ends the session for that device. Changing the password ends every remembered device.

## MCP endpoint

`/mcp` lets Claude Code, T3 or Codex work with Fox Focus directly. It is a stateless Streamable HTTP MCP server with JSON responses and no SSE stream. It stays off until you mount a token file:

```dotenv
MCP_TOKEN_FILE_HOST=/absolute/private/mcp-token
```

The token needs at least 24 characters and must differ from the Hermes token. Clients send it as `Authorization: Bearer <token>`. It works only on `/mcp`, never on `/api/*`, and requests from another site's page are refused. The tools read today, tasks across Google and Todoist, Todoist and Linear boards, search across every source, and Inbox threads, and can start, answer, settle, snooze or dismiss threads. None of them writes to a provider. It is a static bearer token, not OAuth, which suits Claude Code, Codex and Hermes. A browser-only connector that needs OAuth cannot use it.

To add it to Claude Code:

```bash
claude mcp add --transport http fox-focus https://focus.example/mcp --header "Authorization: Bearer $(cat /absolute/private/mcp-token)"
```

Agents can also post yes or no cards with their own keys. See [Yes or no cards](agent-questions.md) for the setup and who can post, read and answer.

## Logs and errors

The server writes one JSON object per line to stdout, with `time`, `level` and `message`. Each request line adds `request_id`, `method`, `route`, `status` and `duration_ms`. `route` is the matched pattern such as `/api/v1/tasks/:taskId/plan`, never the raw path or query. A valid incoming `X-Request-Id` is reused, otherwise one is generated, and it is returned on every response. `/healthz` is not logged.

Fox runs log `agent run finished` with the job id, outcome, a fixed reason, model call count and duration, and `agent tool call` with the tool name and outcome. They never include prompts, replies, token usage or task text. Errors are logged by type and HTTP status only, because provider messages can quote private data.

Sentry is off until `SENTRY_DSN` is set:

```dotenv
SENTRY_DSN=https://key@o0.ingest.example/0
SENTRY_ENVIRONMENT=production
SENTRY_TRACES_SAMPLE_RATE=0.05
```

It reports unhandled and request errors with source context, and samples request traces at the given rate. `/healthz` is never traced. Headers, cookies, query strings, bodies, user details, stack locals and Claude prompts and replies are not sent. The Jenkins build sets the release to `fox-focus@<commit>`.

## Hermes migration boundary

The optional Hermes SQLite mount is a transitional read-only source. Mount the selected board directory read-only and point `HERMES_KANBAN_DB` at its database. The adapter must never open that database for writing or return task bodies, filesystem paths, sessions, provider tokens, or result text.

The existing `personal-tasks` board remains canonical until the owner approves and verifies a live migration. An approved migration freezes each covered item from the legacy completion route and records its source-to-target mapping. Do not change the board mount or status as part of an ordinary application deploy.

Before cutover:

1. Refresh both sources and review the migration preview, stable IDs, states, plans, and reminders.
2. Create and validate a recoverable board backup.
3. Resolve every blocker, then briefly freeze legacy task writers and refresh the preview.
4. Approve the exact batch, run it resumably, and reconcile every unknown create before cutover.

After the final cutover, remove the board and legacy action plugin from the writable workflow. Hermes then uses only the six scoped routes above for context, changes, Inbox work, claims, results, and briefings. The read-only board mount can remain for a short audit period, then be removed in a separate deployment change.

## Provider secrets

Provider OAuth stays disabled unless `APP_BASE_URL`, an owner-only token-encryption key file, and at least one provider client file are mounted. Keep these out of the repository, image layers, Compose environment values, and database backups:

```text
/run/secrets/fox-focus/google-client.json
/run/secrets/fox-focus/microsoft-client.json
/run/secrets/fox-focus/token-key
```

Each path is a read-only file bind, not a directory. If the deployment contract requires a provider target while that provider is disabled, mount a non-secret `{}` placeholder. Never mount or reuse Hermes refresh tokens.

Connected providers poll every 15 minutes. Google publishes each bounded calendar read and complete paginated task-list snapshot independently; a failed Google scope keeps its previous rows. Microsoft retains its provider-wide read-only refresh. Imports never trigger Google writes. A refresh-token failure marks that provider as needing reconnection without changing task intent or another connection.

The production callback host must be the configured HTTPS origin. Do not derive it from the request Host header. A reused OAuth registration must be a Web client with the exact Fox Focus callback.

Full Google Calendar access is requested at `https://www.googleapis.com/auth/calendar`, alongside full `https://www.googleapis.com/auth/tasks` access for approved task creation, completion, and reopening. This grant covers all calendars available to the connected account, including calendar configuration and sharing. The app still has no calendar-write endpoint or executor: future event or calendar writes must use an exact owner-approved action flow. Existing Google connections with only `tasks.readonly`, `calendar.events`, or `calendar.events.readonly` need to reconnect. A reconnect creates a new opaque connection generation, and any older import that finishes late is discarded. See [Provider connections](integrations.md).

The wider OAuth grant does not widen server behavior. New tasks require the destination and exact outgoing fields to be visible before `POST /api/v1/tasks`. Completing or reopening the displayed task through `POST /api/v1/tasks/:taskId/status` is the owner's approval. The worker changes status only, uses the imported ETag when present, and reads the task back. Test both paths with disposable tasks and inspect the recorded action and result.

The first run of this release authenticates an older token envelope and immediately reseals it against the new opaque connection generation. Rolling back to an image from before that migration cannot open the resealed token. The workspace and provider records remain intact, but Google and Microsoft may need to be reconnected after that rollback. Treat this as an explicit first-rollout tradeoff and verify connection state after any rollback. Jenkins reports the provider state after an automatic rollback when the older image exposes the integrations endpoint; otherwise inspect it manually.

Microsoft sign-in uses the `consumers` authority. The person who connects can
use an ordinary personal Outlook, Hotmail, or Microsoft account. Microsoft
still requires the operator to create an Entra app registration configured for
personal Microsoft accounts; deploying this repository cannot create or infer
that client registration.

## SQLite and backups

The workspace opens SQLite with WAL mode, normal synchronous writes (crash-safe in WAL), a 16 MB page cache, 64 MB mmap, and a five-second busy timeout. Keep one app replica and place the database, WAL, and shared-memory files on local disk. Do not use NFS or SMB for the live database.

The server writes `backups/focus-<UTC date>.sqlite` in the data directory a minute after startup and then every 24 hours. It uses `VACUUM INTO`, checks the copy and keeps the newest seven. `BACKUP_KEEP` changes how many it keeps, and `BACKUP_MAX_MB` skips the backup when the database is larger than that, 512 MB by default. These copies sit in the same volume as the live database, so keep another copy elsewhere.

To take your own backup of a running database, use SQLite's online backup API or `VACUUM INTO`. Validate the result with `PRAGMA quick_check`. Copying only `focus.sqlite` while WAL is active can omit recent transactions.

The database contains Google task rows, local plans and reminders, Inbox and job history, immutable approved command payloads, action receipts, compatibility records, provider records, and opaque connection generations. It does not establish a verified provider account name or email. The separate token-encryption key is required to use encrypted OAuth tokens after restore, so back it up through the existing secret-management process. Do not put it in the same archive as a database shared for debugging.

Before a destructive restore or volume deletion, stop the container and make a verified copy. `docker compose down -v` deletes the workspace volume and generated password.

## Push notification keys

The first startup creates `/data/vapid.json` with mode `0600`. Keep this file in the data volume and back it up with the SQLite workspace. Restoring the database without the same VAPID keys invalidates existing browser subscriptions.

The server records subscriptions and per-fire-time deliveries in SQLite, then checks due reminders once a minute. A reminder on a completed or deleted task is not sent, and comes back if the task is reopened. Delivery is best effort. In-tab reminders still work while the page is open, even if Web Push is unavailable or disabled.

On iPhone and iPad, add Fox Focus to the Home Screen before enabling device notifications. iOS does not offer Web Push permission to a regular browser tab.

## Deployment checks

After deploying a new image:

1. Check `/healthz` locally.
2. Verify anonymous `/api/v1/rows` and context requests receive `401`.
3. If `HERMES_STATUS_TOKEN_FILE` is configured, verify its bearer token can read context and changes but receives `401` from `/api/v1/rows`, task creation, task status, job settlement, and the compatibility task-status and task-proposal routes.
4. Sign in, inspect row state, and confirm it survives a restart.
5. Inspect integration freshness and any pending, failed, conflicting, or unknown action.
6. If task handling changed, test an approved Todoist create and a checkbox status change with disposable tasks. Confirm the create appears once and that both are read back.
7. If email sending is disabled, confirm `/api/v1/rows` reports `emailSendEnabled: false`. If it is enabled, run the exact-hash, receipt replay, and unknown-send reconciliation checks before using a real message.
8. If the legacy Hermes bridge is configured, verify an approved unadopted completion and confirm a migrated task receives `409` from that route.
9. If Web Push changed, subscribe a disposable browser, fire one reminder, and confirm the same reminder is not delivered twice.

GitHub Actions validates source independently. Jenkins remains the release authority. A `main` push reaches it through a GitHub webhook, with a ten-minute source poll as a missed-webhook fallback. Jenkins builds its own image, runs tests, checks an isolated candidate, and replaces only the app container. It does not depend on an image published to GitHub Container Registry.

The operator-owned Compose specification protects the data volume, read-only Hermes mount, and secret file mounts from source changes. Jenkins compares those mounts before and after replacement and rolls back the app container if its runtime checks fail. It does not recreate the reverse proxy, tunnel, database volume, or Hermes board.

No release process should package the SQLite file, password file, VAPID private key, Hermes database, Hermes token files, provider credentials, private source material, or decrypted token into an image or repository.
