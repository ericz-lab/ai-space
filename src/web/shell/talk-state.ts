import { useSyncExternalStore } from "react";
import { array, bodyFields, decodeValue, lenient, nullable, object, oneOf, optional, string } from "../../space/decode.ts";
import type { ConversationView } from "../../space/conversations/types.ts";
import { LEVELS, type Level } from "../../space/permissions/types.ts";
import { type SessionKey, type SessionView, type Turn, type TurnSettings, developerBase, startChat, startTurn, warmChat } from "../develop/develop-api.ts";
import { type ChatImage, sentImageURL } from "../chat-images.ts";
import type { SentPictures } from "./talk-turns.ts";
import type { Aside } from "../develop/composer/SideQuestion.tsx";
import { isEdited, nextOfQueue, saysSame } from "../develop/develop-composer-rules.ts";
import type { DevTurn } from "../develop/develop-turns.ts";
import { atRisk } from "../leaving.ts";
import { requestId } from "../request-id.ts";
import { agentPath, followRun, stopRunAt } from "../run-follow.ts";
import { AnswerLost, type Post, type Send, type SendOptions, sendOnce } from "../send-once.ts";
import { browserStorage, type KV, storedIn } from "../storage.ts";
import type { UnsentBook } from "./unsent.ts";

/**
 * What the shell knows of its conversations beyond the Space's list, for as long as the page is open:
 * the run a message here just started (the list tells it a moment later), the turns seen to their end
 * before a transcript holds them, the messages waiting for a turn to end. It is kept outside the
 * components, so a conversation that gets its address with its first message, or is left and opened
 * again, loses neither its stream nor its queue.
 */

/** What a conversation is reached by: its agent's routes, and what its next turn goes on with. */
export type Reach = {
  key: string;
  /** The list has it under `key`, so a turn may name it. */
  listed: boolean;
  source: ConversationView["source"];
  agent: string;
  machine: string | null;
  base: string;
  sid: string | null;
  /** The topic's or Develop session's number. */
  ref: number | null;
  /** The conversation the first turn copies. */
  forkOf: string | null;
};

/** How the key of a conversation begins whose Space named none for it. */
export const STAND_IN = "new:";

export const reachOf = (v: Pick<ConversationView, "id" | "source" | "agent" | "machine" | "sid" | "ref">, forkOf: string | null = null): Reach => ({
  key: v.id, listed: !!v.id && !v.id.startsWith(STAND_IN), source: v.source, agent: v.agent, machine: v.machine, base: agentPath(v.agent, v.machine), sid: v.sid, ref: v.ref, forkOf,
});

// ------------------------------------------------------------------ this page's knowledge

type Started = { runId: string; /** The run the list named when this one began: until it names another, this one is the newest. */ over: string | null };
/** A turn seen here to its end; `at`: the turn of the transcript it can be at the earliest, when that was known while it ran. */
export type SeenTurn = DevTurn & { at?: number | undefined; /** The first turn the page had then: `at` is counted from it. */ first?: string; /** Not all of it was seen: the transcript has the rest (talk-seen.ts). */ partial?: true };
type Known = {
  started?: Started;
  /** What the person just sent, from the press until its turn tells it. */
  saying?: Turn;
  /** When `saying` was sent, by this page's clock. */
  sayingAt?: number;
  /** The messages on their way, oldest first: from the press until the Space has them, or says no. */
  going: Going[];
  /** Read off the stream, before the list has it. */
  sid?: string;
  /** Turns seen to their end, oldest first. */
  ended: SeenTurn[];
  /** Runs that ended here while the list may still call them working. */
  over: ReadonlySet<string>;
  /** The newest messages with pictures sent from this page. */
  sent?: SentPictures[];
  queue: Turn[];
  /** Words added to a running turn, until the agent has read them. */
  added: Added[];
  /** Why the queue did not go; it waits for the person then. */
  refused?: string;
  /** The queue is from a page that is gone: it waits for the person's tap (kept.ts). `lostImages`: pictures the browser had no room for. */
  held?: { lostImages: number };
  /** Its row until the list has it. */
  fresh?: ConversationView;
  /** It began on this page with nothing before it: what was said is here, and no transcript is waited for. */
  whole?: true;
  /** The thing open in the app beside it that its agent was last told of, or that the person took off the box. */
  told?: string;
  /** The question asked beside it, until it is closed. */
  aside?: Aside;
};
/** Words the Space gave to run `run` while it went; `since`: when that turn began, by the Space's clock. */
export type Added = { text: string; images: ChatImage[]; run: string; since?: number | undefined; /** Pictures the browser had no room to keep. */ lostImages?: number | undefined };
/** A message on its way. */
export type Going = {
  id: number;
  turn: Turn;
  /** No answer came at least twice: it may or may not have arrived, and the page asks again. */
  asking: boolean;
  /** Ask no more: whoever sent it has the words again, and is told that they may have arrived. */
  stop: () => void;
  /** Its request, once there is one. */
  post?: Post;
  /** From a page that is gone (kept.ts): it goes on with the person's tap only. */
  kept?: KeptState;
  /** Pictures the browser had no room for. */
  lostImages?: number;
};
/** Whether the Space has a kept message: not known yet, no, or nobody can say; `error`: why it was refused since. */
export type KeptState = { arrived: "looking" | "no" | "unknown"; error?: string };
const EMPTY: Known = { ended: [], over: new Set(), queue: [], added: [], going: [] };
const known = new Map<string, Known>();
const listeners = new Set<() => void>();
let book: UnsentBook | null = null;
/** Whether the page takes something unsent with it when it goes: no storage, or a picture too large for it. */
let losesSome = false;
atRisk(() => losesSome);
/** Keep what is unsent in `b` from now on (kept.ts). */
export function keepIn(b: UnsentBook | null): void {
  book = b;
  keep();
}
function keep(): void {
  const talks = Object.fromEntries([...known].flatMap(([key, { queue, added, going, held }]) =>
    queue.length || added.length || going.length ? [[key, { queue, ...(added.length ? { added } : {}), going: going.map(({ turn, post, lostImages }) => ({ turn, ...(post ? { post } : {}), ...(lostImages ? { lostImages } : {}) })), ...(held?.lostImages ? { lostImages: held.lostImages } : {}) }]] : []));
  losesSome = book ? !book.write(talks) : Object.keys(talks).length > 0;
}

export const knownOf = (key: string): Known => known.get(key) ?? EMPTY;
export function put(key: string, patch: Partial<Known>): void {
  known.set(key, { ...knownOf(key), ...patch });
  if ("queue" in patch || "added" in patch || "going" in patch) keep();
  for (const l of listeners) l();
}
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
export const useKnown = (key: string): Known => useSyncExternalStore(subscribe, () => knownOf(key), () => EMPTY);

/** Where the pictures its transcript names are served from; null before it has one. */
export function sentFrom(c: Pick<Reach, "base" | "sid" | "forkOf">): ((id: string) => string) | null {
  const sid = c.sid ?? c.forkOf;
  return sid ? (id) => sentImageURL(c.base, sid, id) : null;
}

/** The newest run of a conversation, and whether it still goes: the list's word, but for what this page saw first. */
export function runOf(v: Pick<ConversationView, "runId" | "state">, k: Pick<Known, "started" | "over">): { runId: string | null; running: boolean } {
  // A run begun or followed here is followed to its end even when the list already calls it over: its events are kept, and a short one may be done before the page shows it.
  const mine = k.started && (v.runId === null || v.runId === k.started.over || v.runId === k.started.runId) ? k.started.runId : null;
  const runId = mine ?? v.runId;
  if (!runId || k.over.has(runId)) return { runId, running: false };
  return { runId, running: !!mine || v.state === "working" || v.state === "needs-you" };
}

/** `turn`: the message it began with. */
export function started(key: string, runId: string, over: string | null, turn?: Turn): void {
  if (turn) sentPictures(key, runId, turn);
  put(key, { started: { runId, over }, refused: undefined });
}
const SENT_MAX = 8;
/** The pictures of a message that arrived: its run's stream does not say them. */
export function sentPictures(key: string, run: string, { message: text, images }: Turn, added?: true): void {
  if (images.length) put(key, { sent: [...(knownOf(key).sent ?? []), { run, text, images, ...(added ? { added } : {}) }].slice(-SENT_MAX) });
}
/** A message is on its way; undefined once its turn says it, or when it was refused. */
export function setSaying(key: string, turn: Turn | undefined): void {
  if (knownOf(key).saying !== turn) put(key, { saying: turn, sayingAt: turn && Date.now() });
}
/** A run begun elsewhere is followed here: to its end, as one begun here is. */
export function followed(key: string, runId: string): void {
  if (knownOf(key).started?.runId !== runId) put(key, { started: { runId, over: null } });
}
export function sawSid(key: string, sid: string): void {
  if (knownOf(key).sid !== sid) put(key, { sid });
}
/** Ended turns kept per conversation; the transcript holds the older ones by then. */
const ENDED_MAX = 20;
/** A run is over; `turn` is null when nobody can say any more what it did. */
export function sawEnd(key: string, runId: string, turn: SeenTurn | null): void {
  const k = knownOf(key);
  if (k.over.has(runId)) return;
  put(key, { ended: [...k.ended, ...(turn ? [turn] : [])].slice(-ENDED_MAX), over: new Set([...k.over, runId]), saying: undefined });
}
/** The session changed under the conversation (a rewind): what was seen of its turns is no longer it. */
export const forgetEnded = (key: string) => put(key, { ended: [] });
export const setTold = (key: string, told: string | undefined) => put(key, { told });
export const setFresh = (v: ConversationView, whole: boolean) => put(v.id, { fresh: v, ...(whole ? { whole } : {}) });
/** The list has it: from now on its word holds, also when it leaves it out (archived, removed). */
export const dropFresh = (key: string) => put(key, { fresh: undefined });
export function setQueue(key: string, next: Turn[] | ((now: Turn[]) => Turn[])): void {
  const k = knownOf(key), queue = typeof next === "function" ? next(k.queue) : next;
  // An edit opened, or closed with nothing changed, says nothing of a queue that was refused; the queue handed back as it is, is sent again.
  const as = queue !== k.queue && saysSame(queue, k.queue);
  put(key, { queue, refused: as ? k.refused : undefined, ...(queue.length ? {} : { held: undefined }) });
}
export const setAdded = (key: string, next: (now: Added[]) => Added[]) => put(key, { added: next(knownOf(key).added) });
/** What of `added` none of `turns` tells: a turn over before it was given is not asked, one without a time counts among the last few. */
export function unreadIn(added: Added[], turns: DevTurn[]): Added[] {
  const says = (turn: DevTurn, text: string) => turn.person?.trim() === text || turn.steps.some((s) => s.kind === "steer" && s.text.trim() === text);
  return added.filter(({ text, since }) => !turns.some((turn, i) => (i >= turns.length - 3 || (since !== undefined && (turn.endedAt ?? turn.startedAt ?? 0) >= since)) && says(turn, text.trim())));
}
/** A message into the queue again: before those that were written after it. */
export function requeue(key: string, turn: Turn): void {
  const at = knownOf(key).queue.findIndex((x) => x.behind);
  setQueue(key, (q) => (at < 0 ? [...q, turn] : [...q.slice(0, at), turn, ...q.slice(at)]));
}
/** A message did not go: what was written after it may mean nothing without it, and waits for the person. */
export function holdQueue(key: string, why: string): void {
  const { queue } = knownOf(key);
  if (queue.length) put(key, { queue: queue.map(({ behind: _, ...turn }) => turn), refused: why });
}
/** What was written after a first message goes with the conversation that message began. */
export function handQueue(from: string, to: string): void {
  const { queue, held } = knownOf(from);
  if (!queue.length) return;
  put(to, { queue: [...knownOf(to).queue, ...queue], ...(held ? { held } : {}) });
  setQueue(from, []);
}
/** The person sends what waited since an earlier page. */
export const releaseQueue = (key: string) => put(key, { held: undefined, refused: undefined });
/** A conversation known by a stand-in key got its id: what is known of it goes with it. */
export function adopt(from: string, id: string): void {
  const k = known.get(from);
  if (!k) return;
  known.delete(from);
  put(id, { ...k, ...(k.fresh ? { fresh: { ...k.fresh, id } } : {}) });
}

/** The session id a run's event names, when it names one. */
export function sidIn(ev: Record<string, unknown>): string | null {
  const named = (ev.type === "system" && ev.subtype === "init") || ev.type === "result";
  return named && typeof ev.session_id === "string" && ev.session_id ? ev.session_id : null;
}

// ------------------------------------------------------------------ sending

/** Ids of a peer's conversations carry its name; its chat route answers its own id. */
export const conversationId = (machine: string | null, id: string) => (machine && !id.startsWith(`${machine}/`) ? `${machine}/${id}` : id);

/** Answers lost before the page says so: the first is asked again within a second. One that was waited for in vain is said at once. */
const TELL_AFTER = 2;
const TELL_AFTER_MS = 5_000;
let lastGoing = 0;
/** Another message among those on their way. What comes back finds it, and changes it (null: it is no longer one), also when its conversation got its id meanwhile. */
export function goes(key: string, g: Omit<Going, "id">): OneGoing {
  const id = ++lastGoing;
  put(key, { going: [...knownOf(key).going, { ...g, id }] });
  return goingBy(id);
}
export type OneGoing = { now: () => Going | undefined; change: (patch: Partial<Going> | null) => void };
export function goingBy(id: number): OneGoing {
  return {
    now: () => [...known.values()].flatMap((k) => k.going).find((x) => x.id === id),
    change: (patch) => {
      const at = [...known].find(([, k]) => k.going.some((x) => x.id === id))?.[0];
      if (at !== undefined) put(at, { going: knownOf(at).going.flatMap((x) => (x.id !== id ? [x] : patch ? [{ ...x, ...patch }] : [])) });
    },
  };
}
/**
 * One message on its way for a conversation: `work` makes the request and sends it with what it is given, which asks
 * until the Space answers (send-once.ts), for as long as the page is open or until the person has it back.
 */
export async function deliver<T>(key: string, turn: Turn, work: (send: Send) => Promise<T>, asks: Pick<SendOptions, "waitsMs"> = {}): Promise<T> {
  const ctrl = new AbortController();
  const { now, change } = goes(key, { turn, asking: false, stop: () => ctrl.abort(new AnswerLost()) });
  try {
    return await work((post) => {
      // Kept with its id before it leaves: a page that ends now can still ask whether it arrived.
      if (!post.before) change({ post, asking: false });
      const from = Date.now();
      const onLost = (times: number) => (times >= TELL_AFTER || Date.now() - from > TELL_AFTER_MS) && !now()?.asking && change({ asking: true });
      return sendOnce(post, { ...asks, forMs: Infinity, signal: ctrl.signal, onLost });
    });
  } finally {
    change(null);
  }
}

/** How a turn names the conversation it goes on with. */
const whereOf = (c: Reach): Record<string, unknown> =>
  c.forkOf && !c.sid ? { sessionId: c.forkOf, fork: true } : { ...(c.sid ? { sessionId: c.sid } : {}), ...(c.listed ? { conversationId: c.key } : c.source === "develop" && c.ref !== null ? { develop: c.ref } : {}) };

/** Ask something beside a conversation (docs/develop.md#side-questions): it goes on meanwhile and never hears of it. */
export async function askAside(c: Reach, settings: TurnSettings, question: string): Promise<void> {
  const aside: Aside = { question, runId: null };
  const before = knownOf(c.key).aside;
  if (before?.runId) void stopRunAt(c.base, before.runId).catch(() => {});
  put(c.key, { aside });
  const told = (patch: Partial<Aside>) => knownOf(c.key).aside === aside && put(c.key, { aside: { ...aside, ...patch } });
  try {
    const where = c.source === "develop" && c.ref !== null && !c.machine ? { develop: c.ref } : whereOf(c);
    told({ runId: (await startChat(c.base, { ...where, aside: true }, settings, { message: question, images: [] })).runId });
  } catch (e) {
    told({ error: (e as Error).message });
  }
}
export const closeAside = (key: string) => put(key, { aside: undefined });

/** What the message box of a conversation is known by: a Develop session here has its number, and with it its files and commands. */
export const boxOf = (v: Pick<ConversationView, "id" | "source" | "machine" | "ref">): SessionKey => (v.source === "develop" && v.ref !== null && !v.machine ? v.ref : v.id);

/** A topic here that has no conversation yet: its next message is an order for its lead, which takes one picture and nothing that is open beside it (docs/orders.md). */
export const beginsAsOrder = (c: Pick<Reach, "source" | "sid" | "ref" | "machine">): boolean => c.source === "topic" && !c.sid && c.ref !== null && !c.machine;
/** Why such a message with more pictures is not sent; the page has its own words for it (`refusal`). */
export const ONE_PICTURE = "The first message here takes one picture.";

/** Start a turn on a conversation; `run` is null when the Space starts it by itself (a topic's first order). */
export async function startOn(c: Reach, settings: TurnSettings, turn: Turn, extra: Record<string, unknown> = {}, send: Send = sendOnce): Promise<{ run: string | null; conversation: string | null }> {
  // The process started for this message is taken: the next one has another.
  warmed.clear();
  // A peer's numbers are its own: there the conversation is named by its id, which that Space knows too. The
  // first turn of a session made there has no id yet, and that Space's number is what names it.
  if (c.source === "develop" && c.ref !== null && !c.machine) return { run: await startTurn({ id: c.ref, ...settings }, turn, send), conversation: null };
  if (beginsAsOrder(c)) {
    if (turn.images.length > 1) throw new Error(ONE_PICTURE);
    const image = turn.images[0];
    const id = requestId();
    const r = await send({ id, url: "/api/orders", body: JSON.stringify({ id, text: turn.message, topic: c.ref, ...(image ? { image: { mediaType: image.mediaType, data: image.data } } : {}), ...(settings.model ? { model: settings.model } : {}), ...(settings.effort ? { effort: settings.effort } : {}), ...(settings.permission === "plan" ? { mode: "plan" } : {}) }) });
    if (!r.ok) throw new Error((await bodyFields(r))?.error?.toString() || `HTTP ${r.status}`);
    return { run: null, conversation: null };
  }
  // The Space knows the session's newest id better than a page that was left open, and a conversation whose first turn named none.
  // "Ask first" is said too: a turn without a mode takes the Space's level, which may be freer.
  const r = await startChat(c.base, { permissionMode: "default", ...extra, ...whereOf(c) }, settings, turn, send);
  return { run: r.runId, conversation: r.conversation ? conversationId(c.machine, r.conversation) : null };
}

/** How long a process started for a message still to come is taken as there; the Space keeps it a little longer. */
const WARM_MS = 2 * 60_000;
const warmed = new Map<string, number>();
/**
 * The person began to write to `c`: its next turn's process is started, once for the settings it would run with.
 * `project`: the message will begin a session there. A copy and a topic without a conversation have none to start.
 */
export function warmUp(c: Reach, settings: TurnSettings, project: number | null = null, now = Date.now()): void {
  if (c.forkOf || (c.source === "topic" && !c.sid)) return;
  const own = c.source === "develop" && !c.machine;
  const where = project !== null ? { project } : own ? { develop: c.ref } : { ...(c.sid ? { sessionId: c.sid } : {}), ...(c.listed ? { conversationId: c.key } : {}) };
  const base = own ? developerBase : c.base;
  // "Ask first" is said, as `startOn` says it.
  const what = { ...(own ? {} : { permissionMode: "default" }), ...where };
  const key = JSON.stringify([base, what, settings]);
  if (now - (warmed.get(key) ?? -Infinity) < WARM_MS) return;
  warmed.clear();
  warmed.set(key, now);
  void warmChat(base, what, settings);
}

/** Start a turn and have it known while its message still counts as on its way: what waits behind it never finds neither. */
export async function begun(c: Reach, settings: TurnSettings, turn: Turn, over: string | null, send: Send): Promise<{ run: string | null }> {
  const { run } = await startOn(c, settings, turn, {}, send);
  if (run) started(c.key, run, over, turn);
  return { run };
}

const draining = new Set<string>();
/** The queue as one message once the turn it waited for ended (a command in it as a turn of its own). What the Space refuses goes back, and waits for the person. */
export async function drain(c: Reach, settings: TurnSettings, over: string | null): Promise<void> {
  const { queue, refused, held, going: before } = knownOf(c.key);
  // One that is still on its way may turn out to be for this queue, or the turn it waits for.
  if (!queue.length || isEdited(queue) || held || refused !== undefined || before.some((g) => !g.kept) || draining.has(c.key)) return;
  const { turn, rest } = nextOfQueue(queue);
  const going = queue.slice(0, queue.length - rest.length);
  // What stays behind must not go while this one is on its way.
  draining.add(c.key);
  try {
    // Among those on their way before it leaves the queue: a page that ends in between has it still.
    const sent = deliver(c.key, turn, (send) => begun(c, settings, turn, over, send));
    put(c.key, { queue: rest });
    await sent;
  } catch (e) {
    put(c.key, { queue: [...going, ...knownOf(c.key).queue] });
    holdQueue(c.key, (e as Error).message);
  } finally {
    draining.delete(c.key);
  }
}

const watching = new Map<string, AbortController>();
/** A conversation left with messages waiting: its run is followed from here, and they go when it ends. */
export function watchQueue(c: Reach, settings: TurnSettings, runId: string, follow: typeof followRun = followRun): void {
  if (!knownOf(c.key).queue.length || watching.has(c.key)) return;
  const ctrl = new AbortController();
  watching.set(c.key, ctrl);
  follow(c.base, runId, () => {}, { signal: ctrl.signal }).then(
    () => {
      watching.delete(c.key);
      return drain(c, settings, runId);
    },
    () => void watching.delete(c.key),
  );
}
export function unwatchQueue(key: string): void {
  watching.get(key)?.abort();
  watching.delete(key);
}

// ------------------------------------------------------------------ what the person chose for a conversation

/** The person's own choices for a conversation; an absent one follows the Space (the permission) or the session (the model). */
export type Choice = { permission?: Level; model?: string | null; effort?: string | null };
const choice = object({ permission: optional(lenient(oneOf(LEVELS))), model: optional(nullable(string)), effort: optional(nullable(string)) });
const choiceKey = (key: string) => `shell.talk.${key}`;

export function readChoice(key: string, kv: () => KV | null = browserStorage): Choice {
  const raw = storedIn(kv).getJson(choiceKey(key));
  if (raw === undefined) return {};
  try {
    const c = decodeValue(raw, choice, "a conversation's choice");
    return { ...(c.permission ? { permission: c.permission } : {}), ...(c.model !== undefined ? { model: c.model } : {}), ...(c.effort !== undefined ? { effort: c.effort } : {}) };
  } catch {
    return {};
  }
}
export function writeChoice(key: string, c: Choice, kv: () => KV | null = browserStorage): void {
  const store = storedIn(kv);
  if (Object.keys(c).length) store.setJson(choiceKey(key), c);
  else store.remove(choiceKey(key));
}

/** `GET /api/delegations`, as far as a child's level needs it. */
export const delegated = object({ delegations: array(object({ permission: oneOf(LEVELS), to: object({ machine: string, session: nullable(string), runId: nullable(string) }) })) });
/** The level the newest delegation gave this child; null when none of them is its. */
export const childLevel = (all: ReturnType<typeof delegated>["delegations"], v: Pick<ConversationView, "sid" | "runId">): Level | null =>
  all.findLast((d) => !d.to.machine && ((!!v.sid && d.to.session === v.sid) || (!!v.runId && d.to.runId === v.runId)))?.permission ?? null;

/** A Develop session holds its own settings; any other conversation the person's choice over the Space's level. */
export function settingsOf(session: Pick<SessionView, "model" | "permission" | "effort"> | null, c: Choice, level: Level): TurnSettings {
  if (session) return { model: session.model, permission: session.permission, effort: session.effort };
  return { model: c.model ?? null, permission: c.permission ?? level, effort: c.effort ?? null };
}

// ------------------------------------------------------------------ what other places hand to the start and to a conversation

/** Words for the start's box, from a link, a card or an app; `send` sends them at once (a chosen quick action). */
export type Prime = { text?: string; send?: boolean; intentId?: string; forkOf?: ConversationView; at: number };
let prime: Prime | null = null;
const primeListeners = new Set<() => void>();
export function primeStart(p: Omit<Prime, "at"> | null): void {
  prime = p ? { ...p, at: Date.now() } : null;
  for (const l of primeListeners) l();
}
export const usePrime = (): Prime | null =>
  useSyncExternalStore((l) => (primeListeners.add(l), () => void primeListeners.delete(l)), () => prime, () => null);

/** Words from elsewhere (an app beside it, a link) for the open conversation's box; never sent by themselves. */
let words: { key: string; text: string; images: ChatImage[]; at: number } | null = null;
const wordListeners = new Set<() => void>();
export function putWords(key: string, text: string, images: ChatImage[] = []): void {
  words = { key, text, images, at: Date.now() };
  for (const l of wordListeners) l();
}
export const useWords = (key: string) => {
  const w = useSyncExternalStore((l) => (wordListeners.add(l), () => void wordListeners.delete(l)), () => words, () => null);
  return w?.key === key ? w : null;
};

/** A search hit: the message of a conversation to scroll to once it is drawn. */
let hit: { key: string; seq: number } | null = null;
const hitListeners = new Set<() => void>();
export function revealIn(key: string, seq: number): void {
  hit = { key, seq };
  for (const l of hitListeners) l();
}
export const useHit = () => useSyncExternalStore((l) => (hitListeners.add(l), () => void hitListeners.delete(l)), () => hit, () => null);
export const hitDone = () => {
  hit = null;
  for (const l of hitListeners) l();
};

// ------------------------------------------------------------------ what a file link asks of the Files tab

type FileAsk = { path: string; line?: number; at: number };
const asks = new Map<number, FileAsk>();
const askListeners = new Set<() => void>();
/** The Files tab beside the conversation opens at this file (CodeTab.tsx takes it). */
export function askFile(session: number, path: string, line?: number): void {
  asks.set(session, { path, ...(line !== undefined ? { line } : {}), at: Date.now() });
  for (const l of askListeners) l();
}
export const fileAsked = (session: number): FileAsk | undefined => asks.get(session);
export function onFileAsk(l: () => void): () => void {
  askListeners.add(l);
  return () => void askListeners.delete(l);
}
