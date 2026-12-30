import { fieldsOrNull } from "../../space/decode.ts";
import type { ConversationView } from "../../space/conversations/types.ts";
import { getJson } from "../api.ts";
import type { Turn } from "../develop/develop-api.ts";
import { AnswerLost, type Post, type SendOptions, pause, sendOnce, taken } from "../send-once.ts";
import { type Going, type OneGoing, STAND_IN, goes, goingBy, keepIn, knownOf, put, setAdded, setQueue } from "./talk-state.ts";
import { type Unsent, UnsentBook } from "./unsent.ts";

/**
 * What an earlier page left unsent (docs/unified-shell.md#a-message-on-a-bad-line): iOS ended it, or it was loaded again.
 * The page asks the Space whether a message arrived, and shows what did not. Nothing of it is sent without a tap: the
 * person may have said it another way since, or no longer want it.
 */

/** The start's box for a conversation that has no address yet (`beside`: the app it is about). */
export const startKey = (beside?: string) => (beside ? `new ${beside}` : "new");

const LOOK_AGAIN_MS = 10_000;
const LOOKS = 60;

/** Take the messages of pages that are gone as this page's, and look for each whether the Space has it; `onTaken` when it does. */
export function restore(talks: Record<string, Unsent>, onTaken: () => void, waitMs = LOOK_AGAIN_MS): void {
  for (const [from, { queue, added = [], going, lostImages = 0 }] of Object.entries(talks)) {
    // A stand-in's conversation has another name by now, which only the page that is gone would have learned.
    const nameless = from.startsWith(STAND_IN), key = nameless ? startKey() : from;
    const now = knownOf(key);
    if (queue.length && !nameless) put(key, { queue: [...queue, ...now.queue], held: { lostImages: lostImages + (now.held?.lostImages ?? 0) } });
    // What the transcript has by now is left out where the conversation is shown.
    if (added.length && !nameless) setAdded(key, (now) => [...added, ...now]);
    for (const { turn, post, lostImages: n } of [...going, ...(nameless ? queue.map((turn) => ({ turn, post: undefined, lostImages })) : [])]) {
      const g = goes(key, { turn, asking: false, stop: () => g.change(null), kept: { arrived: post ? "looking" : "no" }, ...(post ? { post } : {}), ...(n ? { lostImages: n } : {}) });
      if (post) void look(g, post, onTaken, waitMs);
    }
  }
}

/** An agent's routes, from the address a message of its was sent to; null for a topic's first order. */
const baseOf = (post: Post) => /^(.*\/agents\/[^/]+\/[^/]+)\/(?:chat|runs\/)/.exec(post.url)?.[1] ?? null;

async function look(g: OneGoing, post: Post, onTaken: () => void, waitMs: number): Promise<void> {
  const base = baseOf(post);
  const say = (arrived: "no" | "unknown") => g.now()?.kept && g.change({ kept: { arrived } });
  if (!base) return void say("unknown");
  // Until the Space says something: the page may have come back before the network did. The person need not wait for it.
  for (let n = 0; n < LOOKS && g.now()?.kept; n++) {
    const said = await getJson<unknown>(`${base}/runs?limit=1&sent=${encodeURIComponent(post.id)}`).then(fieldsOrNull, () => null);
    if (!g.now()?.kept) return;
    if (said?.sent) return g.change(null), onTaken();
    // An older peer says nothing of it.
    if (said) return void say(said.sent === null ? "no" : "unknown");
    say("unknown");
    await pause(waitMs, undefined);
  }
}

/** The turn a kept message began; null when it began none: it went into a running turn, waits for one, or was refused. */
export type Began = { run: string; conversation: string | null };

/**
 * The person's tap: the same request again, which the Space takes once however often it came. Refused, the message
 * stays with the reason. `back` gets the words when the person takes it back while it is asked about.
 */
export async function sendKept(key: string, id: number, back: (turn: Turn) => void, asks: Pick<SendOptions, "waitsMs"> = {}): Promise<Began | null> {
  const { now, change } = goingBy(id), g = now();
  if (!g?.post || !g.kept) return null;
  const { post, turn } = g;
  const ctrl = new AbortController();
  change({ kept: undefined, stop: () => ctrl.abort(new AnswerLost()) });
  try {
    const r = await sendOnce(post, { ...asks, forMs: Infinity, signal: ctrl.signal, onLost: (n) => n === 2 && change({ asking: true }) });
    const run = r.headers.get("x-run-id");
    const steer = post.url.includes("/steer");
    if (r.ok || taken(r)) {
      change(null);
      void r.body?.cancel().catch(() => {});
      return run && !steer ? { run, conversation: r.headers.get("x-conversation-id") } : null;
    }
    const error = fieldsOrNull(await r.json().catch(() => null))?.error;
    change(null);
    // The turn it was for is over: it goes as the next one, as any message does then.
    if (steer) setQueue(key, (q) => [...q, turn]);
    else keepAgain(key, g, typeof error === "string" ? error : `HTTP ${r.status}`);
    return null;
  } catch (e) {
    change(null);
    if (ctrl.signal.aborted) back(turn);
    else keepAgain(key, g, (e as Error).message, "unknown");
    return null;
  }
}

function keepAgain(key: string, { id: _, ...g }: Going, error: string, arrived: "no" | "unknown" = "no"): void {
  const again = goes(key, { ...g, asking: false, kept: { arrived, error }, stop: () => again.change(null) });
}

/** The conversation a first message would have begun, read from its request. */
export function rowOf(post: Post): Pick<ConversationView, "id" | "source" | "agent" | "machine" | "sid" | "ref"> | null {
  const at = /^\/api\/(?:peers\/([^/]+)\/)?agents\/([^/]+)\/([^/]+)\/chat$/.exec(post.url);
  if (!at) return null;
  const ref = fieldsOrNull(JSON.parse(post.body))?.develop;
  return { id: "", source: typeof ref === "number" ? "develop" : "chat", agent: `${decodeURIComponent(at[2]!)}/${decodeURIComponent(at[3]!)}`, machine: at[1] ? decodeURIComponent(at[1]) : null, sid: null, ref: typeof ref === "number" ? ref : null };
}

/** A page that was loaded again may start before the browser has let go of the last one's lock. */
const ONCE_MORE_MS = 1_500;
let keeping: UnsentBook | null = null;
/** From the shell's start on: keep what is unsent, and take over what pages that are gone left, also those that go later. */
export function keepUnsent(onTaken: () => void): () => void {
  // Absent on plain http (a LAN address): then the records are taken over once, at the start.
  const locks = "locks" in navigator ? navigator.locks : null;
  keeping ??= new UnsentBook(() => localStorage, locks);
  const book = keeping;
  keepIn(book);
  // Written once more after it: while the other page's record was still there, there may have been no room for both.
  const over = () => void (document.hidden || book.takeOver((talks) => restore(talks, onTaken)).then(() => keepIn(book)));
  over();
  if (!locks) return () => {};
  const again = setTimeout(over, ONCE_MORE_MS);
  document.addEventListener("visibilitychange", over);
  return () => {
    clearTimeout(again);
    document.removeEventListener("visibilitychange", over);
  };
}
