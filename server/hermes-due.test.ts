import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HermesFeed, HermesTask } from '../src/hermes-model.ts';
import { hermesDueOn } from '../src/model.ts';
import { hermesTaskProjection } from '../src/task-sources.ts';
import { buildTaskMigrationPreview } from './task-migration.ts';
import type { GoogleTaskDestinationCatalogue } from './integrations.ts';
import { openStore } from './store.ts';

const ACCOUNT_ID = 'google-subject-1';
const LIST_ID = 'university-list';

test('Hermes weekday labels resolve across New Year instead of the current calendar year', () => {
  assert.equal(hermesDueOn('Sat 2 Jan', '2026-12-30'), '2027-01-02');
  assert.equal(hermesDueOn('Thu 31 Dec', '2026-12-30'), '2026-12-31');
  assert.equal(hermesDueOn('Sat 2 Jan', '2027-01-03'), '2027-01-02');
  assert.equal(hermesDueOn('Fri 2 Jan', '2026-12-30'), '2026-01-02');
  assert.equal(hermesDueOn('Wed 2 Jan', '2026-12-30'), null);
  assert.equal(hermesDueOn('Sun 29 Mar', '2026-03-20'), '2026-03-29');
  assert.equal(hermesDueOn('2026-12-14', '2026-12-11'), '2026-12-14');
  assert.equal(hermesDueOn('2026-02-30', '2026-12-11'), null);
});

function hermesTask(id: string, due: string): HermesTask {
  return {
    id, title: `Task ${id}`, status: 'todo', priority: 2, createdAt: '2026-12-01T09:00:00.000Z',
    updatedAt: '2026-12-01T09:00:00.000Z', version: 1, owner: 'human', source: 'Unsorted',
    parentTitle: null, sourceProvider: null, sourceExternalId: null, sourceDueOn: null,
    sourceStatus: null, sourceContainerId: null, sourceContainerName: null, sourceMatchUnique: false,
    area: 'University', localState: 'up-next', duration: '30 min', due, scheduledAt: null,
    reminderMode: 'none', reminderFireAt: null, annotationUpdatedAt: null,
  };
}

test('a saved relative deadline stays on the day it meant and then becomes overdue', () => {
  const due = (label: string, today: string) => {
    const projected = hermesTaskProjection({ ...hermesTask('t', label), annotationUpdatedAt: '2026-12-20T23:30:00.000Z' }, today);
    return [projected.due, projected.dueOn];
  };
  assert.deepEqual(due('Tomorrow', '2026-12-20'), ['Tomorrow', '2026-12-21']);
  assert.deepEqual(due('Tomorrow', '2026-12-21'), ['Today', '2026-12-21']);
  assert.deepEqual(due('Today', '2026-12-24'), ['20 Dec', '2026-12-20']);
  assert.deepEqual(due('Friday', '2026-12-25'), ['Today', '2026-12-25']);
  assert.deepEqual(due('2026-12-25', '2026-12-24'), ['Tomorrow', '2026-12-25']);
  assert.deepEqual(due('Waiting', '2026-12-24'), ['Waiting', undefined]);
});

test('a migration preview keeps the New Year weekday and blocks a label that matches no nearby date', () => {
  const store = openStore(':memory:');
  try {
    const catalogue: GoogleTaskDestinationCatalogue = {
      accountId: ACCOUNT_ID,
      connectionGeneration: 'generation-1',
      destinations: [{
        accountId: ACCOUNT_ID, listId: LIST_ID, name: 'University', area: 'University',
        fallback: false, fresh: true, explicitMapping: true,
      }],
      fallbackListId: null,
    };
    const feed: HermesFeed = {
      state: 'connected',
      checkedAt: '2026-12-30T12:00:00.000Z',
      board: {
        slug: 'personal-tasks', name: 'Personal tasks', total: 2, sources: [],
        tasks: [hermesTask('next-year', 'Sat 2 Jan'), hermesTask('mismatch', 'Wed 2 Jan')],
      },
    };
    const preview = buildTaskMigrationPreview(store, catalogue, feed, '2026-12-30T12:00:00.000Z');
    const kept = preview.items.find(item => item.sourceKey === 'hermes:personal-tasks:next-year');
    assert.equal(kept?.plan.deadlineOn, '2027-01-02');
    assert.equal(
      preview.blockers.some(blocker => blocker.sourceKey === 'hermes:personal-tasks:mismatch' && blocker.code === 'planning_conflict'),
      true,
    );
  } finally { store.close(); }
});
