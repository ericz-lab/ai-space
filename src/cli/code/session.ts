import { type BackgroundJob, CHAT_EFFORTS } from "../../space/runtimes/types.ts";
import { type ChatStep, ChatSteps, ReplyActivity, type ReplyStatus, applyJobs } from "../../space/agents/steps.ts";
import { type Decoded, type Decoder, type Fields, array, bodyFields, boolean, lenient, nullable, number, object, oneOf, optional, string } from "../../space/decode.ts";
import { FileIndex } from "../../space/develop/files-search.ts";
import { titleFrom } from "../../space/develop/service.ts";
import { LEVELS, LEVEL_MODE, type Level } from "../../space/permissions/types.ts";
import { isLoopback } from "../client.ts";
import { ApiError } from "../types.ts";
import { type Context, contextAfter } from "./context.ts";
import { COMPACTED, some } from "./history.ts";
import type { CodeSession, CodeTurn, CodeView, Decision, ModelOption, Place, TurnEnd } from "./types.ts";
import { AnswerLost, type Line, developerRoute, follow, once, post, read, routeOf, said } from "./wire.ts";

/**
 * One conversation of the terminal chat: a Develop session with the Developer (docs/develop.md), on this Space or on
 * a peer. A turn belongs to the Space (docs/panel.md#background-runs): it is started by a request, and followed by its
 * run's id as any other, so what the panel or the phone starts in the same conversation is shown the same way.
 *
 * On a peer only the agent's chat routes are there, not the Develop session's own (docs/develop.md#from-another-machine):
 * the model, the permission and the effort then live here and travel with each turn.
 */

/** A run as the agent's routes and its watch tell it (`RunInfo`). */
export const runInfo = object({ id: string, sessionId: nullable(string), sid: nullable(string), message: string, runtime: string, model: nullable(string), status: string, error: nullable(string), startedAt: number });
export type Run = Decoded<typeof runInfo>;
/** `sent`: the run that has the message asked for by its request id. */
export const runList = object({ runs: some(runInfo), sent: lenient(object({ runId: string })) });
const job: Decoder<BackgroundJob> = object({ id: string, kind: oneOf(["bash", "monitor", "agent", "other"]), description: string, status: oneOf(["running", "completed", "failed", "stopped"]), startedAt: number, endedAt: nullable(number), toolUseId: optional(string), summary: optional(string) });
const runNews = object({ type: oneOf(["run"]), run: runInfo });
const jobNews = object({ type: oneOf(["jobs"]), sessionId: string, jobs: some(job) });
const fileHits = object({ files: array(object({ path: string, dir: boolean })) });

/** What the machine offers the Developer (`AgentView`), as `developerOf` in space.ts reads it. */
export type Offer = { models: ModelOption[]; defaultModel: string | null };

export type Settings = { model: string | null; permission: Level; effort: CodeView["effort"] };
/** What of a conversation is known when it is opened. */
export type Opened = {
  place: Place;
  settings: Settings;
  /** What its machine offers, null where that could not be read; and the question again. */
  offer: Offer | null;
  offers: () => Promise<Offer>;
  /** The project a first message makes the session in; null for a conversation that has one. */
  project: number | null;
  session: number | null;
  sid: string | null;
  title: string;
  turns: CodeTurn[];
  /** What it last ran on, as its machine names them. */
  ran?: { runtime: string | null; model: string | null };
  context?: Context;
  /** Its turn that goes on now. */
  run?: Run;
  /** Runs the transcript has already: they are not shown again when they are heard of. */
  read?: string[];
};

/** A turn on the screen that is not over. */
type Live = {
  id: string;
  /** Null while its message is on its way. */
  runId: string | null;
  person: string | null;
  startedAt: number;
  steps: ChatSteps;
  activity: ReplyActivity;
  status: ReplyStatus;
  /** The last event read. */
  seq: number;
  failure?: { status: string; error: string };
  /** As drawn, until something of it changes. */
  shown?: CodeTurn;
  /** It went on when the transcript was read, which may hold its beginning. */
  overlaps?: true;
  /** Resolves once it is over, or the conversation is left. */
  gone: PromiseWithResolvers<void>;
};

/** A message for the running turn, until the runtime says that the agent read it. `taken`: the Space has it. */
type Added = { text: string; taken: boolean };

const LEFT = "This conversation was left.";
const NOT_BEGUN = "No answer came while the conversation was made, so your message was not sent.";
const NOT_IDLE = "A turn is running. Compact the conversation once it has ended.";

export class Conversation implements CodeSession {
  private place: Place;
  private readonly project: number | null;
  private offer: Offer | null;
  private readonly offers: () => Promise<Offer>;
  private readonly settings: Settings;
  private session: number | null;
  private title: string;
  private ran: { runtime: string | null; model: string | null };
  /** Every id the runtime gave the conversation: each turn may go on under a new one. */
  private readonly sids = new Set<string>();
  private turns: CodeTurn[];
  private live: Live | null = null;
  private queue: string[] = [];
  private added: Added[] = [];
  private jobs: BackgroundJob[] = [];
  private context: Context;

  private readonly ctrl = new AbortController();
  private readonly line: Line;
  /** The request that makes the session, kept until it is answered: a next try asks for the same one. */
  private making: { body: string; settings: string } | null = null;
  /** Runs shown, or being shown; and those heard of while another turn is on the screen, by id, oldest first. */
  private readonly seen = new Set<string>();
  private readonly heard = new Map<string, Run>();
  /** The request id of a message whose answer never came. */
  private unanswered: string | null = null;
  private watching = false;
  private readonly openedAt = Date.now();
  /** What of the line is down now. */
  private readonly down = new Set<string>();
  /** What the person does goes in order: a message waits for the one before it to arrive. */
  private last: Promise<unknown> = Promise.resolve();
  private underWay = 0;
  private waiting: ((turn: CodeTurn | null) => void)[] = [];

  private readonly listeners = new Set<() => void>();
  private shown: CodeView | null = null;
  private tick: ReturnType<typeof setImmediate> | undefined;
  private readonly index = new FileIndex();

  constructor(line: Omit<Line, "signal">, at: Opened) {
    this.line = { ...line, signal: this.ctrl.signal };
    this.place = at.place;
    this.project = at.project;
    this.offer = at.offer;
    this.offers = at.offers;
    this.settings = { ...at.settings };
    this.session = at.session;
    this.title = at.title;
    this.turns = at.turns;
    this.context = at.context ?? {};
    this.ran = at.ran ?? { runtime: null, model: null };
    if (at.sid) this.sids.add(at.sid);
    for (const id of at.read ?? []) this.seen.add(id);
    if (at.run) this.adopt(at.run, true);
    if (at.session !== null) this.watch();
  }

  // ---------------------------------------------------------------- what the screen draws

  view(): CodeView {
    if (this.shown) return this.shown;
    const { place, session, title, settings, turns, live, queue } = this;
    const { tokens, window } = this.context;
    return (this.shown = {
      place,
      session,
      title,
      model: settings.model,
      modelLabel: this.label(),
      permission: settings.permission,
      effort: settings.effort,
      ...(tokens && window ? { context: { used: tokens, window } } : {}),
      turns: live ? [...turns, this.drawn(live)] : turns,
      unread: this.added.flatMap((a) => (a.taken ? [a.text] : [])),
      queued: [...queue],
      running: !!live,
      activity: live?.status ?? null,
      connection: this.down.size ? "retrying" : "ok",
    });
  }

  subscribe(changed: () => void): () => void {
    this.listeners.add(changed);
    return () => void this.listeners.delete(changed);
  }

  private changed(): void {
    this.shown = null;
    if (this.ctrl.signal.aborted) return;
    // Words come faster than a screen is drawn: all that arrived in one piece is told once.
    this.tick ??= setImmediate(() => {
      this.tick = undefined;
      for (const l of [...this.listeners]) l();
    });
    this.settle();
  }

  private drawn(live: Live): CodeTurn {
    return (live.shown ??= { id: live.id, person: live.person, steps: applyJobs(live.steps.snapshot(), this.jobs), end: "running", startedAt: live.startedAt });
  }

  /** Without a model of its own a conversation goes on with the one it last ran on, and a new one takes the default. */
  private label(): string {
    const named = (value: string) => this.offer?.models.find((m) => m.value === value)?.model ?? value.slice(value.indexOf("/") + 1);
    return this.settings.model ? named(this.settings.model) : (this.ran.model ?? (this.offer?.defaultModel ? named(this.offer.defaultModel) : "default"));
  }

  private troubled(what: string, on: boolean): void {
    if (this.down.has(what) === on) return;
    if (on) this.down.add(what);
    else this.down.delete(what);
    this.changed();
  }

  // ---------------------------------------------------------------- what the person does

  private inOrder<T>(work: () => Promise<T>): Promise<T> {
    this.underWay++;
    const done = this.last.then(async () => {
      if (this.ctrl.signal.aborted) throw new Error(LEFT);
      try {
        return await work();
      } catch (e) {
        throw this.ctrl.signal.aborted ? new Error(LEFT) : said(e);
      }
    });
    this.last = done.then(
      () => this.stepped(),
      () => this.stepped(),
    );
    return done;
  }
  private stepped(): void {
    this.underWay--;
    this.settle();
  }

  send(message: string): Promise<void> {
    return this.inOrder(async () => {
      if (!this.live && (await this.begin(message))) return;
      // Nothing overtakes what waits already.
      if (!this.queue.length && (await this.steer(message))) return;
      this.queue.push(message);
      this.changed();
      if (!this.live) this.next();
    });
  }

  compact(keep = ""): Promise<void> {
    return this.inOrder(async () => {
      if (this.session === null) throw new Error("Nothing was said yet, so there is nothing to compact.");
      // The words stay in the message: a peer too old to know the field hands them to its runtime.
      if (this.live || !(await this.begin(`/compact ${keep}`.trim(), "compact"))) throw new Error(NOT_IDLE);
    });
  }

  stop(): Promise<string[]> {
    return this.inOrder(async () => {
      const { live, queue: waiting } = this;
      this.queue = [];
      this.changed();
      try {
        // Asked again it stops nothing more: the run is named, and is over by then.
        if (live?.runId) await this.ask(`/runs/${live.runId}/stop`, "{}", "No answer came, so the turn may still be running.");
      } catch (e) {
        this.queue = [...waiting, ...this.queue];
        this.changed();
        if (!this.live) this.next();
        throw e;
      }
      // Until its last words are here nobody knows what the agent still read; after them it reads nothing more, as a
      // runtime that holds a message ends with its turn (claude-live.ts `stop`). So nothing handed back is said twice.
      if (this.added.length) await live?.gone.promise;
      const unread = this.added.map((a) => a.text);
      this.added = [];
      this.changed();
      return [...unread, ...waiting];
    });
  }

  async answer(stepId: string, { decision, scope, answers }: Decision): Promise<void> {
    const run = this.live?.runId;
    if (!run || !stepId.startsWith("approval:")) return;
    const body = JSON.stringify({ decision, ...(scope ? { scope } : {}), ...(answers ? { answers } : {}) });
    try {
      // The Space takes the same answer twice (`RunRegistry.respond`).
      await this.ask(`/runs/${run}/approvals/${encodeURIComponent(stepId.slice("approval:".length))}`, body, "No answer came, so it may not know your decision yet.");
    } catch (e) {
      if (this.ctrl.signal.aborted) throw new Error(LEFT);
      // Answered in the panel or on the phone, or the turn is over: the stream tells which.
      if (!(e instanceof ApiError && e.status === 409)) throw said(e);
    }
  }

  /** Post to the agent; the answer's headers where the Space did what was asked, else it rejects with the refusal. */
  private async ask(path: string, body: string, words?: string): Promise<Headers> {
    try {
      const res = await post(this.line, developerRoute(this.place.machine, path), body, { ...(words ? { words } : {}), down: () => this.troubled("post", true) });
      // An id that a run has was taken, also where the answer is a refusal of the repeat.
      if (!res.ok && !(res.status === 409 && res.headers.get("x-run-id"))) throw await this.line.client.refusal(res);
      // What it says beyond that is let go: a turn's own stream too, whose run is followed by its id.
      void res.body?.cancel().catch(() => {});
      return res.headers;
    } finally {
      this.troubled("post", false);
    }
  }

  /** Add a message to the running turn; false when it cannot take one now. It is `unread` until the runtime tells that the agent read it. */
  private async steer(text: string): Promise<boolean> {
    if (!this.live?.runId) return false;
    // Before it is sent: the agent may have read it before the answer is here.
    const mine: Added = { text, taken: false };
    this.added.push(mine);
    try {
      await this.ask(`/runs/${this.live.runId}/steer`, once({ message: text }));
      mine.taken = true;
      this.changed();
      return true;
    } catch (e) {
      // Read, so it arrived, whatever became of the answer.
      if (!this.added.includes(mine)) return true;
      this.added = this.added.filter((a) => a !== mine);
      if (e instanceof ApiError && (e.status === 409 || e.status === 404)) return false;
      throw e;
    }
  }

  /** The agent read this: one message, or several that the runtime gave it as one, each on lines of its own. */
  private wasRead(text: string): void {
    const plain = (t: string) => t.replace(/\r\n?/g, "\n").trim();
    const all = plain(text);
    const exact = this.added.find((a) => plain(a.text) === all);
    if (exact) {
      this.added = this.added.filter((a) => a !== exact);
      return;
    }
    let rest = `\n${all}\n`;
    const read = new Set<Added>();
    // The longest first, so that a short one is not found within another.
    for (const a of this.added.toSorted((x, y) => y.text.length - x.text.length)) {
      const at = rest.indexOf(`\n${plain(a.text)}\n`);
      if (at < 0) continue;
      read.add(a);
      rest = `${rest.slice(0, at)}\n\n${rest.slice(at + plain(a.text).length + 2)}`;
    }
    this.added = this.added.filter((a) => !read.has(a));
  }

  /**
   * Begin a turn, on the screen from now on. False when the conversation has one that was not known here (from the
   * panel, or the agent's own): that one is shown then, and the message is still to be sent.
   */
  private async begin(message: string, command?: "compact"): Promise<boolean> {
    const live = (this.live = this.turn(message, Date.now(), null));
    this.changed();
    const id = crypto.randomUUID();
    try {
      const develop = await this.made();
      const { model, permission, effort } = this.settings;
      // "Ask first" is said too: a turn without a mode is left to what the machine takes for one.
      const headers = await this.ask("/chat", once({ message, develop, interactive: true, permissionMode: LEVEL_MODE[permission] ?? "default", ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(command ? { command } : {}) }, id));
      const run = headers.get("x-run-id");
      if (!run) throw new Error("The Space started no turn.");
      live.runId = run;
      this.seen.add(run);
      // As the Space names it, by the first message it took.
      this.title ||= titleFrom(message);
      this.follow(live);
      return true;
    } catch (e) {
      this.live = null;
      const refused = e instanceof ApiError && e.status === 409;
      if (refused) await this.look();
      if (!this.live) this.next();
      if (refused && this.live) return false;
      if (e instanceof AnswerLost && !e.unsure) {
        // It is shown as soon as the Space can say that it has it.
        this.unanswered = id;
        void this.look(Math.ceil((Date.now() - live.startedAt) / 1000) + 1);
      }
      this.changed();
      throw e;
    }
  }

  /** The Develop session's number; the first message makes it. */
  private async made(): Promise<number> {
    if (this.session !== null) return this.session;
    const { machine } = this.place;
    const now = JSON.stringify(this.settings);
    this.making ??= { body: once({ project: this.project, mode: "checkout", ...this.settings }), settings: now };
    let res: Response;
    try {
      res = await post(this.line, routeOf(machine, "/develop/sessions"), this.making.body, { down: () => this.troubled("post", true) });
    } catch (e) {
      if (!(e instanceof AnswerLost)) throw e;
      if (e.unsure) this.making = null;
      throw new Error(NOT_BEGUN);
    } finally {
      this.troubled("post", false);
    }
    const { settings } = this.making;
    if (!res.ok) {
      this.making = null;
      throw await this.line.client.refusal(res);
    }
    this.session = object({ session: object({ id: number }) })(await bodyFields(res), "POST /api/develop/sessions").session.id;
    this.watch();
    // Changed since it was asked for.
    if (settings !== JSON.stringify(this.settings)) await this.keep(this.settings);
    return this.session;
  }

  // ---------------------------------------------------------------- settings and lists

  async set(change: Partial<Settings>): Promise<void> {
    const given: Partial<Settings> = Object.fromEntries(Object.entries(change).filter(([, v]) => v !== undefined));
    // At once: a turn sent before the Space answers runs with it.
    Object.assign(this.settings, given);
    this.changed();
    if (this.session !== null) await this.keep(given);
  }
  /** Kept with the session, so the panel goes on with it; a peer does not serve that. */
  private async keep(settings: Partial<Settings>): Promise<void> {
    if (this.place.machine || !Object.keys(settings).length) return;
    try {
      await this.line.client.patch(routeOf(null, `/develop/sessions/${this.session}`), settings, { signal: this.ctrl.signal });
    } catch (e) {
      throw said(e);
    }
  }

  /** A conversation stays on the runtime it began with, so only that one's models are offered then. */
  async models(): Promise<ModelOption[]> {
    const { runtime } = this.ran;
    this.offer = await this.offers();
    this.changed();
    return this.offer.models.filter((m) => !runtime || m.runtime === runtime);
  }

  /** A directory ends in `/`. */
  async files(query: string): Promise<string[]> {
    const { machine, path } = this.place;
    if (machine) return [];
    // Before the first message there is no session to ask; the directory is this machine's when the Space is.
    const found =
      this.session !== null
        ? await read(this.line, routeOf(null, `/develop/sessions/${this.session}/files?q=${encodeURIComponent(query)}`), fileHits)
        : isLoopback(this.line.client.url)
          ? await this.index.search(path, [path], query)
          : { files: [] };
    return found.files.map((f) => (f.dir ? `${f.path}/` : f.path));
  }

  // ---------------------------------------------------------------- the turns

  private turn(person: string | null, startedAt: number, runId: string | null): Live {
    return { id: `turn:${crypto.randomUUID()}`, runId, person, startedAt, steps: new ChatSteps(), activity: new ReplyActivity(), status: { key: "chat.thinking" }, seq: 0, gone: Promise.withResolvers() };
  }

  /** Show a run that was not started here, from its beginning, also when it is over by now. */
  private adopt(run: Run, overlaps = false): void {
    this.seen.add(run.id);
    this.learn(run);
    this.live = this.turn(run.message || null, run.startedAt, run.id);
    if (overlaps) this.live.overlaps = true;
    this.changed();
    this.follow(this.live);
  }

  private follow(live: Live): void {
    const at = developerRoute(this.place.machine, `/runs/${live.runId}/events`);
    follow(this.line, () => `${at}?after=${live.seq}`, {
      event: (ev, seq) => this.happened(live, ev, seq),
      up: () => this.troubled("run", false),
      down: () => this.troubled("run", true),
    }).then(
      () => {
        const { failure } = live;
        // Stopped by the person here or elsewhere; a restart or the time limit ended it against their will.
        this.over(live, !failure ? "done" : failure.status === "stopped" ? "stopped" : "failed", failure?.status === "stopped" ? undefined : failure?.error);
      },
      (e) => this.ctrl.signal.aborted || this.over(live, "lost", said(e).message),
    );
  }

  /** One event of the running turn; true for the last. */
  private happened(live: Live, ev: Fields, seq: number | null): boolean {
    if (seq !== null) {
      if (seq <= live.seq) return false;
      live.seq = seq;
    }
    if (ev.type === "done" && seq === null) return true;
    if (ev.type === "error" && typeof ev.status === "string") live.failure = { status: ev.status, error: typeof ev.error === "string" ? ev.error : ev.status };
    // Where the runtime names its session (`sidIn` in src/web/shell/talk-state.ts).
    if (((ev.type === "system" && ev.subtype === "init") || ev.type === "result") && typeof ev.session_id === "string" && ev.session_id) this.sids.add(ev.session_id);
    // Where it works, for a peer's conversation gone on with: nothing else there tells its directory.
    if (!this.place.path && ev.type === "system" && ev.subtype === "init" && typeof ev.cwd === "string") this.place = { ...this.place, path: ev.cwd, project: ev.cwd.split(/[\\/]/).at(-1) ?? "" };
    if (ev.type === "steer" && typeof ev.text === "string") this.wasRead(ev.text);
    this.context = contextAfter(this.context, ev);
    try {
      // The steps read each field of an event by what it is, as they do in the panel.
      const known = (ev.type === "system" && ev.subtype === "compact_boundary" ? { type: "notice", text: COMPACTED } : ev) as Parameters<ChatSteps["apply"]>[0];
      live.steps.apply(known);
      const status = live.activity.next(known, live.steps.steps);
      if (status !== undefined) live.status = status;
    } catch {
      // An event of a shape this version does not know is not shown.
    }
    if (live.overlaps) this.unlap(live);
    live.shown = undefined;
    this.changed();
    return false;
  }

  /** A turn the agent began by itself has no message to cut the transcript at, but the report it answers: what the transcript has from there on is this turn. */
  private unlap(live: Live): void {
    const report = live.steps.steps.find((s) => s.kind === "notice");
    if (live.person !== null || !report) return;
    live.overlaps = undefined;
    const last = this.turns.at(-1);
    const at = last?.steps.findLastIndex((s) => s.kind === "notice" && s.text === report.text) ?? -1;
    if (last && at >= 0) this.turns = [...this.turns.slice(0, -1), { ...last, steps: last.steps.slice(0, at) }];
  }

  private over(live: Live, end: Exclude<TurnEnd, "running">, error?: string): void {
    if (this.live !== live) return;
    live.steps.finish();
    live.shown = undefined;
    this.live = null;
    this.down.delete("run");
    this.turns = [...this.turns, { ...this.drawn(live), end, ...(error ? { error } : {}), endedAt: Date.now() }];
    live.gone.resolve();
    this.next();
    this.changed();
  }

  /** Nothing is on the screen's end any more: the next turn that began elsewhere, else what waits here. */
  private next(): void {
    if (this.live || this.ctrl.signal.aborted) return;
    for (const run of this.heard.values()) {
      this.heard.delete(run.id);
      if (!this.mine(run) || this.seen.has(run.id)) continue;
      return this.adopt(run);
    }
    if (this.queue.length) this.inOrder(() => this.drain()).catch(() => {});
  }

  /** What waited goes as one message, as from the panel. One the Space refuses stays on the screen, with why. */
  private async drain(): Promise<void> {
    if (this.live || !this.queue.length) return;
    const waiting = this.queue;
    this.queue = [];
    const message = waiting.join("\n\n");
    try {
      if (!(await this.begin(message))) this.queue = [...waiting, ...this.queue];
    } catch (e) {
      this.turns = [...this.turns, { ...this.drawn(this.turn(message, Date.now(), null)), end: e instanceof AnswerLost ? "lost" : "failed", error: said(e).message, endedAt: Date.now() }];
    }
    this.changed();
  }

  // ---------------------------------------------------------------- what happens elsewhere

  private mine(run: Run): boolean {
    return (!!run.sid && this.sids.has(run.sid)) || (!!run.sessionId && this.sids.has(run.sessionId));
  }
  private learn(run: Run): void {
    if (run.sid) this.sids.add(run.sid);
    this.ran = { runtime: run.runtime, model: run.model };
  }

  /** The agent's runs as they start and end: those of this conversation are shown, whoever began them. */
  private watch(): void {
    if (this.watching) return;
    this.watching = true;
    follow(this.line, () => developerRoute(this.place.machine, "/watch"), {
      event: (ev) => {
        const run = lenient(runNews)(ev, "news")?.run;
        if (run) this.told(run);
        const jobs = lenient(jobNews)(ev, "news");
        if (jobs && this.sids.has(jobs.sessionId)) this.worked(jobs.jobs);
        return false;
      },
      up: (gapMs) => {
        this.troubled("watch", false);
        // It tells the runs going now, but not one that came and went while nobody listened.
        void this.look(Math.ceil((gapMs ?? Date.now() - this.openedAt) / 1000) + 1);
      },
      down: () => this.troubled("watch", true),
    }).catch(() => this.troubled("watch", false)); // refused, or left
  }

  private told(run: Run): void {
    if (this.seen.has(run.id)) {
      if (run.id !== this.live?.runId && !this.mine(run)) return;
      this.learn(run);
      return this.changed();
    }
    // One at a time: the next one's news may come before the last words of the one that is shown, and the
    // conversation's first turn has no name to know the others by until its runtime gives it one.
    if (this.live) {
      if (!this.sids.size || this.mine(run)) this.heard.set(run.id, run);
    } else if (this.mine(run)) this.adopt(run);
  }

  /** The conversation's turns that go now, or ended in the last `recentS` seconds. */
  private async look(recentS = 0): Promise<void> {
    const sent = this.unanswered ? `&sent=${this.unanswered}` : "";
    const found = await read(this.line, developerRoute(this.place.machine, `/runs?recent=${recentS}${sent}`), runList).catch(() => null);
    if (!found || this.ctrl.signal.aborted) return;
    for (const run of found.runs.reverse()) {
      if (run.id === found.sent?.runId) {
        // The first message's run names the conversation, once its runtime does.
        this.unanswered = null;
        if (this.live || this.seen.has(run.id)) this.heard.set(run.id, run);
        else this.adopt(run);
      } else this.told(run);
    }
  }

  private worked(jobs: BackgroundJob[]): void {
    this.jobs = jobs;
    const after = (t: CodeTurn): CodeTurn => {
      const steps: ChatStep[] = applyJobs(t.steps, jobs);
      return steps === t.steps ? t : { ...t, steps };
    };
    this.turns = this.turns.map(after);
    if (this.live) this.live.shown = undefined;
    this.changed();
  }

  // ---------------------------------------------------------------- its end

  settled(): Promise<CodeTurn | null> {
    return new Promise((resolve) => {
      this.waiting.push(resolve);
      this.settle();
    });
  }
  private settle(): void {
    if (!this.ctrl.signal.aborted && (this.live || this.queue.length || this.underWay)) return;
    for (const resolve of this.waiting.splice(0)) resolve(this.turns.at(-1) ?? null);
  }

  close(): void {
    this.ctrl.abort(new Error(LEFT));
    this.live?.gone.resolve();
    clearImmediate(this.tick);
    this.listeners.clear();
    this.settle();
  }
}

/** A Develop session as `GET /api/develop/sessions/:id` answers it, as far as it is needed here. */
export const sessionRow = object({
  id: number,
  projectName: string,
  cwd: string,
  sid: nullable(string),
  forkOf: optional(nullable(string)),
  title: string,
  runtime: nullable(string),
  model: nullable(string),
  permission: oneOf(LEVELS),
  effort: lenient(oneOf(CHAT_EFFORTS)),
  runId: nullable(string),
  usage: optional(nullable(object({ contextTokens: nullable(number), contextWindow: nullable(number) }))),
});
