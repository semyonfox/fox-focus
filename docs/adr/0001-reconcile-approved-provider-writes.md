# ADR-0001 Reconcile the approved write by identity

A provider response can be lost after a write commits. Keep the approved command separate from the current provider record. The adapters accept an injected fetch and leave credential storage, approval and scheduling to their callers. They expose only the allowed operations.

- **Google create.** Attach the approved nonce as an exact notes line. Once POST starts, an ambiguous outcome must be reconciled by that nonce before considering another insert. The worker and list import use the same settlement logic.
- **Google status.** Read the exact task, compare the approved fingerprint and send only the status with the fresh ETag in `If-Match`. This catches edits between the preflight and PATCH. Ignore version changes only when the approved content still matches. Approvals without a fingerprint remain strict about the ETag. Verify the status through readback.
- **Hermes completion.** A local timeout cannot cancel the remote SQLite write. Even an unchanged readback may mean it is waiting on the SQLite writer. Keep the approval unresolved and check for the durable receipt on later polls. Replay only the same idempotency key. A valid response or receipt proves what the approval committed even if the task was edited again later.
- **Task migration.** Create a completed legacy task as open, confirm the create, then dispatch a separately recorded completion. Keep the approved action pending while its Google target is still open. Match mirrors by stable source IDs. Show both records if current completion states disagree so an unfinished task remains visible.

See the [integration contracts](../integrations.md#completion-and-reopening) for what the owner approves.
