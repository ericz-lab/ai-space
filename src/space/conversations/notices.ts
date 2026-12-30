import type { Delegation } from "../agents/delegation-store.ts";
import type { DelegationView } from "../agents/delegation-view.ts";
import { type RunInfo, type RunRegistry, isOwnRequest } from "../agents/runs.ts";
import { NO_RUNTIME } from "../agents/turn.ts";
import type { NotifySetting } from "../develop/store.ts";
import { redact } from "../feedback/context.ts";
import type { ReplyTarget } from "../notify/reply.ts";
import { type TurnWords, askedWords, endWords, needsWords, nextUntold, requestIds } from "../notify/turn.ts";
import { clip } from "../text.ts";
import type { OpenConversations } from "./open.ts";
import type { ConversationRow } from "./store.ts";

/**
 * Notifications of ordinary conversations (docs/notify.md#conversations): one when a turn waits for the person,
 * and, set so, one when a turn ends or fails; none while the conversation is open in a page someone looks at.
 * The setting is the Develop page's, whose sessions tell of themselves (develop/status.ts).
 *
 * Left to who tells already: a topic's and a group's turns (Orders), a Develop session's, what a conversation an
 * app started asks (talks/service.ts), and a delegate's end, which its delegator hears. A delegate that waits is
 * told of here unless a topic started it, one on another machine by this Space alone; so is a delegate's result
 * that is held, since nothing goes on until the person does. A run nobody talks with (an
 * app's, a script's, a scheduled one's) tells of nothing but ai-space's own question, which only the person can
 * answer; a side question is in no list this reads.
 */

export type ConversationNotice = TurnWords & { url: string; key: string; reply?: ReplyTarget };

export type ConversationNoticesOptions = {
  runs: Pick<RunRegistry, "watch" | "onChange" | "askingOf" | "openRequests" | "unattended">;
  conversations: { rowOf(run: RunInfo): ConversationRow | undefined; rowAt(agent: string, session: string): ConversationRow | undefined };
  open: Pick<OpenConversations, "has" | "onLeave">;
  /** The delegation a run is the delegate's turn of. */
  delegationOf: (run: string) => Pick<Delegation, "rootAgent" | "rootSession"> | undefined;
  /** Follow the delegations (agents/delegations.ts `onChange`), for those on another machine. */
  onDelegation?: (fn: (d: DelegationView) => void) => () => void;
  /** Follow the results no turn was given (agents/delegations.ts `onHeld`), each once, with the reason. */
  onHeld?: (fn: (d: Pick<DelegationView, "label" | "from" | "root" | "to">, why: string) => void) => () => void;
  /** Whether an app started the conversation (docs/talks.md). */
  isTalk: (id: string) => boolean;
  setting: () => NotifySetting;
  notify: (n: ConversationNotice) => Promise<void>;
  /** The notice with this key was answered: it asks for nothing any more. */
  settled: (key: string) => void;
  /** The panel's address; "" for a relative link. */
  panelBase: string;
  /** How long a request waits before it is told of. */
  unansweredMs?: number;
  log?: (line: string) => void;
};

/**
 * Not at once, as Develop does it: the old panel, an app's assistant and the phone apps' own chat do not say that
 * they show a conversation, and whoever sits in front of one has answered by then.
 */
const UNANSWERED_MS = 20_000;

/** What waits: where it shows (any of `at` open: seen), the ids of the requests open now, and what to send: it names the first. */
type Need = { at: string[]; open: string[]; notice: () => ConversationNotice };
type Wait = { need: () => Need | undefined; timer?: ReturnType<typeof setTimeout>; /** The key of the notice that told of it. */ told?: string; /** The requests the person was told of. */ asked: Set<string> };

export class ConversationNotices {
  /** Each run (and each delegation on another machine) that waits for the person. */
  private readonly waits = new Map<string, Wait>();
  private readonly offs: (() => void)[];

  constructor(private readonly opts: ConversationNoticesOptions) {
    this.offs = [
      opts.runs.onChange((change, run) => {
        if (change !== "session") this.follow(run.id, opts.runs.askingOf(run.id).length > 0, () => this.needOf(run));
      }),
      opts.runs.watch((news) => {
        if (news.type !== "run") return;
        if (news.run.status !== "running") this.ended(news.run);
        else if (news.run.trigger === "user") this.wentOn(news.run);
      }),
      opts.onDelegation?.((d) => {
        if (d.to.machine) this.follow(`delegation:${d.id}`, d.state === "waiting", () => this.needThere(d), d.state === "running" || d.state === "done" || d.state === "stopped");
      }) ?? (() => {}),
      opts.onHeld?.((d, why) => this.held(d, why)) ?? (() => {}),
      // Left without an answer: what was seen and not told of has its time again.
      opts.open.onLeave(() => {
        for (const [key, w] of this.waits) if (!w.timer && this.toTell(w)) this.arm(key, w);
      }),
    ];
  }

  close(): void {
    for (const off of this.offs) off();
    for (const key of [...this.waits.keys()]) this.over(key);
  }

  // ------------------------------------------------------------------ waiting

  /** `answered`: how a wait that is over ended; one nobody answered (the turn failed or timed out) stays for the person to see. */
  private follow(key: string, waiting: boolean, need: Wait["need"], answered = true): void {
    const now = this.waits.get(key);
    if (!waiting) return this.over(key, answered);
    if (now) {
      now.need = need;
      // Another request may wait still, once the one they were told of is answered.
      if (now.told && !now.timer && this.toTell(now)) this.arm(key, now);
      return;
    }
    const w: Wait = { need, asked: new Set() };
    this.waits.set(key, w);
    this.arm(key, w);
  }

  /** Whether a wait has something the person was not told of: all of it, or what is left after they answered (`nextUntold`). */
  private toTell(w: Wait): boolean {
    return !w.told || nextUntold(w.asked, w.need()?.open ?? [], (id) => id) !== undefined;
  }

  private over(key: string, answered = false): void {
    const w = this.waits.get(key);
    clearTimeout(w?.timer);
    this.waits.delete(key);
    // A conversation's delegates on other machines share its notice: done once none of them waits.
    if (answered && w?.told && ![...this.waits.values()].some((x) => x.told === w.told)) this.opts.settled(w.told);
  }

  /** The person writes in a conversation that asked them something before, also before a restart: that is dealt with. */
  private wentOn(run: RunInfo): void {
    const row = this.opts.conversations.rowOf(run);
    if (row?.source === "chat") this.opts.settled(needsKey(row.id));
    if (row) this.opts.settled(heldKey(row.id));
  }

  private arm(key: string, w: Wait): void {
    w.timer = setTimeout(() => {
      w.timer = undefined;
      const need = this.waits.get(key) === w && this.opts.setting() !== "off" ? w.need() : undefined;
      if (!need || !this.toTell(w) || this.seen(need.at)) return;
      const notice = need.notice();
      w.told = notice.key;
      if (need.open[0] !== undefined) w.asked.add(need.open[0]);
      this.send(notice);
    }, this.opts.unansweredMs ?? UNANSWERED_MS);
    w.timer.unref?.();
  }

  private needOf(run: RunInfo): Need | undefined {
    const { runs, conversations } = this.opts;
    if (run.runtime === NO_RUNTIME || (runs.unattended(run.id) && !runs.askingOf(run.id).some(isOwnRequest))) return undefined;
    const row = conversations.rowOf(run);
    if (row?.source !== "chat" || this.opts.isTalk(row.id)) return undefined;
    const from = this.rootOf(run.id);
    if (from?.source === "topic") return undefined;
    return { at: [row.id, ...(from ? [from.id] : [])], open: requestIds(runs.openRequests(run.id)), notice: () => this.noticeOf(row, run, "needs", needsWords(nameOf(row), runs.openRequests(run.id), "The agent asks you something.")) };
  }

  /** A delegate on another machine: that machine says nothing, and the answer is given where the delegator is. */
  private needThere(d: DelegationView): Need | undefined {
    const root = d.root ?? d.from;
    const row = root.session ? this.opts.conversations.rowAt(root.agent, root.session) : undefined;
    if (!row || row.source === "topic") return undefined;
    const who = `${d.to.title || d.to.role} on ${d.to.machine}`;
    const words = askedWords(d.asking[0] ? `${who}: ${d.asking[0]}` : "", `${who} asks you something.`);
    // Its requests come without their ids: the words are what tells them apart.
    return { at: [row.id], open: d.asking, notice: () => ({ level: "warn", title: `Waiting for you: ${nameOf(row)}`, ...words, url: this.url(row.id), key: needsKey(row.id) }) };
  }

  // ------------------------------------------------------------------ ends

  private ended(run: RunInfo): void {
    const { opts } = this;
    this.over(run.id, run.status === "done" || run.status === "stopped");
    if (opts.setting() !== "all" || run.status === "stopped" || run.runtime === NO_RUNTIME || opts.runs.unattended(run.id) || opts.delegationOf(run.id)) return;
    const row = opts.conversations.rowOf(run);
    if (row?.source !== "chat" || this.seen([row.id])) return;
    this.send(this.noticeOf(row, run, "end", endWords(nameOf(row), run, "The turn ended.")));
  }

  /** A delegate's result came back and no turn reads it: said at once, as an end is, to whoever does not see the conversation. */
  private held(d: Pick<DelegationView, "label" | "from" | "root" | "to">, why: string): void {
    const root = d.root ?? d.from;
    const row = root.session ? this.opts.conversations.rowAt(root.agent, root.session) : undefined;
    // A topic's: Orders tells of it.
    if (!row || row.source === "topic" || this.opts.setting() === "off" || this.seen([row.id])) return;
    const text = clip(`${d.label} (${d.to.title || d.to.role}) came back and the agent has not read it${why ? `: ${redact(why)}` : ""}. Write in the conversation to go on.`, 400);
    this.send({ level: "warn", title: `Waiting for you: ${nameOf(row)}`, text, url: this.url(row.id), key: heldKey(row.id), ...(row.source === "chat" ? { reply: { kind: "session", agent: root.agent, session: root.session! } } : {}) });
  }

  // ------------------------------------------------------------------ internals

  /** The conversation all of a delegate's work started from. */
  private rootOf(run: string): ConversationRow | undefined {
    const d = this.opts.delegationOf(run);
    return d?.rootSession ? this.opts.conversations.rowAt(d.rootAgent, d.rootSession) : undefined;
  }

  private seen(ids: string[]): boolean {
    return ids.some((id) => this.opts.open.has(id));
  }

  private noticeOf(row: ConversationRow, run: RunInfo, kind: "needs" | "end", words: TurnWords): ConversationNotice {
    const session = run.sid ?? run.sessionId ?? row.sid;
    return { ...words, url: this.url(row.id), key: kind === "needs" ? needsKey(row.id) : `conversation:${row.id}:end`, ...(session ? { reply: { kind: "session", agent: row.agent, session } } : {}) };
  }

  private url(id: string): string {
    return `${this.opts.panelBase}/#/talk/${encodeURIComponent(id)}`;
  }

  private send(n: ConversationNotice): void {
    this.opts.notify(n).catch((e: Error) => (this.opts.log ?? ((l) => console.error(`[conversations] ${l}`)))(`${n.key}: notification not sent: ${e.message}`));
  }
}

const needsKey = (id: string) => `conversation:${id}:needs`;
const heldKey = (id: string) => `conversation:${id}:held`;
const nameOf = (row: ConversationRow) => clip(row.title.replace(/\s+/g, " ").trim() || row.agent, 80);
