import { createHash } from 'node:crypto';

// ADR-0001
export function taskCompletionFingerprint(task: {
  title: string;
  notes: string | null;
  state: 'open' | 'completed';
  dueOn: string | null;
  parentId: string | null;
}): string {
  return createHash('sha256').update(JSON.stringify([
    task.title, task.notes ?? '', task.state, task.dueOn, task.parentId,
  ])).digest('base64url');
}
