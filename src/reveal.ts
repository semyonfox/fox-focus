const longestWaitMs = 5_000;

/** scrolls to a section and focuses it, waiting for one that is still loading */
export function revealSection(id: string): void {
  const show = () => {
    const section = document.getElementById(id);
    if (!section) return false;
    section.scrollIntoView({ block: "start" });
    section.tabIndex = -1;
    section.focus({ preventScroll: true });
    return true;
  };
  if (show()) return;
  const observer = new MutationObserver(() => { if (show()) stop(); });
  const timeout = window.setTimeout(() => observer.disconnect(), longestWaitMs);
  const stop = () => { observer.disconnect(); window.clearTimeout(timeout); };
  observer.observe(document.body, { childList: true, subtree: true });
}
