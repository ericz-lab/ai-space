import { ASSISTANT_AGENT } from "../agents/builtin.ts";
import type { SteerInput } from "../runtimes/types.ts";
import { type RunInfo, type RunRegistry, isOwnRequest } from "../agents/runs.ts";
import { type TurnStart, startTurn } from "../agents/turn.ts";
import type { ConversationService } from "../conversations/service.ts";
import { answeredText, finalText } from "../feedback/prompt.ts";
import type { Handler } from "../http.ts";
import { type PendingRequest, pendingOf } from "../notify/reply.ts";
import type { PermissionService } from "../permissions/service.ts";
import { cutText } from "../text.ts";
import { LEVEL_MODE, narrower } from "../permissions/types.ts";
import type { AnswerRow, MessageRow, MessengerStore, PersonRow } from "./store.ts";
import { APPROVAL_CODE, BIND_CODE, type Lang, type Said, bindCodeOf, commandOf, decisionOf, framed, langOf, newCode, say, split, visible } from "./text.ts";
import { type Connection, type Incoming, type Messenger, type MessengerView, type Platform, SendLater } from "./types.ts";

/**
 * Agents talked to from a chat app (docs/messengers.md): who is heard, the turns their messages start, and what goes
 * back. Nothing here knows the platform; `Messenger` does.
 *
 * A bound person is not the owner. Their turns run at "ask first" at most and without a run token, so no `space` command
 * is allowed beforehand; they can say yes to one request at a time, and only when the owner let them.
 */

const MINUTE = 60_000;
export const LIMITS = { aMinute: 20, waiting: 20, text: 10_000, parts: 8, codes: 10, wrongCodes: 20, codeMs: 10 * MINUTE, detail: 1500, answerMs: 24 * 60 * MINUTE } as const;
/** Between tries of answers that could not be sent, twice as long each time. */
const AGAIN = { first: MINUTE, longest: 30 * MINUTE };
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,39}$/u;

export class MessengerError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export type MessengerOptions = {
  platform: Platform;
  /** The platform's own name, in the line above each message. */
  title: string;
  store: MessengerStore;
  runs: RunRegistry;
  conversations: Pick<ConversationService, "create" | "drop" | "local" | "ofRun">;
  permissions: Pick<PermissionService, "resolve">;
  /** The agents' chat route, called in process. */
  chat: Handler;
  /** The agents a person may be given. */
  agents: () => { id: string; title: string }[];
  /** Values never to leave in an answer. */
  secrets?: () => string[];
  now?: () => number;
  /** The first wait before an unsent answer is tried again, for tests. */
  againMs?: number;
  log?: (line: string) => void;
};

/** A turn a person's messages started. */
type Turn = { run: string; user: string; message: string; lines: string[]; answers: number; told: Set<string>; codes: Map<string, string>; question?: PendingRequest; ownerTold: boolean };

export class MessengerService {
  private messenger: Messenger | undefined;
  private appId: string | null = null;
  private readonly turns = new Map<string, Turn>();
  /** People whose messages are being looked at now; true: something changed meanwhile, so look again. */
  private readonly busy = new Map<string, boolean>();
  /** Codes to bind with, by code. */
  private readonly codes = new Map<string, { name: string; agent: string; approve: boolean; until: number }>();
  private wrong = 0;
  private readonly recent = new Map<string, number[]>();
  private readonly toldFast = new Map<string, number>();
  /** People whose answers are being sent now. */
  private readonly sending = new Set<string>();
  private again: ReturnType<typeof setTimeout> | undefined;
  private againMs: number;
  private readonly offs: (() => void)[];
  private readonly now: () => number;
  private closed = false;

  constructor(private readonly o: MessengerOptions) {
    this.now = o.now ?? Date.now;
    this.againMs = o.againMs ?? AGAIN.first;
    this.offs = [
      // A turn that ended makes room for what waits, whoever started it.
      o.runs.watch((news) => { if (news.type === "run" && news.run.status !== "running") this.pumpAll(); }),
      o.runs.onChange((change, run) => { if (change === "asking") this.asks(run.id); }),
    ];
  }

  // ------------------------------------------------------------------ connection

  /** Connects with `messenger`, or with none ends the connection. The people stay. */
  use(messenger: Messenger | undefined, appId: string | null): void {
    this.messenger?.stop();
    this.messenger = messenger;
    this.appId = appId;
    messenger?.start({ message: (m) => this.receive(m), changed: () => { if (messenger.connection().state === "ready") this.sendAll(); } });
    if (messenger) this.resume();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.again);
    this.messenger?.stop();
    for (const off of this.offs) off();
  }

  /** What an earlier process left: a turn it could not end, an answer it did not send, messages that wait. */
  private resume(): void {
    for (const m of this.o.store.open("running")) {
      if (m.run && this.turns.has(m.run)) continue;
      const run = m.run ? this.o.runs.get(m.run) : null;
      if (run?.status === "running" || !run) this.finish(m, this.text(m.user, "cutOff"));
      else this.follow(run.id, m);
    }
    this.sendAll();
    this.pumpAll();
  }

  // ------------------------------------------------------------------ what the owner does

  view(): Omit<MessengerView, "fixed"> {
    const connection: Connection = this.messenger?.connection() ?? { state: "off" };
    this.dropCodes();
    return {
      platform: this.o.platform, connection, appId: this.appId,
      people: this.o.store.people().map((p) => ({ name: p.name, agent: p.agent, approve: p.approve, ...(p.conversation ? { conversation: `/#/talk/${encodeURIComponent(p.conversation)}` } : {}), createdAt: iso(p.createdAt), ...(p.lastAt ? { lastAt: iso(p.lastAt) } : {}) })),
      waiting: [...this.codes.values()].map((c) => ({ name: c.name, expiresAt: iso(c.until) })),
      ignored: this.o.store.ignored().map((i) => ({ reason: i.reason, count: i.count, lastAt: iso(i.lastAt) })),
    };
  }

  /** A code to send to the bot, or with `id` the person at once. */
  bind(p: { name: string; agent?: string; approve?: boolean; id?: string }): { code?: string; expiresAt?: string } {
    const name = p.name.trim();
    if (!NAME_RE.test(name)) throw new MessengerError(400, "name must be 1-40 letters, digits, spaces, dots, dashes or underscores");
    this.dropCodes();
    if (this.o.store.named(name)) throw new MessengerError(409, `${name} is bound already (unbind first)`);
    const agent = this.agent(p.agent);
    const approve = p.approve === true;
    if (p.id !== undefined) {
      if (!/^[\w-]{4,100}$/.test(p.id)) throw new MessengerError(400, "that is not a user id");
      if (this.o.store.person(p.id)) throw new MessengerError(409, "that id is bound already");
      this.o.store.addPerson({ user: p.id, tenant: "", name, agent, approve, createdAt: this.now() });
      return {};
    }
    for (const [code, c] of this.codes) if (c.name === name) this.codes.delete(code);
    if (this.codes.size >= LIMITS.codes) throw new MessengerError(409, "too many codes are waiting");
    const code = newCode(BIND_CODE), until = this.now() + LIMITS.codeMs;
    this.codes.set(code, { name, agent, approve, until });
    this.wrong = 0;
    return { code, expiresAt: iso(until) };
  }

  set(name: string, patch: { agent?: string; approve?: boolean }): void {
    const p = this.need(name);
    const agent = patch.agent === undefined ? p.agent : this.agent(patch.agent);
    // Another agent has its own conversations.
    this.o.store.patchPerson(p.user, { ...(patch.approve === undefined ? {} : { approve: patch.approve }), ...(agent === p.agent ? {} : { agent, conversation: null }) });
  }

  /** At once: what waits is dropped and what runs is stopped, with no answer. */
  unbind(name: string): void {
    const waiting = [...this.codes].find(([, c]) => c.name === name);
    if (waiting && !this.o.store.named(name)) return void this.codes.delete(waiting[0]);
    const p = this.need(name);
    this.o.store.removePerson(p.user);
    for (const t of this.turnsOf(p.user)) {
      this.turns.delete(t.run);
      this.o.runs.stop(t.run);
    }
  }

  unbindAll(): void {
    this.codes.clear();
    for (const p of this.o.store.people()) this.unbind(p.name);
  }

  private need(name: string): PersonRow {
    const p = this.o.store.named(name);
    if (!p) throw new MessengerError(404, `nobody called ${name} is bound`);
    return p;
  }

  private agent(id: string | undefined): string {
    const agent = id || ASSISTANT_AGENT;
    if (!this.o.agents().some((a) => a.id === agent)) throw new MessengerError(400, `${agent} is not an agent to talk to from here`);
    return agent;
  }

  private dropCodes(): void {
    for (const [code, c] of this.codes) if (c.until <= this.now()) this.codes.delete(code);
  }

  // ------------------------------------------------------------------ what comes in

  /** Keeps a message or drops it. Returns at once, so that the platform hears in time that it arrived. */
  receive(m: Incoming): void {
    if (this.closed) throw new Error("ai-space is going down");
    if (this.o.store.seen(m.id)) return;
    const now = this.now();
    if (!m.person || !m.direct) return this.o.store.ignore(m.person ? "group" : "bot", now);
    const p = this.o.store.person(m.user);
    // An id bound by hand has no organization yet: it is the one of the first message.
    if (p && p.tenant === "" && m.tenant) this.o.store.patchPerson(p.user, { tenant: m.tenant });
    if (!p || (p.tenant !== "" && p.tenant !== m.tenant)) {
      if (!p && this.boundBy(m, now)) return;
      return this.o.store.ignore("stranger", now);
    }
    const keep = (state: "waiting" | "done") => this.o.store.add({ id: m.id, user: m.user, text: state === "done" ? "" : m.text!, at: now, state });
    this.o.store.patchPerson(p.user, { lastAt: now, ...(m.text ? { lang: langOf(m.text, p.lang) } : {}) });
    const refuse = (why: Said & ("textOnly" | "tooLong" | "tooFast")) => { keep("done"); this.tell(p.user, this.text(p.user, why), `${m.id}:${why}`); };
    if (m.text === null || !m.text.trim()) return refuse("textOnly");
    if (m.text.length > LIMITS.text) return refuse("tooLong");
    const recent = (this.recent.get(p.user) ?? []).filter((t) => t > now - MINUTE);
    if (recent.length >= LIMITS.aMinute || (!commandOf(m.text) && this.o.store.open("waiting", p.user).length >= LIMITS.waiting)) {
      // Said once: an answer to each would be a flood of its own.
      if ((this.toldFast.get(p.user) ?? 0) > now - MINUTE) return keep("done");
      this.toldFast.set(p.user, now);
      return refuse("tooFast");
    }
    this.recent.set(p.user, [...recent, now]);
    keep("waiting");
    setTimeout(() => void this.pump(p.user), 0);
  }

  /** A code of the owner's, sent by someone not bound yet. */
  private boundBy(m: Incoming, now: number): boolean {
    this.dropCodes();
    const code = m.text === null || !this.codes.size ? undefined : bindCodeOf(m.text);
    if (!code) return false;
    const c = this.codes.get(code);
    if (!c) {
      if (++this.wrong >= LIMITS.wrongCodes) this.codes.clear();
      return false;
    }
    this.codes.delete(code);
    if (this.o.store.named(c.name)) return false;
    this.o.store.addPerson({ user: m.user, tenant: m.tenant, name: c.name, agent: c.agent, approve: c.approve, createdAt: now });
    this.o.store.add({ id: m.id, user: m.user, text: "", at: now, state: "done" });
    this.tell(m.user, this.text(m.user, "bound", this.o.agents().find((a) => a.id === c.agent)?.title ?? c.agent), `${m.id}:bound`);
    return true;
  }

  // ------------------------------------------------------------------ turns

  private pumpAll(): void {
    for (const user of new Set(this.o.store.open("waiting").map((m) => m.user))) void this.pump(user);
  }

  /** Work through what a person sent, in order, as far as it goes now. */
  private async pump(user: string): Promise<void> {
    if (this.closed || !this.messenger) return;
    if (this.busy.has(user)) return void this.busy.set(user, true);
    this.busy.set(user, false);
    try {
      this.control(user);
      for (let m = this.o.store.open("waiting", user)[0]; m; m = this.o.store.open("waiting", user)[0]) {
        if (!(await this.take(user, m)) || this.closed) break;
        this.control(user);
      }
    } catch (e) {
      this.log(`a message could not be worked on: ${(e as Error).message}`);
    } finally {
      const again = this.busy.get(user);
      this.busy.delete(user);
      if (again) setTimeout(() => void this.pump(user), 0);
    }
  }

  /** `/stop` and `/new` hold for everything sent before them, so they do not wait their turn. */
  private control(user: string): void {
    const waiting = this.o.store.open("waiting", user);
    const at = waiting.findLastIndex((m) => { const c = commandOf(m.text); return c === "stop" || c === "new"; });
    if (at < 0) return;
    const command = commandOf(waiting[at]!.text);
    const before = waiting.slice(0, at + 1);
    for (const m of before) this.o.store.done(m.id);
    let stopped = before.some((m) => commandOf(m.text) === undefined);
    for (const t of this.turnsOf(user)) {
      this.turns.delete(t.run);
      this.o.store.done(t.message);
      stopped = this.o.runs.stop(t.run) || stopped;
    }
    if (before.some((m) => commandOf(m.text) === "new")) this.o.store.patchPerson(user, { conversation: null });
    this.tell(user, this.text(user, command === "new" ? "fresh" : stopped ? "stopped" : "idle"), `${waiting[at]!.id}:${command}`);
  }

  /** One message; false when it has to wait for the turn that runs. */
  private async take(user: string, m: MessageRow): Promise<boolean> {
    const p = this.o.store.person(user);
    if (!p) return this.o.store.done(m.id), true;
    if (commandOf(m.text) === "help") {
      this.o.store.done(m.id);
      this.tell(user, this.text(user, "bound", this.o.agents().find((a) => a.id === p.agent)?.title ?? p.agent), `${m.id}:help`);
      return true;
    }
    const mine = this.turnsOf(user)[0];
    const decision = decisionOf(m.text);
    if (decision) {
      this.o.store.done(m.id);
      const done = mine !== undefined && this.decide(p, mine, decision);
      this.tell(user, this.text(user, done ? "answered" : p.approve ? "over" : "owner"), `${m.id}:decided`);
      return true;
    }
    if (mine) {
      if (this.answered(mine, m)) return true;
      if (!this.o.runs.steerable(mine.run)) return false;
      const input: SteerInput = { message: framed(this.o.title, p.name, m.text) };
      try {
        await this.o.runs.steer(mine.run, input);
      } catch {
        // It ended, or is between two steps: the message waits for the next turn.
        return false;
      }
      this.o.store.done(m.id);
      return true;
    }
    return this.begin(p, m);
  }

  private async begin(p: PersonRow, m: MessageRow): Promise<boolean> {
    let id = p.conversation;
    if (id && !this.o.conversations.local().some((c) => c.id === id && c.agent === p.agent)) id = null;
    const made = id === null;
    if (id === null) id = this.o.conversations.create(p.agent, `${p.name}: ${cutText(m.text.replace(/\s+/g, " ").trim(), 60)}`);
    // Never above "ask first", whatever the owner set for the agent: this is not the owner speaking.
    const level = narrower(this.o.permissions.resolve({ agent: p.agent }).level, "ask");
    let turn: TurnStart;
    try {
      turn = await startTurn(this.o.chat, p.agent, { message: framed(this.o.title, p.name, m.text), conversationId: id, permissionMode: LEVEL_MODE[level] ?? "default", interactive: true }, { noRunToken: true });
    } catch (e) {
      turn = { started: false, status: 500, busy: false, reason: (e as Error).message, text: "" };
    }
    // Unbound, or `/new`, while it started.
    const still = this.o.store.person(p.user);
    if (!turn.started) {
      if (made) this.o.conversations.drop(id);
      if (turn.busy) return false;
      this.log(`a turn could not start: ${turn.reason}`);
      if (still) this.finish(m, this.text(p.user, "failed"));
      return true;
    }
    if (!still) return this.o.runs.stop(turn.runId), true;
    if (made) this.o.store.patchPerson(p.user, { conversation: id });
    this.o.store.running(m.id, turn.runId);
    this.follow(turn.runId, m);
    return true;
  }

  /** Follow a turn to its end, then send what it said. */
  private follow(run: string, m: Pick<MessageRow, "id" | "user">): void {
    const t: Turn = { run, user: m.user, message: m.id, lines: [], answers: 0, told: new Set(), codes: new Map(), ownerTold: false };
    this.turns.set(run, t);
    this.o.runs.subscribe(run, 0, { onEvent: (e) => this.heard(t, e.line), onEnd: (r) => this.ended(t, r) });
    this.asks(run);
  }

  /** A line of the turn. An answer given before a message added to it was read goes out at once: the turn's end tells only the last. */
  private heard(t: Turn, line: string): void {
    const said = answeredText(line);
    if (said === undefined) return void t.lines.push(line);
    t.lines = [];
    if (this.turns.get(t.run) === t && said.trim()) this.answer(t.user, said.trim(), `${t.message}:answer${++t.answers}`);
  }

  private ended(t: Turn, run: RunInfo): void {
    // Stopped from the chat, or the person is gone.
    if (this.turns.get(t.run) !== t) return;
    this.turns.delete(t.run);
    // Going down: the next process tells of it.
    if (run.status === "interrupted" && this.closed) return;
    const words = run.status === "done" ? finalText(t.lines).trim() || this.text(t.user, "empty") : this.text(t.user, run.status === "stopped" ? "stopped" : run.status === "interrupted" ? "cutOff" : "failed");
    this.finish({ id: t.message, user: t.user }, words);
  }

  /** The last word on a message. */
  private finish(m: Pick<MessageRow, "id" | "user">, words: string): void {
    this.answer(m.user, words, m.id, m.id);
  }

  // ------------------------------------------------------------------ what an agent asks

  /** What a turn waits on, told once each. */
  private asks(run: string): void {
    const t = this.turns.get(run);
    const p = t && this.o.store.person(t.user);
    if (!t || !p) return;
    const open = this.o.runs.openRequests(run).flatMap((line) => pendingOf(run, line) ?? []);
    if (t.question && !open.some((r) => r.id === t.question!.id)) delete t.question;
    for (const [code, id] of t.codes) if (!open.some((r) => r.id === id)) t.codes.delete(code);
    for (const r of open) {
      if (t.told.has(r.id)) continue;
      t.told.add(r.id);
      const lang = this.lang(t.user);
      const key = `${t.message}:${r.id}`;
      if (r.questions?.length === 1 && !isOwnRequest(r.id)) {
        t.question = r;
        this.tell(t.user, questionText(r), key);
      } else if (p.approve && !r.questions?.length && !isOwnRequest(r.id) && r.title.length + (r.body?.length ?? 0) + r.detail.length <= LIMITS.detail) {
        const code = newCode(APPROVAL_CODE);
        t.codes.set(code, r.id);
        this.tell(t.user, say(lang, "approve", requestText(r), code), key);
      } else if (!t.ownerTold) {
        // The owner hears of it as of every conversation that waits (docs/notify.md#conversations).
        t.ownerTold = true;
        this.tell(t.user, this.text(t.user, "owner"), key);
      }
    }
  }

  /** A yes or no by code: this once, for a request that is still open, of this person's own turn. */
  private decide(p: PersonRow, t: Turn, d: { allow: boolean; code: string }): boolean {
    const request = t.codes.get(d.code);
    if (!p.approve || !request || isOwnRequest(request) || !this.o.runs.askingOf(t.run).includes(request)) return false;
    t.codes.delete(d.code);
    return this.o.runs.respond(t.run, request, d.allow ? "allow" : "deny");
  }

  /** The next plain message answers the one question that is open. */
  private answered(t: Turn, m: MessageRow): boolean {
    const q = t.question?.questions?.[0];
    if (!t.question || !q) return false;
    const picked = /^\d{1,2}$/.test(m.text.trim()) ? q.options[Number(m.text.trim()) - 1]?.label : undefined;
    const took = this.o.runs.respond(t.run, t.question.id, "allow", { [q.id]: [picked ?? m.text.trim()] });
    delete t.question;
    if (took) this.o.store.done(m.id);
    return took;
  }

  // ------------------------------------------------------------------ what goes out

  private lang(user: string): Lang {
    return this.o.store.person(user)?.lang === "en" ? "en" : "zh";
  }

  private text(user: string, key: Said, ...words: string[]): string {
    return say(this.lang(user), key, ...words);
  }

  /** An agent's answer: kept until it is sent, also over a lost connection or a restart. */
  private answer(user: string, words: string, id: string, message?: string): void {
    if (!this.o.store.person(user)) return void (message !== undefined && this.o.store.done(message));
    this.o.store.answer({ id, user, text: this.withoutSecrets(words), at: this.now() }, message);
    void this.send(user);
  }

  private sendAll(): void {
    clearTimeout(this.again);
    this.again = undefined;
    for (const user of new Set(this.o.store.unsent().map((a) => a.user))) void this.send(user);
  }

  /** What a person has not been sent yet, in order, as far as it goes now. */
  private async send(user: string): Promise<void> {
    if (this.sending.has(user)) return;
    this.sending.add(user);
    try {
      while (!this.closed && this.messenger) {
        const a = this.o.store.unsent().find((x) => x.user === user);
        if (!a) return;
        const messenger = this.messenger;
        if (await this.sendAnswer(messenger, a)) this.againMs = this.o.againMs ?? AGAIN.first;
        // With another app's connection since, it goes on there.
        else if (messenger === this.messenger) return this.tryAgain();
      }
    } catch (e) {
      this.log(`an answer could not be worked on: ${(e as Error).message}`);
    } finally {
      this.sending.delete(user);
    }
  }

  private tryAgain(): void {
    if (this.closed || this.again) return;
    this.again = setTimeout(() => this.sendAll(), this.againMs);
    this.again.unref?.();
    this.againMs = Math.min(this.againMs * 2, AGAIN.longest);
  }

  /** False when it has to be tried again. One too old, or that could arrive a second time by now, is given up: it stays in the conversation. */
  private async sendAnswer(messenger: Messenger, a: AnswerRow): Promise<boolean> {
    const give = (why: string) => {
      this.log(`an answer was not sent: ${why}`);
      this.o.store.sent(a.id);
      return true;
    };
    if (this.now() - a.at > LIMITS.answerMs) return give("it is too old by now");
    if (a.tried !== null && this.now() - a.tried > messenger.onceMs) return give("it may have arrived before");
    let tried = a.tried;
    const parts = this.partsOf(a.user, a.text, messenger);
    // `a.parts` have arrived already.
    for (let i = a.parts; i < parts.length; i++) {
      // Unbound meanwhile: nothing more reaches them.
      if (!this.o.store.person(a.user)) return this.o.store.sent(a.id), true;
      // Written down first: a process that dies in the middle does not know whether it arrived.
      this.o.store.tried(a.id, i, tried ?? this.now());
      try {
        await messenger.send(a.user, parts[i]!, `${a.id}#${i}`);
      } catch (e) {
        if (this.closed) return false;
        if (!(e instanceof SendLater)) return give((e as Error).message);
        if (tried === null && !e.unsure) this.o.store.tried(a.id, i, null);
        this.log(`an answer is not sent yet: ${e.message}`);
        return false;
      }
      if (this.closed) return false;
      tried = null;
      this.o.store.tried(a.id, i + 1, null);
    }
    this.o.store.sent(a.id);
    return true;
  }

  private partsOf(user: string, words: string, messenger: Messenger): string[] {
    const parts = split(this.withoutSecrets(words), messenger.maxText);
    if (parts.length > LIMITS.parts) parts.splice(LIMITS.parts, Infinity, this.text(user, "more"));
    return parts;
  }

  /** A word about the chat itself, worth nothing later: not kept when it cannot be sent. */
  private tell(user: string, words: string, key: string): void {
    const messenger = this.messenger;
    if (!messenger) return;
    const parts = this.partsOf(user, words, messenger);
    void (async () => {
      for (const [i, part] of parts.entries()) {
        // Unbound meanwhile: nothing more reaches them.
        if (!this.o.store.person(user)) return;
        await messenger.send(user, part, `${key}#${i}`);
      }
    })().catch((e: Error) => {
      if (!this.closed) this.log(`a message was not sent: ${e.message}`);
    });
  }

  private withoutSecrets(s: string): string {
    return (this.o.secrets?.() ?? []).filter((v) => v.length >= 8).reduce((t, v) => t.replaceAll(v, "[hidden]"), s);
  }

  private turnsOf(user: string): Turn[] {
    return [...this.turns.values()].filter((t) => t.user === user);
  }

  private log(line: string): void {
    (this.o.log ?? ((l: string) => console.error(`[messengers] ${l}`)))(line);
  }
}

const iso = (ms: number) => new Date(ms).toISOString();

/** What a request would do, whole and with nothing hidden in it, in a block of its own. */
function requestText(r: PendingRequest): string {
  const block = (words: string): string[] => {
    const text = visible(words.trim());
    // A fence longer than any in the text, so the text cannot end it.
    const fence = "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
    return text ? [`${fence}\n${text}\n${fence}`] : [];
  };
  return [visible(r.title), ...block(r.body ?? ""), ...block(r.detail)].join("\n");
}

function questionText(r: PendingRequest): string {
  const q = r.questions![0]!;
  return [q.question, ...q.options.map((o, i) => `${i + 1}. ${o.label}${o.description ? `: ${o.description}` : ""}`)].join("\n");
}
