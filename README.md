# Fox Focus

Fox Focus is a private, self-hosted task and time app. Google Tasks and Todoist hold the tasks. Fox Focus adds local planning, reminders, a calm Today view, read-only calendar context, and a terse Inbox for email decisions and work handed to Hermes.

The web app has five views.

- Today shows upcoming events, tasks, deadlines and the daily briefing.
- Tasks shows Google, Todoist and Hermes tasks and Linear issues as boards or one list, with local plans for Google and Todoist tasks.
- Calendar shows provider events and local blocks by day, week or month.
- Inbox shows incoming requests, decisions and work threads.
- Assistants shows conversations, routines and permissions for Fox and Hermes.

Task lists use the page scrollbar. Calendar keeps its date controls above a scrollable hourly grid.

## Ownership and safety

Google Tasks and Todoist own task content and completion. New tasks created through Fox Focus go to the Todoist inbox. Fox Focus owns local planning, deadlines, reminders, Inbox decisions, and execution records. Pending creations are commands awaiting confirmation, not local-only tasks. Google Calendar, Gmail, and Canvas remain authoritative for their records.

The existing Hermes `personal-tasks` board remains canonical until the owner approves a Todoist migration, after which Todoist is the canonical task list. Installing this version does not run a migration.

An owner checkbox click approves completing or reopening the displayed Google or Todoist task. Fox Focus records the exact status change and the version it was based on, applies only that status change, and reads the task back. New tasks show their Todoist account, destination, and outgoing fields before approval. If Todoist cannot be reached, the task stays saved in Fox Focus and is added when Todoist answers. A marker in the notes and a fixed command ID stop a lost answer from adding it twice.

Email sending is off by default. When enabled, the owner approves one immutable reply envelope; Hermes builds MIME and returns a receipt bound to the stored payload hash. An uncertain send becomes reconciliation-only and can never be resent by Fox Focus.

Fox Focus has no provider delete, Google move or clear, calendar write, Microsoft or Linear write, Todoist write other than an approved create, complete, reopen or migration, Canvas submission, direct Gmail access or Hermes database write path. Fox can settle its own thread when the owner says the work is finished.

## What is implemented

- Strict SQLite rows for tasks, plans, Inbox items, immutable draft revisions, durable actions, jobs, job updates, reminders, changes, freshness, and daily briefings.
- Google task imports with complete per-list snapshots, per-list and per-calendar failure isolation, source IDs, ETags, notes, parent, and position.
- Todoist task creation for manual, Inbox, and briefing flows, with retries that never add a task twice.
- Click-approved completion and reopening through a leased worker, `If-Match`, readback, restart recovery, superseding intents, and conflict review.
- A T3 Code-style Inbox with message-ID identity, owner-protected drafts, explicit decisions, keyboard actions, and likely-noise rows kept available.
- Hermes jobs with short progress, one-line questions and answers, owner review, send-back, accept, and drop. Hermes cannot settle a job or complete a linked task.
- Guarded email-send actions with exact envelopes, deterministic hashes, receipts, and unknown-outcome reconciliation. `EMAIL_SEND_ENABLED` defaults off.
- Expiring news and event briefings on Today. Save as task creates a Todoist task, and Remind me also creates a local timed reminder.
- Read-only Google Calendar, Microsoft Calendar, and Microsoft To Do adapters. Microsoft controls stay hidden from daily views while unconfigured.
- Native Todoist tasks. An API token imports projects, sections, active tasks and the last 30 days of completions as Fox Focus task rows with their own plans. The checkbox completes or reopens a task in Todoist after a readback. It stays hidden until a token is connected.
- Connect buttons for Todoist and Linear. Paste a personal API key once and Fox Focus checks it, stores it encrypted and starts syncing.
- Read-only Linear issues assigned to you, shown in Today when they are in progress or due, and in Tasks under the Linear source.
- An approved move to Todoist. It previews every open Google, Fox Focus and Hermes task with its target project, skips what Todoist already has, then copies the batch you approve and reads each task back.
- Remembered devices. One sign-in per browser keeps you signed in for 180 days.
- `/mcp` board and search tools: Todoist projects by section and Linear issues by state, plus search across every source.
- An owner-facing, resumable migration preview for native Fox tasks and `personal-tasks` board items. It is built and fixture-tested, not run against live data.
- Fox, an in-process Claude assistant that reads context, asks one question at a time and settles its own thread on the owner's word. It stays off until an API key file is mounted.
- Yes or no cards at the top of the Inbox. An agent with its own key asks one question with its pick and reason, you tap Yes or No with an optional note, and the agent reads the answer once.
- An optional owner-token `/mcp` endpoint for local Inbox and thread work from any MCP client.
- JSON request logs and optional Sentry error reporting with request data collection turned off.
- An Expo Android app in [`mobile/`](mobile/README.md) that shares the row clients and Inbox logic.
- Web Push reminders, an installable PWA, and an offline visual bundle. The bundle keeps the older review, Automations and History Inbox because it has no server threads.

## Run locally

The shortest path creates an empty local workspace without provider or Hermes configuration:

```bash
git clone https://github.com/semyonfox/fox-focus.git
cd fox-focus
docker build -t fox-focus .
docker volume create fox-focus-data
docker run --detach --name fox-focus \
  --publish 127.0.0.1:8789:8789 \
  --volume fox-focus-data:/data \
  fox-focus
docker exec fox-focus cat /data/workspace-password
```

Open `http://localhost:8789` and sign in as `fox` with the generated password. The password remains in the volume across container restarts. Do not share or commit it.

To stop the container:

```bash
docker stop fox-focus
```

Removing the container does not remove the named volume. Remove that volume only when you intend to discard the workspace and generated password.

### Build from source

Fox Focus needs Node 24 and pnpm 12.

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm test
pnpm build
pnpm start
```

The source build stores data in `./data` unless `DATA_DIR` is set. Retrieve the generated password from `./data/workspace-password`.

For an offline visual review:

```bash
pnpm bundle
```

This writes `dist/fox-focus.html`. It uses browser-only state and does not connect to the server, Hermes, or providers.

### File size hook

`pnpm install` points Git at `.githooks/`, whose pre-commit hook blocks staged files over 5,000 tokens (bytes / 4). Lockfiles, binaries, vendored and generated files are skipped. Files that were already too big live in `scripts/token-size-baseline.json` and may not grow. The baseline may only shrink. CI runs `--check` over every tracked file, because the hook misses `--no-verify` commits and PRs that merge past each other.

```bash
node scripts/check-token-size.mjs --list             # tracked files over the limit
node scripts/check-token-size.mjs --check            # what CI runs, also `pnpm lint:size`
node scripts/check-token-size.mjs --update-baseline  # lower entries after shrinking a file
```

## System shape

```text
Browser owner and Android app
  -> Today, Tasks, Calendar, Inbox, Assistants
  -> Basic-authenticated Hono API
  -> SQLite rows, immutable approvals and action payloads, and ordered changes

Google OAuth
  -> full paginated task-list snapshots and bounded calendar reads
  <- status-only changes, earlier approved task creates and the Hermes task migration

Todoist API token
  -> projects, sections, active tasks and recent completions
  <- approved task creates, status changes and migration creates

Linear API key
  -> read-only assigned issues

Hermes bearer API
  -> context and ordered changes
  <- Inbox upserts, job updates, email receipts, and briefings
  -> no owner decisions and no direct database access

Fox worker
  -> Claude API with read-only context tools
  <- questions and settlement of its own threads

MCP client
  -> owner token on /mcp, local Inbox and thread decisions only
  -> agent key on /mcp, posts yes or no cards and reads its own answers

Microsoft OAuth
  -> read-only calendar and To Do imports

Legacy personal-tasks bridge
  -> read-only during the unrun migration
```

The owner API uses HTTP Basic authentication in this single-owner release. Put it behind HTTPS or a private network if it leaves the local machine. Hermes uses one separate bearer token accepted only on its six documented routes.

## Primary APIs

- `GET /healthz` is the unauthenticated health check.
- `GET /api/v1/rows` returns current row state and feature capabilities.
- `GET /api/v1/task-destinations` and `POST /api/v1/tasks` drive approved Todoist creation.
- `POST /api/v1/tasks/:taskId/status` records an approved completion or reopen.
- Inbox item, draft, send, and job routes are owner-only.
- Migration preview, approval, and status routes are owner-only.
- The optional owner-only `/mcp` endpoint reads workspace context and manages local Inbox decisions and threads. See [MCP endpoint setup](docs/deployment.md#mcp-endpoint).
- `POST /api/v1/questions/:id/answer` is the only route that answers an agent's card, and it is owner-only.
- Hermes uses only `GET /api/v1/context`, `GET /api/v1/changes`, `PUT /api/v1/inbox/:proposalKey`, `POST /api/v1/requests/:id/claim`, `POST /api/v1/requests/:id/result`, and `PUT /api/v1/briefings/:day`.

Compatibility workspace, mirror, annotation, adoption, old task-action, task-status, and task-proposal routes remain until the live migration is verified. They are not the current ownership path. Fox Focus publishes no public API catalog, OpenAPI document or `llms.txt`.

## Documentation

- [Architecture](docs/architecture-plan.md)
- [Hermes integration contract](docs/hermes-task-sync-request.md)
- [Provider setup and boundaries](docs/integrations.md)
- [Self-hosting notes](docs/deployment.md)
- [Yes or no cards from agents](docs/agent-questions.md)
- [Android app](mobile/README.md)

Anonymous usage collection is off by default. A web build requires both
`VITE_ANONYMOUS_STATS_ENABLED=true` and an owner-provided
`VITE_ANONYMOUS_STATS_ENDPOINT` ending in `/v1/events`. Use HTTPS or a relative
path to a separately configured same-origin proxy. No endpoint is preselected.
The Sources drawer provides an opt-out; Global Privacy Control, Do Not Track,
and unreadable preferences also stop collection. Android collection remains off.

The optional payload contains only version, app, kind, fixed event name, surface,
and a fixed route category. It carries no task, email, account, input, URL, error
message, stack, identifier or exact timestamp. Requests omit credentials and
referrers, reject redirects, time out after two seconds, and have no retries or
persistent queue. Limits are 20 events per minute, 200 per app lifetime and one
request in flight, with repeated error categories suppressed for one minute.
The separate collector must discard raw events and request metadata, retain only
UTC daily aggregates for 30 days (counts) or 14 days (errors), and disable request
logs before collection is enabled. No collector is deployed by this project.
