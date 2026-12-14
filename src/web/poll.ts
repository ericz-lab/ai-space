/**
 * Calls `tick` every `ms` while the page is visible: a hidden tab stops asking, and becoming visible
 * again calls `tick` at once and restarts the period. The first call is the caller's, as before.
 * With `focus` (the window), its focus event calls `tick` too while the page is visible: back from
 * another window of the same screen, where nothing changes the page's visibility.
 * Returns the cleanup for a `useEffect`.
 */
export function pollWhileVisible(tick: () => unknown, ms: number, doc: Document = document, focus?: EventTarget): () => void {
  let timer: ReturnType<typeof setInterval> | undefined;
  const start = () => {
    if (timer === undefined) timer = setInterval(tick, ms);
  };
  const stop = () => {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  };
  const sync = () => {
    if (doc.hidden) return stop();
    if (timer !== undefined) return;
    void tick();
    start();
  };
  const focused = () => {
    if (!doc.hidden) void tick();
  };
  if (!doc.hidden) start();
  doc.addEventListener("visibilitychange", sync);
  focus?.addEventListener("focus", focused);
  return () => {
    stop();
    doc.removeEventListener("visibilitychange", sync);
    focus?.removeEventListener("focus", focused);
  };
}
