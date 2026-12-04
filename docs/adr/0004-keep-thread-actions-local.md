# ADR-0004 Keep thread actions local

Settling a thread records that its work is dealt with. Updating the linked task uses its own checkbox approval. Setting a local plan does not send anything to Google. A new task has a separate preview of its exact destination and fields.

Route request threads linked to a task or email to Hermes, which can read their source context. Route unlinked questions to Fox when it is available. Keep one unresolved request per linked item. The owner-token MCP endpoint exposes the same read and thread boundaries over stateless JSON responses. For settled email requests, keep the old request key addressable even when the sidebar folds the request into its email thread.

Fox stores its transcript on the server. Refresh the displayed transcript when the job version changes and replay supported provider message blocks after a worker restarts. Keep Hermes answers within its one-line, 280-character contract and display its progress timeline in the same conversation UI. A review decision belongs to the exact Inbox row and is independent of whether an action executed.

See [the job lifecycle](../architecture-plan.md#inbox-and-jobs) for the state transitions.
