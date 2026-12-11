# Fox Focus

attribution: on

- Google Tasks and Todoist own task content and completion. Fox Focus writes only owner-approved Google task creates and Google or Todoist status changes. Pending creates are commands awaiting confirmation, not local tasks. Google Calendar, Gmail and Canvas stay authoritative for their records.
- Fox, the in-process assistant, and the owner-token `/mcp` endpoint never get a tool that writes to a provider or approves an action. A typed reply in a thread is never approval. `server/agent-worker.test.ts` and `server/mcp.test.ts` check this.
- External writes require a durable human-readable approval record identifying the owner, target account and record, exact before-and-after values, and approval time. For an owner-initiated Google or Todoist task completion or reopen, the displayed task and explicit status control are the preview, and activating that control is approval with no second dialog. Task creation requires the destination list and exact outgoing fields to be visible before submission. Agent-proposed writes, bulk migrations, and conflicts with changed remote records require a separate exact preview and approval. Persist approval and the immutable command before dispatch. Keep pending and confirmed state separate. Email sending requires approval of the complete reply envelope and content and execution of the exact stored payload. Unknown create or send outcomes require reconciliation before any further attempt.
- No provider delete, move, clear, calendar write, Microsoft write, Todoist write other than complete or reopen, Canvas submit or direct Gmail access, and never write the Hermes SQLite database. `server/providers.test.ts` and `server/hermes.test.ts` check this.
- Never commit credentials, tokens, private email bodies, Canvas data or database dumps.
- The `personal-tasks` board stays canonical until a migration is explicitly approved.
- Store instants in UTC, render dates in `Europe/Dublin`, keep date-only values as `YYYY-MM-DD` and test DST boundaries.
