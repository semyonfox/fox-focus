# ADR-0002 Limit credentials and diagnostics at the boundary

OAuth credentials come from individually mounted, read-only host files. Keep them outside the repository. Mounting a whole provider state directory would give Fox Focus unrelated credentials. A missing provider credential leaves that provider unavailable.

An OAuth attempt must be persisted before redirect and consumed by a conditional one-row update before exchanging its code. Store a hash of the random state, and encrypt the PKCE verifier separately from the token envelope because the verifier ends at the callback. Reject a second callback even if its preliminary validation passed.

Bind token ciphertext to its connection generation. For older envelopes, authenticate once with the provider name and immediately reseal against the migrated generation. A fresh code grant may represent a different account. It needs its own refresh token, unlike a refresh response that omits an unchanged token. Keep scopes already granted by Google's consent screen. Adding an operation still requires an explicit application capability and approval flow.

Keep existing eight-character owner passwords bootable. New generated passwords have 43 characters, and the operator guide requires at least 24. Browser writes require the owner origin. Non-browser Basic auth clients send no Origin. The Hermes bridge fails closed without its configured service credential.

Provider errors can quote private records, and OAuth callback URLs can contain codes. Expose a generic OAuth error to browsers. Log matched routes, error types and safe status codes. Sentry may receive stack and source context, with request content, locals and Anthropic prompt and reply instrumentation disabled. See [the deployment guide](../deployment.md#logs-and-errors) for the diagnostic fields.
