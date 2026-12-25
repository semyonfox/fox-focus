const longestWaitMs = 5_000;

function whenReady<T>(find: () => T | null, run: (found: T) => void): void {
  const attempt = () => {
    const found = find();
    if (found === null) return false;
    run(found);
    return true;
  };
  if (attempt()) return;
  const observer = new MutationObserver(() => { if (attempt()) stop(); });
  const timeout = window.setTimeout(() => observer.disconnect(), longestWaitMs);
  const stop = () => { observer.disconnect(); window.clearTimeout(timeout); };
  observer.observe(document.body, { childList: true, subtree: true });
}

// two frames, so it lands after the view's own heading focus
const afterViewFocus = (run: () => void) => window.requestAnimationFrame(() => window.requestAnimationFrame(run));

export function revealSection(id: string): void {
  whenReady(() => document.getElementById(id), (section) => afterViewFocus(() => {
    section.scrollIntoView({ block: "start" });
    section.tabIndex = -1;
    section.focus({ preventScroll: true });
  }));
}

export function focusWhenReady(find: () => HTMLElement | null): void {
  whenReady(find, (element) => afterViewFocus(() => element.focus()));
}
