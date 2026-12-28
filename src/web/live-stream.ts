/**
 * One connection to an event stream of the Space, read so that its silence is noticed
 * (docs/panel.md#following-over-a-poor-network). A phone's network can leave a socket open that
 * nothing will ever come through again, and the browser does not say so. The Space writes a comment
 * line at least every 25 s on every stream, but an `EventSource` keeps comments to itself: so the
 * streams are read by `fetch`, where every byte is seen.
 */

/** A stream that brought nothing for this long is dead: two beats did not come. */
export const SILENT_MS = 45_000;
/** The longest time between two beats of a live stream, with the network's own delay. */
const BEAT_MS = 27_000;
/** After the page slept or the network changed: what a live connection held back is here within this. */
const PROBE_MS = 2_000;
/** A timer this late did not measure silence: the page was suspended. */
const LATE_MS = 5_000;

/**
 * Calls `wake` when there is reason to look at the network again: `network` when it changed (online,
 * offline), else the page is shown again. Returns what ends it.
 */
export function onWake(wake: (network: boolean) => void): () => void {
  const page = typeof document === "undefined" ? undefined : document;
  const win = typeof window === "undefined" ? undefined : window;
  const changed = () => wake(true);
  const shown = () => page?.hidden || wake(false);
  win?.addEventListener("online", changed);
  win?.addEventListener("offline", changed);
  win?.addEventListener("pageshow", shown);
  page?.addEventListener("visibilitychange", shown);
  return () => {
    win?.removeEventListener("online", changed);
    win?.removeEventListener("offline", changed);
    win?.removeEventListener("pageshow", shown);
    page?.removeEventListener("visibilitychange", shown);
  };
}

/**
 * Calls `dead` once a connection has been silent for `SILENT_MS`; `heard` is called with each sign of
 * life. Time the page was suspended is not silence, and a changed network may have taken the
 * connection with it: then the connection has a moment to bring what was held back for it (a beat it
 * should have had by then), and is dead when nothing comes.
 */
function watchSilence(dead: () => void): { heard: () => void; heardAt: () => number; stop: () => void } {
  let heardAt = Date.now();
  let probing = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = (ms: number) => {
    clearTimeout(timer);
    const due = Date.now() + ms;
    timer = setTimeout(() => (!probing && Date.now() - due > LATE_MS ? probe(PROBE_MS) : dead()), ms);
  };
  const probe = (ms: number) => {
    if (probing) return;
    probing = true;
    wait(ms);
  };
  const unwake = onWake((network) => probe(network ? PROBE_MS : Math.max(PROBE_MS, heardAt + BEAT_MS - Date.now())));
  wait(SILENT_MS);
  return {
    heard: () => {
      heardAt = Date.now();
      probing = false;
      wait(SILENT_MS);
    },
    heardAt: () => heardAt,
    stop: () => {
      clearTimeout(timer);
      unwake();
    },
  };
}

const aborted = () => new DOMException("The operation was aborted.", "AbortError");

/** What `readStream` is given. */
export type StreamReader = {
  signal?: AbortSignal;
  /** The request. A silent one is given up like a silent stream, unless it is `once`: one that must not be sent again. */
  open: (signal: AbortSignal) => Promise<Response>;
  once?: boolean;
  /** The answer, before its body is read; what it throws ends the reading. */
  onOpen: (r: Response) => void | Promise<void>;
  /** The next piece of the stream; true ends the reading. */
  onText: (text: string) => boolean | void;
};

/**
 * Read one connection to its end. Resolves when it ended or fell silent, with the time it was last
 * heard; rejects when it could not be had or broke, and with an `AbortError` once `signal` aborts.
 */
export async function readStream({ signal, open, once, onOpen, onText }: StreamReader): Promise<{ heardAt: number }> {
  if (signal?.aborted) throw aborted();
  const ctrl = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let ended: "left" | "silent" | undefined;
  let giveUp = () => {};
  const given = new Promise<never>((_, reject) => (giveUp = () => reject(aborted())));
  given.catch(() => {});
  const end = (why: "left" | "silent") => {
    ended ??= why;
    giveUp();
    reader?.cancel().catch(() => {});
    ctrl.abort();
  };
  const leave = () => end("left");
  signal?.addEventListener("abort", leave);
  let quiet = once ? undefined : watchSilence(() => end("silent"));
  try {
    const r = await Promise.race([open(ctrl.signal), given]);
    quiet ??= watchSilence(() => end("silent"));
    quiet.heard();
    await onOpen(r);
    if (!r.body) return { heardAt: quiet.heardAt() };
    reader = r.body.getReader();
    const dec = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done || ended) break;
      quiet.heard();
      if (onText(dec.decode(value, { stream: true }))) break;
    }
    if (ended === "left") throw aborted();
    return { heardAt: quiet.heardAt() };
  } catch (e) {
    if (ended === "left") throw aborted();
    if (ended === "silent" && quiet) return { heardAt: quiet.heardAt() };
    throw e;
  } finally {
    quiet?.stop();
    signal?.removeEventListener("abort", leave);
    reader?.cancel().catch(() => {});
  }
}
