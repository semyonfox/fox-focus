import type { InboxItem, InboxProposalContext } from './model.ts';
import type { InboxItemRow } from './row-model.ts';
import { isUniversityWork } from './workspace-rules.ts';
import { enrichInboxSource, normalizeInboxSourceContext, type SourceRecord } from './inbox-time.ts';

export function normalizeInboxProposalContext(input: InboxProposalContext): InboxProposalContext {
  return {
    ...(input.lane ? { lane: input.lane } : {}),
    ...(input.recommendation ? { recommendation: {
      outcome: input.recommendation.outcome, reason: input.recommendation.reason, nextStep: input.recommendation.nextStep,
    } } : {}),
    ...(input.existingHermesTaskId ? { existingHermesTaskId: input.existingHermesTaskId } : {}),
    ...(input.sourceContext ? { sourceContext: normalizeInboxSourceContext(input.sourceContext) } : {}),
  };
}

// a review decision belongs to this exact inbox row and is independent of execution
export function reviewItemFromRow(row: InboxItemRow, existing?: InboxItem): InboxItem {
  return {
    ...existing,
    id: row.id,
    title: row.title,
    summary: row.summary,
    source: row.source.kind === 'email' ? `Email · ${row.source.accountId}` : row.source.kind === 'hermes' ? 'Hermes' : 'Capture',
    actor: row.source.kind === 'capture' ? 'You' : 'Hermes',
    accent: existing?.accent ?? (isUniversityWork(row.title, row.summary) ? 'University' : 'Personal'),
    status: existing?.status ?? (row.state === 'resolved' ? 'handled' : row.state === 'waiting' ? 'waiting-on-agent' : 'new'),
  };
}

// Hermes can add or refresh items while a tab is open, so a save only carries the owner's review
// fields. Source content and items the tab has not seen come from the server copy
export function mergeInboxReview(
  current: readonly InboxItem[], edited: readonly InboxItem[], rows: readonly InboxItemRow[], records: readonly SourceRecord[],
): InboxItem[] | null {
  const currentById = new Map(current.map(item => [item.id, item]));
  const rowsById = new Map(rows.map(row => [row.id, row]));
  const editedById = new Map(edited.map(item => [item.id, item]));
  if (editedById.size !== edited.length) return null;
  const added = edited.filter(item => !currentById.has(item.id));
  if (added.some(item => !rowsById.has(item.id))) return null;
  return [...current, ...added].map(item => {
    const review = editedById.get(item.id);
    if (!review) return item;
    const row = rowsById.get(item.id);
    const previous = currentById.get(item.id);
    const source = enrichInboxSource(row ? reviewItemFromRow(row, previous) : item, records);
    return {
      ...source, status: review.status, lane: review.lane ?? source.lane, expiryRule: review.expiryRule,
      expiryApplied: review.expiryApplied, reviewDecision: review.reviewDecision,
    };
  });
}
