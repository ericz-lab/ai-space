/**
 * The chat's watch streams (`GET …/agents/watch`, docs/runtimes.md#background-work) held only while
 * the page is visible. Each open stream holds one connection for as long as it stays open, and a
 * browser keeps at most six HTTP/1.1 connections per host: six panel tabs on a plain `http://`
 * origin (loopback, LAN, an SSH forward) used to leave every further request hanging. A hidden tab
 * now lets its stream go and opens a new one when shown again.
 */

/** How long a hidden page keeps its stream: a glance at another tab or window and back costs no reconnect. */
export const HIDDEN_GRACE_MS = 5000;

/**
 * Calls `open` while the page is visible and the close it returns once the page has been hidden for
 * `graceMs`; becoming visible again cancels a pending close, or opens at once. Returns the cleanup
 * for a `useEffect`.
 */
export function openWhileVisible(open: () => () => void, graceMs = HIDDEN_GRACE_MS, doc: Document = document): () => void {
  let close: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const shut = () => {
    cancel();
    close?.();
    close = undefined;
  };
  const sync = () => {
    if (doc.hidden) {
      if (close && timer === undefined) timer = setTimeout(shut, graceMs);
      return;
    }
    cancel();
    close ??= open();
  };
  sync();
  doc.addEventListener("visibilitychange", sync);
  return () => {
    shut();
    doc.removeEventListener("visibilitychange", sync);
  };
}

type Source = Pick<EventSource, "close"> & { onopen: ((e: Event) => unknown) | null; onmessage: ((e: MessageEvent) => unknown) | null; onerror: ((e: Event) => unknown) | null };

/**
 * One watch stream while the page is visible. Its news goes to `news`. Each time a stream opens
 * after a gap (the page was hidden, or the network dropped it and EventSource came back), `resync`
 * gets the gap's length in seconds: the server replays the runs going now and every conversation's
 * job list on connect, but a run that started and ended within the gap is in neither.
 */
export function watchWhileVisible(
  url: string,
  on: { news: (news: unknown) => void; resync: (gapS: number) => void },
  opts: { graceMs?: number; doc?: Document; source?: (url: string) => Source; now?: () => number } = {},
): () => void {
  const now = opts.now ?? Date.now;
  const make = opts.source ?? ((u: string) => new EventSource(u));
  let gapSince: number | null = null; // null: no gap known (the first connect)
  return openWhileVisible(
    () => {
      const es = make(url);
      es.onopen = () => {
        if (gapSince !== null) on.resync(Math.ceil((now() - gapSince) / 1000));
        gapSince = null;
      };
      es.onerror = () => {
        gapSince ??= now();
      };
      es.onmessage = (e) => {
        try {
          on.news(JSON.parse(String(e.data)));
        } catch {
          /* a frame we do not know */
        }
      };
      return () => {
        es.close();
        gapSince ??= now();
      };
    },
    opts.graceMs,
    opts.doc,
  );
}
