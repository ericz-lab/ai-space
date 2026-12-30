/**
 * What the page follows of the Space, over a network that comes and goes
 * (docs/panel.md#following-over-a-poor-network): a stream's silence is noticed (`readStream`), and
 * one that ended is had again for as long as it is wanted (`keepStream`). A phone's network can leave
 * a socket open that nothing will ever come through again, and the browser does not say so. The Space
 * writes a comment line at least every 25 s on every stream, but an `EventSource` keeps comments to
 * itself: so the streams are read by `fetch`, where every byte is seen.
 */
import { fieldsOrNull } from "../space/decode.ts";
import { type Wanted, connection } from "./connection.ts";
import { fetchEarly } from "./early.ts";
import { gate } from "./gate.ts";

/** A stream that brought nothing for this long is dead: two beats did not come. */
export const SILENT_MS = 45_000;
/** A request without an answer for this long is not getting one. A Space from before a quiet run was answered at once takes up to 20 s. */
const ANSWER_MS = 30_000;
/**
 * How long the answer may take when a stream is opened again, twice as long each time none came: the
 * browser may put the request on a connection that died with the old network and does not know it, and
 * only giving the request up makes it take another, of which more may be dead. Four times what the last
 * answer took (a new connection goes to and fro that often), within these.
 */
const AGAIN_MS = { least: 1_000, most: 4_000 };
/** The longest time between two beats of a live stream, with the network's own delay. */
const BEAT_MS = 27_000;
/** After the page slept or the network changed: what a live connection held back is here within this. */
const PROBE_MS = 2_000;
/** Something else came again: a request from before that has its answer within this, or was lost with the network it went out on. */
const LOST_MS = 4_000;
/** A timer this late did not measure silence: the page was suspended. */
const LATE_MS = 5_000;

/**
 * Calls `wake` when there is reason to look at the network again: it changed (online, offline), the
 * page is shown again, or something that had failed is there again. Returns what ends it.
 */
function onWake(wake: (why: "network" | "shown" | "back") => void): () => void {
  const page = typeof document === "undefined" ? undefined : document;
  const win = typeof window === "undefined" ? undefined : window;
  const changed = () => wake("network");
  const shown = () => page?.hidden || wake("shown");
  const unback = connection.onBack(() => wake("back"));
  win?.addEventListener("online", changed);
  win?.addEventListener("offline", changed);
  win?.addEventListener("pageshow", shown);
  page?.addEventListener("visibilitychange", shown);
  return () => {
    unback();
    win?.removeEventListener("online", changed);
    win?.removeEventListener("offline", changed);
    win?.removeEventListener("pageshow", shown);
    page?.removeEventListener("visibilitychange", shown);
  };
}

/**
 * Calls `dead` once a connection has been silent too long: `answerMs` for its answer, then
 * `SILENT_MS`; `heard` is called with each sign of life. Time the page was suspended is not silence,
 * and a changed network may have taken the connection with it: then the connection has a moment to
 * bring what was held back for it (a beat it should have had by then), and is dead when nothing comes.
 */
function watchSilence(dead: () => void, answerMs = ANSWER_MS): { heard: () => void; stop: () => void } {
  let heardAt = Date.now();
  let answered = false;
  let probing = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let due = 0;
  const wait = (ms: number) => {
    clearTimeout(timer);
    due = Date.now() + ms;
    timer = setTimeout(() => (!probing && Date.now() - due > LATE_MS ? probe(PROBE_MS) : dead()), ms);
  };
  const probe = (ms: number) => {
    if (probing) return;
    probing = true;
    // It does not get longer than it had. Late, it slept through that.
    wait(due > Date.now() ? Math.min(ms, due - Date.now()) : ms);
  };
  const unwake = onWake((why) => {
    if (why === "network") probe(PROBE_MS);
    else if (why === "back" && !answered) probe(LOST_MS);
    // Shown again, or another stream had to be opened again: this one is alive if its beat comes when it is due.
    else probe(Math.max(PROBE_MS, heardAt + BEAT_MS - Date.now()));
  });
  wait(answerMs);
  return {
    heard: () => {
      heardAt = Date.now();
      answered = true;
      probing = false;
      wait(SILENT_MS);
    },
    stop: () => {
      clearTimeout(timer);
      unwake();
    },
  };
}

const aborted = () => new DOMException("The operation was aborted.", "AbortError");

type StreamReader = {
  signal?: AbortSignal;
  /** The request. One without an answer is given up like a silent stream, unless it is `once`: one that must not be sent again. */
  open: (signal: AbortSignal) => Promise<Response>;
  once?: boolean;
  /** How long its answer may take. */
  answerMs?: number;
  /** The answer, before its body is read; what it throws ends the reading. */
  onOpen: (r: Response) => void | Promise<void>;
  /** The next piece of the stream; true ends the reading. */
  onText: (text: string) => boolean | void;
};

/**
 * Read one connection to its end. Resolves when it ended, or fell silent; rejects when it could not be had or broke, and with an `AbortError` once `signal` aborts.
 */
async function readStream({ signal, open, once, answerMs, onOpen, onText }: StreamReader): Promise<"ended" | "silent"> {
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
  let quiet = once ? undefined : watchSilence(() => end("silent"), answerMs);
  try {
    const r = await Promise.race([open(ctrl.signal), given]);
    quiet ??= watchSilence(() => end("silent"));
    quiet.heard();
    await onOpen(r);
    if (!r.body) return "ended";
    reader = r.body.getReader();
    const dec = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done || ended) break;
      quiet.heard();
      if (onText(dec.decode(value, { stream: true }))) break;
    }
    if (ended === "left") throw aborted();
    return ended ?? "ended";
  } catch (e) {
    if (ended === "left") throw aborted();
    if (ended) return ended;
    throw e;
  } finally {
    quiet?.stop();
    signal?.removeEventListener("abort", leave);
    reader?.cancel().catch(() => {});
  }
}

// ------------------------------------------------------------------ having it again

/** The Space's own no (an unknown run, no right to it): asking again would hear the same. */
export class Refused extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/** No answer to what was asked, which may be there the next time. `said`: the Space itself says so, not a tunnel's page. */
class Away extends Error {
  constructor(message: string, readonly status: number, readonly said: boolean) {
    super(message);
  }
}

/** Not an answer to what was asked: the Space, the tunnel before it (Cloudflare's 52x and 530) or the machine behind it is away, starts, or is too busy. Or the Space does not know the page's address (421), which holds until its settings change, and the page says so (connection.ts). */
const away = (status: number) => status >= 500 || status === 421 || status === 408 || status === 425 || status === 429;

/** Why an answer is none, in its own words where it has some: `Refused`, or `Away`. */
export async function failureOf(r: Response): Promise<Error> {
  const body = fieldsOrNull(await r.json().catch(() => null));
  const words = typeof body?.error === "string" && body.error ? body.error : `HTTP ${r.status}`;
  // A sign-in that is over is not an answer to what was asked either: it is asked again after the next one.
  return away(r.status) || (r.status === 401 && gate.shut) ? new Away(words, r.status, body !== null) : new Refused(words, r.status);
}

/** Tell the page's connection why something wanted did not come. */
export const tellDown = (wanted: Wanted, why?: unknown) => (why instanceof Refused ? wanted.leave() : wanted.down(why instanceof Away && why.said ? why.status : undefined));

const FIRST_WAIT_MS = 500;
/** The longest wait between two tries: while somebody looks at the page, and while nobody does. */
const MAX_WAIT_MS = { shown: 15_000, hidden: 60_000 };
/** A stream that lived this long was a good one: the waits begin again. */
const STEADY_MS = 10_000;

/** How long to wait before try `n` (from 1): twice as long each time, up to a limit, and by chance up to half of it less, so that pages the same fault cut off do not come back together. */
export function backoff(n: number, hidden = typeof document !== "undefined" && document.hidden, random = Math.random): number {
  const most = Math.min(hidden ? MAX_WAIT_MS.hidden : MAX_WAIT_MS.shown, FIRST_WAIT_MS * 2 ** (n - 1));
  return most * (1 - random() / 2);
}

/** Wait `ms`, or until there is reason to try at once (`onWake`): true then. Rejects with an `AbortError` once `signal` aborts. */
function pause(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(aborted());
    const over = (then: () => void) => () => {
      clearTimeout(timer);
      unwake();
      signal?.removeEventListener("abort", leave);
      then();
    };
    const timer = setTimeout(over(() => resolve(false)), ms);
    const unwake = onWake(over(() => resolve(true)));
    const leave = over(() => reject(aborted()));
    signal?.addEventListener("abort", leave);
  });
}

/** Counts the tries of one thing that is wanted until it is there. */
function retrying(signal?: AbortSignal) {
  let tries = 0;
  return {
    /** It works: the next failure is a first one. */
    fine: () => void (tries = 0),
    async wait() {
      if (await pause(backoff(++tries), signal)) tries = 0;
    },
  };
}

/**
 * Follow a stream until it says that it is over (`onText` returns "done"): one that ends, breaks or
 * falls silent is opened again, for as long as it takes. Rejects when the Space refuses it, when
 * `again` says that it cannot be had a second time, and with an `AbortError` once `signal` aborts.
 */
export async function keepStream({ path, signal, open, again = () => true, onOpen, onText, onDown }: {
  /** What it is a stream of, for the page's connection (connection.ts). */
  path: string;
  signal?: AbortSignal;
  open: (signal: AbortSignal) => Promise<Response>;
  /** Whether what `open` asks for may be asked for again. */
  again?: () => boolean;
  /** Each good answer; may throw `Refused`. */
  onOpen?: (r: Response) => void;
  /** The next piece: "news" when it brought something new, "done" when nothing follows. */
  onText: (text: string) => "news" | "done" | undefined;
  /** Before each further try. */
  onDown?: () => void;
}): Promise<void> {
  const retry = retrying(signal);
  const wanted = connection.wants(path);
  let done = false;
  let answerMs = ANSWER_MS;
  let againMs = AGAIN_MS.most;
  let failed = false;
  try {
    while (!done) {
      const askedAt = Date.now();
      let openedAt = 0;
      let ended: "ended" | "silent" = "ended";
      let why: unknown;
      try {
        ended = await readStream({
          signal,
          open,
          once: !again(),
          answerMs,
          onOpen: async (r) => {
            if (!r.ok || !r.body) throw await failureOf(r);
            onOpen?.(r);
            wanted.up();
            openedAt = Date.now();
            againMs = Math.min(AGAIN_MS.most, Math.max(AGAIN_MS.least, 4 * (openedAt - askedAt)));
          },
          onText: (text) => {
            wanted.up();
            const what = onText(text);
            if (what) retry.fine();
            return (done = what === "done");
          },
        });
      } catch (e) {
        if (signal?.aborted || e instanceof Refused || !again()) throw e;
        why = e;
      }
      if (done) return;
      if (!again()) throw new Error("the stream was lost");
      tellDown(wanted, why);
      onDown?.();
      if (openedAt && Date.now() - openedAt > STEADY_MS) retry.fine();
      if (openedAt || !failed) answerMs = againMs;
      else if (ended === "silent") answerMs = Math.min(ANSWER_MS, answerMs * 2);
      failed = true;
      // A silent one was waited for already.
      if (ended !== "silent") await retry.wait();
    }
  } finally {
    wanted.leave();
  }
}

/** Ask `path` until there is an answer: what `ask` fails with is tried again as a stream is, but for a refusal. */
export async function keepAsking<T>(path: string, ask: () => Promise<T>, { signal, onDown }: { signal?: AbortSignal; onDown?: (why: Error) => void } = {}): Promise<T> {
  const retry = retrying(signal);
  const wanted = connection.wants(path);
  signal?.addEventListener("abort", wanted.leave);
  try {
    for (;;) {
      try {
        const got = await ask();
        wanted.up();
        return got;
      } catch (e) {
        if (signal?.aborted) throw aborted();
        if (e instanceof Refused) throw e;
        tellDown(wanted, e);
        onDown?.(e instanceof Error ? e : new Error(String(e)));
      }
      await retry.wait();
    }
  } finally {
    signal?.removeEventListener("abort", wanted.leave);
    wanted.leave();
  }
}

/** A `fetch` read to its end under the same watch: rejects when no answer comes within `answerMs`, or its body stops coming. */
export async function fetchWhole(url: string, { signal, answerMs }: { signal?: AbortSignal; answerMs?: number } = {}): Promise<Response> {
  let head: Response | undefined;
  let body = "";
  const ended = await readStream({ signal, answerMs, open: (s) => fetchEarly(url, { signal: s }), onOpen: (r) => void (head = r), onText: (text) => void (body += text) });
  if (!head || ended === "silent") throw new Error("no answer in time");
  return new Response(body || null, { status: head.status, headers: head.headers });
}
