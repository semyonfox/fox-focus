# ADR-0003 Preserve date and snapshot boundaries

A date-only value belongs to the provider's civil day. Keep it as `YYYY-MM-DD` without interpreting midnight as UTC. Reject Dublin wall times in the spring gap or repeated autumn hour if the owner supplies no disambiguating instant. Keep older ambiguous plans on their saved day until the owner sets an exact time. Older Hermes deadline labels remain sortable by recognising Fox Focus's own labels.

Google forbids `timeMin` and `timeMax` with a sync token. Poll the bounded view separately and seed its incremental counterpart only with an unbounded snapshot. A rolling snapshot drops records outside the window. Failed or bounded reads cannot prove absence beyond what they observed.

Microsoft To Do due dates use the calendar date from the supplied zone. Calendar all-day records use the Dublin zone requested from Graph. Completion timestamps may carry Windows zone names, so use task status without manufacturing a UTC timestamp. Graph's `calendarView` cannot select `lastModifiedDateTime` in the narrow field projection. Keep that projection so the app does not fetch event bodies. Compare decoded pagination endpoints because Graph can escape IDs differently on a next link. Every other endpoint remains out of scope.

The workspace document keeps legacy data such as local calendar blocks, while provider records live in separate tables outside the workspace PUT route. Hermes reminders start only after the mirror is confirmed fresh or explicitly stale. Retain the last good mirror's delivery keys when polling fails or is disabled, without sending reminders from the stale records.
