# Fox Focus

attribution: on

Fox Focus is a private, self-hosted life cockpit. Keep the product small: Google-backed tasks, local planning and reminders, a terse work Inbox, and read-only calendar context.

## Data and safety

Google Tasks owns task content and completion, including new tasks created through Fox Focus. Fox Focus owns local planning, deadlines, reminders, Inbox decisions, and execution records. Pending Google creations are commands awaiting confirmation, not local-only tasks. Google Calendar, Gmail, and Canvas remain authoritative for their records.

Never commit credentials, tokens, private email bodies, Canvas data, or database dumps.

Fox and the owner-token `/mcp` endpoint read context and make local Inbox and thread decisions only. Fox may settle its own thread on the owner's word. Neither gets a tool that writes to a provider or approves an action. `server/agent-worker.test.ts` and `server/mcp.test.ts` pin both tool lists.

External writes require a durable human-readable approval record identifying the owner, target account and record, exact before-and-after values, and approval time. For an owner-initiated Google task completion or reopen, the displayed task and explicit status control are the preview, and activating that control is approval with no second dialog. Task creation requires the destination list and exact outgoing fields to be visible before submission. Agent-proposed writes, bulk migrations, and conflicts with changed remote records require a separate exact preview and approval. Persist approval and the immutable command before dispatch. Keep pending and confirmed state separate. Email sending requires approval of the complete reply envelope and content and execution of the exact stored payload. Unknown create or send outcomes require reconciliation before any further attempt.

`server/providers.test.ts` pins every outbound write. Do not add send, delete, move, clear, calendar-edit, Microsoft-write, Canvas-submit or direct Gmail paths. Fox Focus never writes the Hermes SQLite database, which `server/hermes.test.ts` checks.

The existing `personal-tasks` board remains canonical until a migration is explicitly approved.

## Engineering

- Store instants in UTC and render user-facing dates in `Europe/Dublin`. Store date-only values as `YYYY-MM-DD` and test DST boundaries.
- Preserve provenance and stable external identifiers for imported data.
