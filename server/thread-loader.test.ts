import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { ThreadEntry } from '../src/row-model.ts';
import { createThreadLoader } from '../src/thread-loader.ts';

function entry(text: string): ThreadEntry[] {
  return [{ seq: 1, role: 'assistant', kind: 'message', text, options: [], url: null, at: '2026-11-04T10:00:00.000Z' }];
}

function manualLoads() {
  const calls: Array<{ id: string; ok: (text: string) => void; fail: () => void }> = [];
  const load = (id: string) => new Promise<ThreadEntry[]>((resolve, reject) => {
    calls.push({ id, ok: text => resolve(entry(text)), fail: () => reject(new Error('offline')) });
  });
  return { calls, load };
}

test('a transient failure recovers while the job version stays the same', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { calls, load } = manualLoads();
  const loader = createThreadLoader(load, [1_000]);
  loader.sync([{ id: 'job', stamp: '1' }]);
  calls[0]?.fail();
  await setImmediate();
  loader.sync([{ id: 'job', stamp: '1' }]);
  assert.equal(calls.length, 1);
  t.mock.timers.tick(1_000);
  await setImmediate();
  calls[1]?.ok('hello');
  await setImmediate();
  assert.deepEqual(loader.threads().job, { stamp: '1', entries: entry('hello'), failed: false });
});

test('a load that keeps failing stops, keeps the last transcript and can be retried by hand', async () => {
  const { calls, load } = manualLoads();
  const loader = createThreadLoader(load, []);
  loader.sync([{ id: 'job', stamp: '1' }]);
  calls[0]?.ok('old');
  await setImmediate();
  loader.sync([{ id: 'job', stamp: '2' }]);
  calls[1]?.fail();
  await setImmediate();
  assert.deepEqual(loader.threads().job, { stamp: '2', entries: entry('old'), failed: true });

  loader.retry('job');
  loader.sync([]);
  loader.sync([{ id: 'job', stamp: '2' }]);
  assert.equal(calls.length, 4);
  calls[3]?.ok('new');
  await setImmediate();
  assert.deepEqual(loader.threads().job, { stamp: '2', entries: entry('new'), failed: false });
});

test('a late reply for an older version or an unselected job is dropped', async () => {
  const { calls, load } = manualLoads();
  const loader = createThreadLoader(load, []);
  loader.sync([{ id: 'a', stamp: '1' }]);
  loader.sync([{ id: 'a', stamp: '2' }]);
  calls[1]?.ok('current');
  calls[0]?.ok('stale');
  loader.sync([{ id: 'a', stamp: '2' }, { id: 'b', stamp: '1' }]);
  await setImmediate();
  loader.sync([{ id: 'a', stamp: '2' }]);
  calls[2]?.ok('unselected');
  await setImmediate();
  assert.deepEqual(loader.threads(), { a: { stamp: '2', entries: entry('current'), failed: false } });
});
