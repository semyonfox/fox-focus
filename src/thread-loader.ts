import { loadJobThread } from "./inbox-client.ts";
import type { ThreadEntry } from "./row-model.ts";

type WantedThread = { id: string; stamp: string };
type LoadedThread = { stamp: string | null; entries: ThreadEntry[] | null; failed: boolean };
type LoadedThreads = Readonly<Record<string, LoadedThread>>;

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

// polling an unchanged job never asks for its thread again, so a failed load has to be retried here
export function createThreadLoader(load = loadJobThread, retryDelaysMs: readonly number[] = [1_000, 4_000, 10_000]) {
  let threads: LoadedThreads = {};
  const running = new Map<string, { stamp: string; controller: AbortController }>();
  const listeners = new Set<() => void>();

  function publish(id: string, thread: LoadedThread): void {
    threads = { ...threads, [id]: thread };
    for (const listener of listeners) listener();
  }

  function cancel(id: string): void {
    running.get(id)?.controller.abort();
    running.delete(id);
  }

  async function run({ id, stamp }: WantedThread): Promise<void> {
    cancel(id);
    const controller = new AbortController();
    const { signal } = controller;
    running.set(id, { stamp, controller });
    const previous = threads[id];
    // no stamp until this load ends, so a cancelled retry is not mistaken for a finished one
    if (previous?.failed) publish(id, { ...previous, stamp: null, failed: false });
    let entries: ThreadEntry[] | null = null;
    for (let attempt = 0; entries === null; attempt += 1) {
      try { entries = await load(id, signal); } catch {}
      if (signal.aborted) return;
      if (entries !== null) break;
      const delay = retryDelaysMs[attempt];
      if (delay === undefined) break;
      await wait(delay, signal);
      if (signal.aborted) return;
    }
    running.delete(id);
    publish(id, { stamp, entries: entries ?? threads[id]?.entries ?? null, failed: entries === null });
  }

  return {
    threads: () => threads,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    sync(wanted: readonly WantedThread[]): void {
      const ids = new Set(wanted.map(({ id }) => id));
      for (const id of running.keys()) if (!ids.has(id)) cancel(id);
      for (const thread of wanted) {
        if (threads[thread.id]?.stamp === thread.stamp || running.get(thread.id)?.stamp === thread.stamp) continue;
        void run(thread);
      }
    },
    retry(id: string): void {
      const thread = threads[id];
      if (thread?.failed && thread.stamp !== null) void run({ id, stamp: thread.stamp });
    },
  };
}
