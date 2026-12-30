import { bodyFields, decode, decodeValue, type Decoder, fields, type Fields } from "../../space/decode.ts";
import { DEVELOPER_AGENT } from "../../space/agents/builtin.ts";
import { type Client, parseSse } from "../client.ts";
import { ApiError, Unreachable } from "../types.ts";

/**
 * The terminal chat's requests over a line that may drop (docs/panel.md#following-over-a-poor-network and
 * #a-message-is-taken-once), as the panel makes them in src/web/live-stream.ts and send-once.ts: a stream that
 * ended or fell silent is had again, and what the person sends is asked again under one id until it is answered.
 */

export type Timing = {
  /** A stream that brought nothing for this long is dead: the Space writes a comment every 20 s. */
  silentMs: number;
  /** How long the answer to a request may take to begin. */
  answerMs: number;
  /** The wait before the first repeat, and the longest one. */
  firstWaitMs: number;
  maxWaitMs: number;
  /** How long a message is asked again before nobody can say whether it arrived. */
  sendForMs: number;
};
export const TIMING: Timing = { silentMs: 45_000, answerMs: 30_000, firstWaitMs: 500, maxWaitMs: 15_000, sendForMs: 30_000 };

/** How a conversation reaches its machine: `signal` ends all it has under way. */
export type Line = { client: Client; signal?: AbortSignal; timing: Timing };

/** A route of this Space (`/api/…`), or the same one of a peer. */
export const routeOf = (machine: string | null, path: string): string => (machine ? `/api/peers/${encodeURIComponent(machine)}${path}` : `/api${path}`);
/** A route of the agent that answers, `/agents/space/developer/…`. */
export const developerRoute = (machine: string | null, path: string): string => routeOf(machine, `/agents/${DEVELOPER_AGENT}${path}`);

/** An error as the person reads it: the Space's words without the status the CLI puts before them. */
export function said(e: unknown): Error {
  if (!(e instanceof ApiError)) return e instanceof Error ? e : new Error(String(e));
  return new ApiError(e.status, /^\d+$/.test(e.message) ? `the Space answered HTTP ${e.message}` : e.message.replace(/^\d+: /, ""), e.body);
}

export async function read<T>({ client, signal }: Line, path: string, decoder: Decoder<T>): Promise<T> {
  try {
    return decodeValue(await client.get<unknown>(path, { signal }), decoder, `GET ${path}`);
  } catch (e) {
    throw said(e);
  }
}

/** Until `ms` are over; rejects once `signal` aborts. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const over = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", over);
      if (signal?.aborted) reject(signal.reason);
      else resolve();
    };
    const timer = setTimeout(over, ms);
    signal?.addEventListener("abort", over);
    if (signal?.aborted) over();
  });
}

/** The wait before try `n` (from 1): twice as long each time, and by chance up to half of it less, so that all a fault cut off does not come back at once. */
const backoff = (n: number, t: Timing) => Math.min(t.maxWaitMs, t.firstWaitMs * 2 ** (n - 1)) * (1 - Math.random() / 2);

// ------------------------------------------------------------------ following

/** Not an answer to what was asked: the Space, a tunnel before it or the machine behind it is away or too busy. */
const away = (status: number) => status >= 500 || status === 408 || status === 425 || status === 429;

export type Follower = {
  /** The next event with its number, where it has one; true when nothing follows. */
  event: (ev: Fields, seq: number | null) => boolean;
  /** The stream is open; `gapMs`: how long nothing was heard, null the first time. */
  up: (gapMs: number | null) => void;
  /** It dropped, and is being had again. */
  down: () => void;
};

/**
 * Follow an event stream until it says that it is over: one that ends, breaks or falls silent is opened again
 * at what `path` names by then. Rejects when the Space refuses it, and once the line's signal aborts.
 */
export async function follow({ client, signal, timing }: Line, path: () => string, on: Follower): Promise<void> {
  let tries = 0;
  let heardAt: number | null = null;
  for (;;) {
    const ctrl = new AbortController();
    const end = () => ctrl.abort();
    signal?.addEventListener("abort", end);
    let quiet = setTimeout(end, timing.answerMs);
    const heard = () => {
      heardAt = Date.now();
      tries = 0;
      clearTimeout(quiet);
      quiet = setTimeout(end, timing.silentMs);
    };
    try {
      signal?.throwIfAborted();
      const res = await client.raw("GET", path(), undefined, { signal: ctrl.signal, timeoutMs: Number.POSITIVE_INFINITY, headers: { accept: "text/event-stream" } });
      if (!res.ok) throw await client.refusal(res);
      // An older Space answers a path it does not know with its page.
      if (!res.body || !res.headers.get("content-type")?.startsWith("text/event-stream")) throw new ApiError(404, "not a stream");
      on.up(heardAt === null ? null : Date.now() - heardAt);
      const bytes = new TransformStream<Uint8Array, Uint8Array>({
        // Every byte is a sign of life, also a comment, which is no event.
        transform(chunk, out) {
          heard();
          out.enqueue(chunk);
        },
      });
      for await (const { data, id } of parseSse(res.body.pipeThrough(bytes))) {
        const seq = id !== undefined && /^\d+$/.test(id) ? Number(id) : null;
        const ev = event(data);
        if (ev && on.event(ev, seq)) return;
      }
    } catch (e) {
      signal?.throwIfAborted();
      if (e instanceof ApiError && !away(e.status)) throw said(e);
    } finally {
      clearTimeout(quiet);
      signal?.removeEventListener("abort", end);
      ctrl.abort();
    }
    signal?.throwIfAborted();
    on.down();
    await pause(backoff(++tries, timing), signal);
  }
}

function event(data: string): Fields | null {
  try {
    return decode(data, fields, "event");
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ sending

/** No answer came, however often it was asked for. `unsure`: nobody will ever know, so asking the same again is no use. */
export class AnswerLost extends Error {
  constructor(
    message: string,
    readonly unsure = false,
  ) {
    super(message);
  }
}
export const MAY_HAVE = "No answer came, so the message may have arrived. Look at the conversation before you send it again.";

/** The answer is not the Space's word on the message: a proxy or a tunnel spoke, or the Space is just going down. */
const lost = (status: number) => status === 408 || (status >= 502 && status <= 504) || (status >= 520 && status <= 530);
/** Nothing took the connection, so nothing was sent. */
const refused = (e: unknown) => e instanceof Unreachable && e.cause instanceof Error && "code" in e.cause && (e.cause.code === "ECONNREFUSED" || e.cause.code === "ConnectionRefused");

/** A request the Space takes once by its `requestId`, to the letter: a repeat with another body is another one. */
export const once = (body: Fields, id: string = crypto.randomUUID()): string => JSON.stringify({ requestId: id, ...body });

/**
 * Post what may be posted again as it is, until there is an answer; `down` is told of each try without one. Rejects
 * with `AnswerLost` (`words`) when none came in time, or as `Unreachable` when no try ever reached the Space.
 */
export async function post({ client, signal, timing }: Line, path: string, body: string, { words = MAY_HAVE, down }: { words?: string; down?: () => void } = {}): Promise<Response> {
  const until = Date.now() + timing.sendForMs;
  let left = false;
  for (let n = 1; ; n++) {
    let why: unknown;
    try {
      const res = await client.raw("POST", path, body, { signal, timeoutMs: timing.answerMs });
      if (!lost(res.status)) return res;
      left = true;
      // A hub that cannot learn from an older peer whether it has the message (space/peers/sent.ts).
      if ((await bodyFields(res))?.code === "unsure") throw new AnswerLost(words, true);
    } catch (e) {
      signal?.throwIfAborted();
      if (e instanceof AnswerLost) throw e;
      left ||= !refused(e);
      why = e;
    }
    down?.();
    const wait = backoff(n, timing);
    if (Date.now() + wait > until) throw left ? new AnswerLost(words) : why;
    await pause(wait, signal);
  }
}
