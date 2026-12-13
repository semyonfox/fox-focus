export function createRefreshGate() {
  let inflight: Promise<void> | null = null;
  let rerun = false;
  let pending: (() => Promise<void>) | null = null;

  const run = (job: () => Promise<void>): Promise<void> => {
    pending = job;
    if (inflight) {
      rerun = true;
      return inflight;
    }
    inflight = (async () => {
      do {
        rerun = false;
        const next = pending;
        pending = null;
        if (next) await next();
      } while (rerun && pending);
    })().finally(() => {
      inflight = null;
    });
    return inflight;
  };

  return { run };
}
