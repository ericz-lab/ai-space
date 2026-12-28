import { Refused, keepStream } from "./live-stream.ts";
import { SseParser } from "./run-follow.ts";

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

/**
 * One watch stream while the page is visible. Its news goes to `news`. Each time a stream opens
 * after a gap (the page was hidden, or the network dropped it), `resync` gets the seconds since the
 * last one was heard: the Server replays the runs going now and every conversation's job list on
 * connect, but a run that started and ended within the gap is in neither. One the Space refuses is
 * asked for again when the page is next shown.
 */
export function watchWhileVisible(
  url: string,
  on: { news: (news: unknown) => void; resync: (gapS: number) => void },
  opts: { graceMs?: number; doc?: Document } = {},
): () => void {
  let heardAt: number | null = null; // null: no stream has opened yet
  return openWhileVisible(
    () => {
      const ctrl = new AbortController();
      const parser = new SseParser();
      keepStream({
        path: url,
        signal: ctrl.signal,
        open: (signal) => fetch(url, { signal, headers: { accept: "text/event-stream" } }),
        onOpen: (r) => {
          // An older Space answers a path it does not know with its page.
          if (!r.headers.get("content-type")?.startsWith("text/event-stream")) throw new Refused("not a stream", r.status);
          parser.reset();
          const gap = heardAt === null ? null : Date.now() - heardAt;
          heardAt = Date.now();
          if (gap !== null) on.resync(Math.ceil(gap / 1000));
        },
        onText: (text) => {
          heardAt = Date.now();
          for (const news of parser.push(text)) on.news(news);
          return undefined;
        },
      }).catch(() => {}); // refused, or let go
      return () => ctrl.abort();
    },
    opts.graceMs,
    opts.doc,
  );
}
