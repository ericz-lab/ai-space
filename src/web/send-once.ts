import { connection } from "./connection.ts";
import { requestId } from "./request-id.ts";

/**
 * A person's message on its way to the Space (docs/panel.md#a-message-is-taken-once): one request with the id made at
 * the press, asked again as it is while no answer comes. The Space takes a message once by that id, so asking again is
 * the way to learn whether it arrived, and never sends it twice.
 */

/** The request, to the letter: a repeat with another body is another message. */
export type Post = { id: string; url: string; body: string; /** What the message needs before it can leave, and not the message. */ before?: true };
export const postOf = (url: string, fields: Record<string, unknown>, id = requestId()): Post => ({ id, url, body: JSON.stringify({ requestId: id, ...fields }) });

/** Sends a message and gives the Space's answer; what a page gives in to follow it on its way. */
export type Send = (post: Post) => Promise<Response>;

/** No answer came, however often it was asked for. The words are for a page that has none of its own (`talk.mayHave`, `chat.mayHave`). */
export class AnswerLost extends Error {
  /** `unsure`: nobody will ever know, so asking for the same again is no use. */
  constructor(readonly unsure = false) {
    super(MAY_HAVE);
    this.name = "AnswerLost";
  }
}
export const MAY_HAVE = "No answer came, so the message may have arrived. Look at the conversation before you send it again.";

/** Whether an answer says the message was taken: it names the run that has it, also where it refuses the id for another body. */
export const taken = (r: Response) => !!r.headers.get("x-run-id") && (r.ok || r.status === 409);

/** The answer is not the Space's word on the message: a proxy or a tunnel spoke, or the Space is just going down. */
const lost = (status: number) => status === 408 || (status >= 502 && status <= 504) || (status >= 520 && status <= 530);
/** A hub that cannot learn from an older peer whether it has the message: asking again tells nothing (space/peers/sent.ts). */
const unsure = async (r: Response) => /"code":"unsure"/.test(await r.text().catch(() => ""));

const WAITS_MS = [500, 1_000, 2_000, 4_000, 8_000, 10_000];
/** An answer begins at once; what takes time is the body on a slow line, 10 KB a second at the least. */
const ANSWER_MS = 20_000;
const UPLOAD_CHARS_PER_MS = 10;

export type SendOptions = {
  signal?: AbortSignal;
  /** How long to go on asking. */
  forMs?: number;
  /** Each time no answer came, before it is asked again: from here on nobody knows whether the message arrived. */
  onLost?: (times: number) => void;
  waitsMs?: number[];
};

/** Rejects with `AnswerLost` when no answer came in time, and as `fetch` does when `signal` aborts. */
export async function sendOnce({ url, body }: Pick<Post, "url" | "body">, { signal, forMs = 30_000, onLost, waitsMs = WAITS_MS }: SendOptions = {}): Promise<Response> {
  const until = Date.now() + forMs;
  for (let n = 1; ; n++) {
    const r = await attempt(url, body, signal);
    if (r && !lost(r.status)) return r;
    if (r && (await unsure(r))) throw new AnswerLost(true);
    const wait = waitsMs[Math.min(n, waitsMs.length) - 1]!;
    if (Date.now() + wait > until) throw new AnswerLost();
    onLost?.(n);
    await pause(wait, signal);
  }
}

/**
 * The messages of one box to a route that takes `id` (orders and groups). A press after a lost answer sends the same
 * request while nothing in it changed, so the Space answers it with the first one; anything else is a new message.
 */
export class SameAgain {
  private lost: { fields: string; post: Post } | null = null;

  async send(url: string, fields: Record<string, unknown>, send: Send = sendOnce): Promise<Response> {
    const now = JSON.stringify([url, fields]);
    const id = requestId();
    const post = this.lost?.fields === now ? this.lost.post : { id, url, body: JSON.stringify({ id, ...fields }) };
    this.lost = null;
    try {
      return await send(post);
    } catch (e) {
      if (e instanceof AnswerLost) this.lost = { fields: now, post };
      throw e;
    }
  }
}

/** One request; null when it ended without an answer. The answer's own stream stays tied to `signal` alone. */
async function attempt(url: string, body: string, signal: AbortSignal | undefined): Promise<Response | null> {
  signal?.throwIfAborted();
  const ctrl = new AbortController();
  const stop = () => ctrl.abort(signal?.reason);
  signal?.addEventListener("abort", stop, { once: true });
  const late = setTimeout(() => ctrl.abort(), ANSWER_MS + body.length / UPLOAD_CHARS_PER_MS);
  try {
    return await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body, signal: ctrl.signal });
  } catch {
    signal?.throwIfAborted();
    return null;
  } finally {
    clearTimeout(late);
  }
}

/** Until the time is over, or the network, the Space or the person is back. */
export function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  const page = typeof window === "undefined" ? null : window;
  return new Promise((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      unback();
      page?.removeEventListener("online", done);
      page?.document.removeEventListener("visibilitychange", shown);
      signal?.removeEventListener("abort", done);
      if (signal?.aborted) reject(signal.reason);
      else resolve();
    };
    const shown = () => !page?.document.hidden && done();
    const timer = setTimeout(done, ms);
    const unback = connection.onBack(done);
    page?.addEventListener("online", done);
    page?.document.addEventListener("visibilitychange", shown);
    signal?.addEventListener("abort", done, { once: true });
  });
}
