# Provider connections

Fox Focus uses server-side OAuth for Google Calendar, Google Tasks, Microsoft Calendar, and Microsoft To Do. Tokens are encrypted before SQLite storage and never returned to the browser. Todoist and Linear use a personal API key, read from a private file, an environment variable, or saved encrypted from Sources.

Google Tasks and Todoist own task content and completion. The only provider writes are Todoist task creation, Google or Todoist status changes, Google creates in an approved task migration, and the tasks and missing projects in an approved Todoist migration. Google Calendar and both Microsoft imports remain read-only. Fox Focus has no direct Gmail client; Hermes handles approved email sends under the separate contract in [Hermes integration contract](hermes-task-sync-request.md).

## Private configuration

Keep credentials and token keys outside the repository. The supplied container expects read-only files at these environment paths:

```dotenv
APP_BASE_URL=https://focus.example.test
GOOGLE_OAUTH_CLIENT_FILE=/run/secrets/fox-focus/google-client.json
MICROSOFT_OAUTH_CLIENT_FILE=/run/secrets/fox-focus/microsoft-client.json
OAUTH_TOKEN_KEY_FILE=/run/secrets/fox-focus/token-key
```

The private Compose setup maps host files through `GOOGLE_OAUTH_CLIENT_FILE_HOST`, `MICROSOFT_OAUTH_CLIENT_FILE_HOST`, and `OAUTH_TOKEN_KEY_FILE_HOST`. Configure only the providers in use. The token key is a 32-byte base64url value. Keep host files owner-readable and make mounted copies readable by the container's unprivileged `node` user without making them public.

Do not reuse or mount Hermes refresh tokens, browser profiles, or a directory containing unrelated secrets. Fox Focus obtains its own grant through its browser consent flow. It rejects token responses containing scopes it did not request.

## Google

Use an OAuth 2.0 Web application client and register this exact callback for the deployed origin:

```text
https://focus.example.test/api/v1/integrations/google/callback
```

Enable Google Calendar API and Google Tasks API. Fox Focus requests identity plus these API scopes:

```text
openid
email
https://www.googleapis.com/auth/calendar.calendarlist.readonly
https://www.googleapis.com/auth/calendar
https://www.googleapis.com/auth/tasks
```

The Google Tasks scope permits the two narrow write paths enforced by Fox Focus: create an approved task and complete or reopen an approved task. The Google Calendar scope permits reading and writing all calendars available to this Google account, including calendar configuration and sharing. Semyon has approved retaining any additional Google OAuth scopes returned from this account’s consent screen, including old grants; Fox Focus does not add APIs or executors for those scopes. This release still has no calendar-write endpoint or executor: a future calendar write needs an exact owner-approved action flow. The server does not expose title edits, task moves, list clears, task deletes, or bulk completion.

For a private Google app with an external consent screen, use the production publishing state when appropriate for the account. Refresh tokens from an external app left in Testing can expire after seven days. Public distribution would require a separate consent and verification review.

### Task destinations and area

Fox Focus discovers current Google task-list IDs. `listAreas` maps each list to a Fox Focus area; area is derived and is not stored on a task. New manual, Inbox, and briefing tasks go to [Todoist](#new-tasks), not to a Google list.

The creation screen shows the account, destination list, title, notes, and do-on date before submission. The action appends:

```text
Fox-Focus-ID: <nonce>
```

to the approved notes. A lost create response is reconciled by that exact nonce. Fox Focus never blindly inserts again after an unknown outcome.

Google's due value is date-only. Imports store it as `doOn`; they do not turn it into a deadline or midnight UTC instant. Notes, parent, position, source URL, ETag, and stable account, list, and task IDs are retained. Assigned Docs and Chat tasks remain read-only.

### Completion and reopening

The displayed task and checkbox are the preview. A click records owner approval, exact before and after status, expected task version, target IDs, ETag, and approval time before the worker runs.

The worker reads the same task, uses `If-Match` when an ETag exists, changes only status, and reads the task back. A changed remote record becomes a conflict. A newer owner intent supersedes an older queued or failed action; an operation that may have reached Google must first be reconciled.

### Import isolation

Google fetches a complete paginated snapshot for each task list. It never feeds an `updatedMin` delta into the path that marks absent tasks unavailable. Each Google task list and calendar has its own timeout and freshness record. A failed scope keeps its previous rows, while successful scopes can publish normally.

Connection-generation checks discard late results from a replaced authorization. Google writes and snapshot publication serialize for the affected list, so an import cannot overwrite a newly confirmed command.

## Microsoft

The Microsoft adapter is retained and read-only. It imports calendar context and To Do records but has no write path. Daily views hide Microsoft controls while the provider is unconfigured.

For a personal Microsoft account, create an Entra app registration for personal Microsoft accounts and register:

```text
https://focus.example.test/api/v1/integrations/microsoft/callback
```

Fox Focus uses the `consumers` authority and these delegated permissions:

```text
offline_access
Calendars.ReadBasic
Tasks.Read
```

Do not add application permissions or `Tasks.ReadWrite`. Microsoft refresh currently publishes a provider-wide snapshot rather than the per-list isolation used for Google, so do not treat a partial Microsoft refresh as independently fresh scope data.

## Todoist

Todoist owns its task content and completion. Fox Focus talks to the [Todoist API v1](https://developer.todoist.com/api/v1/) at `https://api.todoist.com/api/v1`. Its only writes are owner-approved `POST /tasks/{id}/close` and `/reopen`, one `item_add` command per approved new task through `POST /sync`, and the creates from an approved migration. There is no edit, move, or delete path.

### Token

The adapter stays hidden until a token is configured. The quick way is Sources, then Connect next to Todoist: paste a personal API token from Todoist under Settings, Integrations, Developer. Fox Focus checks it against `GET /user`, stores it AES-256-GCM encrypted under `OAUTH_TOKEN_KEY_FILE` in the `api_keys` table, and starts a sync. The key never goes back to the browser. Disconnect removes the saved key and keeps the imported rows.

A mounted file still works and wins over a saved key:

```dotenv
TODOIST_API_TOKEN_FILE=/run/secrets/fox-focus/todoist-token
```

With the supplied Compose file, set `TODOIST_API_TOKEN_FILE_HOST` to the absolute host path instead, as described in [Deployment](deployment.md#todoist).

`TODOIST_API_TOKEN` works for local runs. The file wins when both are set, and an empty file stops startup. A file or variable token is never stored in SQLite. No token is logged or sent to the browser. A rejected token shows as a failed refresh.

### Import

Every 15 minutes, on its own timer, and from the connection drawer's Refresh button, Fox Focus reads the user ID, projects, sections, all active tasks, and tasks completed in the last 30 days. Each one becomes a `tasks` row bound to Todoist, with a default plan the first time it is seen. Priority 4 starts as a high plan priority. The `todoist_tasks` table keeps the Todoist-only detail: section, labels, due time, and recurrence. Fixed-zone due times are stored as UTC instants and shown in `Europe/Dublin`. Floating due times keep Todoist's wall-clock time. Date-only dues stay `YYYY-MM-DD`.

A snapshot is published in one transaction, only when every page arrives and every task parses. A failure keeps the previous rows and shows the error in the drawer. It never touches Google or Microsoft data, because Todoist has its own timer and freshness record.

A task in neither the active nor the completed snapshot was deleted, moved to another account, or finished more than 30 days ago. Its row and plan stay, marked unavailable. It leaves the open lists, and a completed one stays in Done. Switching to a token for another Todoist account marks every row from the old account unavailable.

### New tasks

Every new manual, Inbox, and briefing task goes to the Todoist inbox. There is no project picker and no fallback to Google. The form shows the account, project ID, title, notes, and due date before the owner submits. Submitting stores the approval and the exact command before anything is sent. If Todoist is not connected or has never synced, the form says so and keeps the text.

If Todoist cannot be reached, rejects the key, or asks for a pause, the task stays in the list as "Waiting for Todoist" with its text. Fox Focus retries with a growing delay of up to five minutes until Todoist accepts it. A task Todoist refuses outright stops there and also keeps its text.

A create whose answer is lost is `unknown`. Fox Focus looks for the `Fox-Focus-ID` marker in active and completed tasks first. If it is not there, the same command is sent again with the same command ID. Todoist [runs a command ID once](https://developer.todoist.com/api/v1/#tag/Sync/Overview/Command-UUID) and remembers it for at least 14 days, so the repeat returns the first task. After 13 days Fox Focus stops and asks the owner to check. A sync that sees the task first joins it to the waiting row.

Google creates approved before this change still finish in Google.

### Complete and reopen

Todoist rows use the same approval path as Google tasks. Clicking the checkbox records an approval with the exact before and after status and a fingerprint of the title, description, due date, and parent. The worker then reads the task, and refuses with a conflict if any of those changed. Otherwise it sends close or reopen and reads the task back. The action settles only on a readback that shows the approved state. Close and reopen answer with no body, so a completed task is confirmed from the completed-tasks endpoint.

Closing a recurring task moves it to its next date and leaves it open, so Fox Focus settles that close on the advanced due date and keeps the row open. A second close would complete the next occurrence too, so a recurring close is sent at most once. If it cannot be confirmed, the action fails with a note to refresh and is never retried on its own. A task that has vanished fails without a write. Sync and approved writes run one at a time, so a snapshot read before a close cannot overwrite its readback.

### Views

Todoist rows appear in Today and Tasks beside Google tasks, with the Todoist source chip and a local plan. Tasks opens on Boards: one board per Todoist project, sections as columns, and one board per Linear project, workflow states as columns. List is the same tasks in a single column. The Tasks source filter has a Todoist option. Each Todoist project appears in List routing, so it can map to a Fox Focus area. Fox and `/mcp` can read Todoist rows but cannot complete them.

### Moving tasks to Todoist

Once Todoist is connected, Sources shows Move open tasks to Todoist. Preview reads Todoist live and lists every open Google task, Fox Focus task and native Hermes card. Hermes cards that mirror a Google task are left to the Google copy. Each one maps to the Todoist project with the same name as its Google list or Fox Focus area, ignoring case, or to a new project with that name. A task whose title Todoist already has, or that repeats an earlier title in the batch, is skipped and listed with the reason.

Approve sends the preview's hash. The server rebuilds the preview and refuses if anything changed, then stores the approval text and every item before the first create. Each create carries a `Fox-Focus-ID` nonce line in its description and is read back. A create without a confirmed answer is marked unknown and, on the next run, looked up by its nonce before anything is sent again. Unfinished runs resume every 15 minutes. Originals are never completed or removed.

## Linear

Linear is read-only. Connect it from Sources with a personal API key from Settings, Security and access, or mount `LINEAR_API_KEY_FILE`. Fox Focus sends only GraphQL `query` documents to `https://api.linear.app/graphql` and reads issues assigned to you that are not completed or canceled: identifier, title, description, state, team, project, cycle, labels, priority, due date and URL. The snapshot replaces the last one only when every page parses, and a failure keeps the previous issues.

Issues appear in Tasks under the Linear source. On Boards each project or team is its own board and the workflow state is the column. Today lists issues that are in progress or due today or earlier. Titles link to Linear.

## Email and Hermes

Fox Focus does not connect to Gmail. Hermes may upsert structured email Inbox items, but message identity is account plus message ID and the thread ID is context only. An owner-approved send stores the exact reply envelope and base64url SHA-256 payload hash, not MIME. Hermes claims that action, builds MIME deterministically, and returns a hash-bound receipt.

`EMAIL_SEND_ENABLED` defaults off. When set to `true`, server startup also requires `HERMES_STATUS_TOKEN_FILE`. Leave sending off until the executor passes the golden hash, thread, receipt replay, and unknown-outcome reconciliation checks. The exact route and hash contract is in [Hermes integration contract](hermes-task-sync-request.md).

## Migration boundary

The migration preview for native Fox tasks and the Hermes `personal-tasks` board is built but has not been approved or run against live data. The board remains canonical until that happens. The preview can bind a mirrored task to its existing Google ID or queue a nonce-protected create, while preserving local plans and reminders.

Keep the read-only Hermes mirror, annotations, completion bridge, and `fox-focus-sync` plugin until the owner verifies every live mapping, Google readback, reminder, and unknown outcome. Remove those active legacy paths only after verified cutover. Fox Focus never writes the Hermes SQLite database.

## Live verification

Use disposable records before trusting a real connection:

- confirm every create shows the exact account, list, and outgoing fields;
- confirm a lost create response reconciles by nonce without a second insert;
- confirm a checkbox writes only status, honors the ETag, and reads back;
- confirm one failed Google list or calendar retains its rows without blocking another scope;
- confirm an expired email send is reconciliation-only and can never be sent again;
- confirm a failed Todoist refresh keeps its previous tasks and leaves Google imports untouched;
- confirm no provider delete, move, clear, calendar write, Microsoft write, Todoist write other than an approved create, close, reopen or migration, direct Gmail request, or Hermes database write occurs.
