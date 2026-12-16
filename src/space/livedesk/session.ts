import { boolean, decode, object, oneOf, optional, refine, string, tagged, text } from "../decode.ts";
import { livedeskPrompt } from "./prompt.ts";
import { ActionQueue, type CancelReason, type Job, type Outcome } from "./queue.ts";
import type { ActionEvent, ClientMessage, DeskHost, DeskInput, RealtimeAdapter, RealtimeEvent, RealtimeSession, Scheduling, ServerMessage, SessionState, Tool, ToolCall, ToolContext } from "./types.ts";

/**
 * One Live Desk session (docs/livedesk.md#shape): one client socket, one RealtimeSession, one DeskHost.
 *
 * The rule that matters most (docs/livedesk.md, condition 3): the handler of model events never awaits a
 * tool. A `toolCall` only enqueues into the action queue (queue.ts); results go back to the model as each
 * tool ends, with the tool's scheduling, and the conversation (audio, captions, interruptions) goes on
 * meanwhile. The result of a tool that asked for a screenshot is held until the batch's screenshot went
 * up, so the model sees the screen before the result that makes it go on (docs/livedesk.md#tools).
 */

/** The host as host.ts opens it: a DeskHost that also says when it went away (a locked screen, the helper exited). */
export interface LiveHost extends DeskHost {
  onClosed(cb: (reason?: string) => void): void;
  /** The captured display's id as the helper says it, for the client's overlay (`ready.display`). */
  readonly display?: number;
}

/** Timers and time, injected so tests run without waiting. */
export type Clock = { now(): number; setTimeout(fn: () => void, ms: number): unknown; clearTimeout(t: unknown): void };

export const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
};

/** The client's socket as the session sees it: sending to a closed socket is the caller's no-op. */
export type ClientSocket = { send(m: string | Uint8Array): void; close(code: number, reason: string): void };

/** What the ledger keeps of a session (docs/livedesk.md, api.ts writes it through the model ledger). */
export type SessionRow = {
  model: string;
  startedAt: number;
  durationMs: number;
  /** false when the model or the host failed it; a stop, an idle or max end, a locked screen are ok. */
  ok: boolean;
  /** How it ended, in a few words ("stop", "idle", "max", "client left", "screen locked", the model's error). */
  reason: string;
  /** Set when the model failed it (its error, or a socket that would not open): the gateway rests the provider. */
  modelError?: string;
  /** Seconds of microphone audio sent up (the adapter reports none). */
  audioSeconds: number;
  /** Characters the person typed (`text` messages). */
  typedChars: number;
  /** Summed from the adapter's `usage` events; absent when it reported none. */
  usage?: { inputTokens: number; outputTokens: number };
};

export type SessionOptions = {
  id: string;
  socket: ClientSocket;
  model: string;
  adapter: RealtimeAdapter;
  openHost: () => Promise<LiveHost>;
  tools: Tool[];
  config: { idleMs: number; maxMs: number; viewOnly: boolean };
  clock?: Clock;
  record?: (row: SessionRow) => void;
  log?: (line: string) => void;
  /** Told once, after the session closed both sides. */
  onEnd?: (row: SessionRow) => void;
};

/** A confirm question nobody answered is a no (types.ts `ToolContext.confirm`). */
export const CONFIRM_TIMEOUT_MS = 30_000;
/** Actions held by the person's own input go on after this long without more of it (docs/livedesk.md#interrupts-and-safety). */
export const RESUME_AFTER_MS = 3_000;
/** The first message must come within this. */
export const START_DEADLINE_MS = 10_000;
/**
 * The rate the client's speaker is told in `ready`. The contract's `ready` event of the model carries no
 * rate (each `audio` event does); Gemini Live speaks 24 kHz, and an adapter speaking another rate says so per chunk.
 */
export const MODEL_AUDIO_RATE = 24_000;

const START = object({ type: oneOf(["start"]), language: optional(refine(string, (v) => /^[A-Za-z-]{0,16}$/.test(v), "must be a language code")) });
const CLIENT = tagged("type", {
  start: START,
  text: object({ type: oneOf(["text"]), text: (raw, path) => text(raw, path, 4000) }),
  interrupt: object({ type: oneOf(["interrupt"]) }),
  confirm: object({ type: oneOf(["confirm"]), id: (raw, path) => text(raw, path, 40), allow: boolean }),
  pause: object({ type: oneOf(["pause"]), paused: boolean }),
  stop: object({ type: oneOf(["stop"]) }),
});

/** Close codes the session itself sends with an `error` event (as speech/live.ts numbers its own). */
export const CLOSE_CODES: Record<string, number> = { invalid_request: 4400, local_only: 4403, no_model: 4404, no_host: 4404, busy: 4409, unavailable: 4503 };

type ConfirmReason = Extract<ServerMessage, { type: "confirm.done" }>["reason"];
type Pending = { finish: (allow: boolean, reason: ConfirmReason) => void };
/** A tool's answer held until its batch's screenshot went up (`wantScreenshot`). */
type HeldResult = { ref: Pick<ToolCall, "id" | "name">; result: unknown; scheduling: Scheduling; gen: number };
/**
 * A sharp screenshot on its way to the model, with the results it carries: being taken (no `jpeg` yet),
 * waiting for the model to be quiet, or `failed` (the results then go with a note).
 */
type Shot = { line: string; gen: number; results: HeldResult[]; jpeg?: Uint8Array; failed?: string };
/** What the overlay last showed of a running call, to close its card when the tool did not. */
type Shown = { id: string; label: string; kind: ActionEvent["kind"]; phase: ActionEvent["phase"]; at?: ActionEvent["at"]; box?: ActionEvent["box"] };

/**
 * A confirm answered aloud (docs/livedesk.md#interrupts-and-safety): the person's whole final line, after
 * trimming punctuation and case, is one of these. Anything else ("yes, but first…", "what?") leaves the
 * question open for the card's keys, a clearer answer, or the 30 s timeout. Small on purpose: a wrong yes
 * is worse than a question left open.
 */
const SPOKEN_YES = new Set(["yes", "yeah", "yep", "yup", "sure", "ok", "okay", "go ahead", "do it", "yes please", "yes do it", "confirm", "confirmed", "correct", "是", "是的", "好", "好的", "可以", "行", "对", "确认", "没问题"]);
const SPOKEN_NO = new Set(["no", "nope", "nah", "no thanks", "don't", "do not", "dont", "cancel", "stop", "wait", "不", "不要", "不用", "不行", "不可以", "别", "取消", "停", "算了"]);

/** true, false, or null when the line is not an unambiguous yes or no. */
export function spokenAnswer(line: string): boolean | null {
  const t = line
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  // Apostrophes are punctuation: "don't" arrives as "don t".
  const w = t.replace(/\bdon t\b/g, "don't");
  if (SPOKEN_YES.has(w)) return true;
  if (SPOKEN_NO.has(w)) return false;
  return null;
}
/** Microphone PCM: 16 kHz, 16-bit, mono. */
const MIC_BYTES_PER_SECOND = 16_000 * 2;
/**
 * `sendImage` is a client turn, which cuts the model's generation (Google's Live API): an image waits until
 * it has been this long without speech, or its turn completed.
 */
export const QUIET_MS = 300;
/**
 * The runaway guard: screen actions answer `when_idle`, so each one makes the model go on, and a model
 * stuck in a loop would act on the screen without end. After this many serial tool calls with no word
 * from the person (speech, a typed line, a confirm answer), the next call is not run: its answer tells the
 * model to stop and ask the person how to go on. A real task of many steps then costs the person one word.
 */
export const MAX_UNATTENDED_CALLS = 25;

export class LiveSession {
  private readonly clock: Clock;
  private readonly log: (line: string) => void;
  private readonly tools = new Map<string, Tool>();
  private readonly queue: ActionQueue;
  private readonly gate = new InputGate();
  private host: LiveHost | undefined;
  private rt: RealtimeSession | undefined;
  /** Bumped on each model (re)connection: events and results of an older one are dropped. */
  private gen = 0;
  private readonly callGen = new Map<string, number>();
  private readonly shown = new Map<string, Shown>();
  private readonly wantShot = new Set<string>();
  /** Labels of the batch's finished tools that asked for a screenshot. */
  private shotLabels: string[] = [];
  /** Their answers, in call order, held for the batch's screenshot. */
  private heldResults: HeldResult[] = [];
  /** Serial calls since the person last spoke, typed or answered a confirm (`MAX_UNATTENDED_CALLS`). */
  private unattended = 0;
  private readonly confirms = new Map<string, Pending>();
  private confirmSeq = 0;

  private started = false;
  private ready = false;
  private ended = false;
  private modelTried = false;
  private reconnected = false;
  private answered = false;
  private speaking = false;
  private thinking = false;
  private autoPaused = false;
  private manualPaused = false;
  private state: SessionState | undefined;

  private startedAt = 0;
  private lastActivity = 0;
  private usage: { inputTokens: number; outputTokens: number } | undefined;
  private micBytes = 0;
  private typedChars = 0;
  private modelError: string | undefined;
  /** Screenshots not sent yet, in the order they were asked for; each goes out in turn. */
  private shots: Shot[] = [];
  private quietTimer: unknown;
  private actionSeq = 0;
  private language = "";

  private startTimer: unknown;
  private idleTimer: unknown;
  private maxTimer: unknown;
  private resumeTimer: unknown;

  constructor(private readonly opts: SessionOptions) {
    this.clock = opts.clock ?? realClock;
    this.log = opts.log ?? (() => {});
    for (const t of opts.tools) this.tools.set(t.decl.name, t);
    this.queue = new ActionQueue({
      run: (job, signal) => job.tool.run(job.call.args, this.context(job, signal)),
      done: (job, outcome) => this.toolDone(job, outcome),
      serialIdle: () => this.batchEnded(),
      changed: () => this.updateState(),
    });
    this.startTimer = this.clock.setTimeout(() => {
      if (!this.started) this.refuse("invalid_request", `send start within ${START_DEADLINE_MS / 1000} s`);
    }, START_DEADLINE_MS);
  }

  get isEnded(): boolean {
    return this.ended;
  }

  // ───────────── the client ─────────────

  handleText(raw: string): void {
    if (this.ended) return;
    let msg: ClientMessage;
    try {
      msg = decode(raw, CLIENT, "the client");
    } catch (e) {
      // Before start, a wrong first message ends it; later, one bad message is only reported.
      if (!this.started) return this.refuse("invalid_request", (e as Error).message);
      return this.send({ type: "error", code: "invalid_request", message: (e as Error).message });
    }
    if (!this.started) {
      if (msg.type !== "start") return this.refuse("invalid_request", "the first message must be start");
      this.started = true;
      this.clock.clearTimeout(this.startTimer);
      this.language = msg.language ?? "";
      void this.begin();
      return;
    }
    switch (msg.type) {
      case "start":
        return this.send({ type: "error", code: "invalid_request", message: "the session has started" });
      case "text":
        if (!this.rt) return;
        this.rt.sendText(msg.text);
        this.typedChars += msg.text.length;
        this.unattended = 0;
        this.thinking = true;
        this.touch();
        return this.updateState();
      case "interrupt":
        return this.interrupt("The person stopped you: what you were saying and doing was cut off. Wait for what they say next.");
      case "confirm": {
        this.touch();
        this.unattended = 0;
        this.confirms.get(msg.id)?.finish(msg.allow, "answer");
        return;
      }
      case "pause":
        if (msg.paused) return this.hold("manual");
        if (this.autoPaused || this.manualPaused) this.resumeActions("The person resumed your actions after pausing them. A new screenshot follows.");
        return;
      case "stop":
        return this.end("stop", true);
    }
  }

  /** Microphone PCM: straight to the model; dropped before it is ready or while it reconnects. */
  handleBinary(pcm: Uint8Array): void {
    if (this.ended || !this.ready || !this.rt) return;
    this.micBytes += pcm.byteLength;
    this.rt.sendAudio(pcm);
  }

  clientClosed(): void {
    this.end("client left", true);
  }

  // ───────────── opening ─────────────

  private async begin(): Promise<void> {
    this.startedAt = this.clock.now();
    this.touch();
    this.updateState();
    this.maxTimer = this.clock.setTimeout(() => this.end("max", true), this.opts.config.maxMs);
    try {
      const host = await this.opts.openHost();
      if (this.ended) return host.close();
      this.host = host;
    } catch (e) {
      return this.refuse("no_host", `the desktop helper could not start: ${(e as Error).message}`);
    }
    const host = this.host;
    host.onClosed((reason) => this.end(reason ? `screen closed: ${reason}` : "screen closed", true));
    host.onFrame((jpeg) => {
      if (this.ready) this.rt?.sendFrame(jpeg);
    });
    host.onUserInput(() => this.personUsedInput());
    if (!(await this.openModel())) return;
    this.send({
      type: "ready",
      id: this.opts.id,
      model: this.opts.model,
      input: host.input && !this.opts.config.viewOnly,
      ax: host.ax,
      screen: { width: host.width, height: host.height },
      ...(host.display !== undefined ? { display: host.display } : {}),
      audio: { sampleRate: MODEL_AUDIO_RATE },
    });
    this.armIdle();
    this.updateState();
  }

  /** Opens (or reopens) the model; false when it could not, and the session has ended. */
  private async openModel(): Promise<boolean> {
    const gen = ++this.gen;
    this.modelTried = true;
    this.ready = false;
    this.updateState();
    try {
      const rt = await this.opts.adapter.open({
        model: this.opts.model,
        system: livedeskPrompt({ viewOnly: this.opts.config.viewOnly, language: this.language, tools: [...this.tools.keys()] }),
        tools: this.opts.tools.map((t) => t.decl),
        ...(this.language ? { language: this.language } : {}),
        onEvent: (e) => this.modelEvent(gen, e),
      });
      if (this.ended || gen !== this.gen) {
        rt.close(this.ended ? "ended" : "superseded");
        return false;
      }
      this.rt = rt;
      this.ready = true;
      return true;
    } catch (e) {
      if (gen === this.gen) this.modelFailed(`the realtime model could not be reached: ${(e as Error).message}`);
      return false;
    }
  }

  // ───────────── the model ─────────────

  /** Never awaits: everything slow happens in the queue or on a detached promise. */
  private modelEvent(gen: number, e: RealtimeEvent): void {
    if (this.ended || gen !== this.gen) return;
    switch (e.type) {
      case "ready":
        return this.log(`model ready: ${e.model}`);
      case "audio":
        this.opts.socket.send(e.pcm);
        this.speaking = true;
        this.clock.clearTimeout(this.quietTimer);
        this.quietTimer = this.clock.setTimeout(() => this.quiet(), QUIET_MS);
        this.thinking = false;
        this.touch();
        return this.updateState();
      case "transcript":
        // The whole line so far, as the adapter gives it (types.ts): the client replaces its line.
        this.send({ type: "caption", role: e.role, text: e.text, final: e.final });
        if (e.role === "user") {
          this.thinking = true;
          this.unattended = 0;
        }
        if (e.role === "user" && e.final) this.heardAnswer(e.text);
        this.touch();
        return this.updateState();
      case "toolCall":
        this.touch();
        for (const call of e.calls) {
          const tool = this.tools.get(call.name);
          if (!tool) {
            this.rt?.sendToolResult(call, { error: `there is no tool named ${call.name}` }, "when_idle");
            continue;
          }
          if (tool.lane === "serial" && ++this.unattended > MAX_UNATTENDED_CALLS) {
            this.log(`${call.name} not run: ${MAX_UNATTENDED_CALLS} actions in a row without the person`);
            this.rt?.sendToolResult(
              call,
              { error: `Not run: you have made ${MAX_UNATTENDED_CALLS} actions in a row without hearing from the person. Stop here, say in a sentence what you have done and where you are, and ask the person how to go on.` },
              "when_idle",
            );
            continue;
          }
          this.callGen.set(call.id, gen);
          this.queue.enqueue({ call, tool });
        }
        return this.updateState();
      case "toolCancel":
        this.withdrawHeld(e.ids);
        return this.queue.cancel(e.ids);
      case "interrupted":
        this.send({ type: "flush" });
        this.speaking = false;
        // A question is open: the person speaking over the model is most likely answering it, and nothing
        // acts while it waits (the confirm holds the serial lane), so the question stays for their words.
        if (!this.confirms.size) this.clearActions();
        return this.updateState();
      case "turnComplete":
        this.speaking = false;
        this.thinking = false;
        this.flushShots();
        return this.updateState();
      case "usage": {
        // Per turn, as the Gemini adapter reports them: summed.
        const u = (this.usage ??= { inputTokens: 0, outputTokens: 0 });
        u.inputTokens += e.inputTokens ?? 0;
        u.outputTokens += e.outputTokens ?? 0;
        return;
      }
      case "error":
        // One more try for a link failure before anything was done on the screen: nothing is lost but the words in flight.
        if (e.retryable && !this.answered && !this.reconnected) return this.reconnect(e.message);
        return this.modelFailed(e.message);
      case "closed":
        return this.modelFailed(`the model closed the session: ${e.reason}`);
    }
  }

  private reconnect(why: string): void {
    this.reconnected = true;
    this.log(`model error, reconnecting once: ${why}`);
    const old = this.rt;
    this.rt = undefined;
    // Before the old socket is closed: its own `closed` event must find itself outdated.
    this.gen++;
    this.speaking = false;
    this.thinking = false;
    this.send({ type: "flush" });
    // Call ids belong to the old connection: what runs is stopped, and its answers are dropped.
    this.clearActions("stopped");
    try {
      old?.close("reconnect");
    } catch {
      /* already gone */
    }
    void this.openModel().then((ok) => {
      if (ok) this.updateState();
    });
  }

  // ───────────── tools ─────────────

  private context(job: Job, signal: AbortSignal): ToolContext {
    const host = this.host;
    if (!host) throw new Error("no desktop host");
    const id = job.call.id;
    return {
      host: this.gate.wrap(host, signal),
      signal,
      show: (a) => {
        if (this.ended || signal.aborted) return;
        // Each start is a card of its own; its end reuses the start's id (docs/livedesk.md#tools).
        const prev = this.shown.get(id);
        const actionId = a.phase === "start" || !prev ? `${id}.${++this.actionSeq}` : prev.id;
        this.shown.set(id, { id: actionId, label: a.label, kind: a.kind, phase: a.phase, ...(a.at ? { at: a.at } : {}), ...(a.box ? { box: a.box } : {}) });
        this.send({ type: "action", id: actionId, ...a });
      },
      note: (n) => {
        if (!this.ended) this.send({ type: "note", ...n });
      },
      clearNotes: () => {
        if (!this.ended) this.send({ type: "notes.clear" });
      },
      confirm: (question) => this.confirm(question, signal),
      wantScreenshot: () => {
        this.wantShot.add(id);
      },
      log: (line) => this.log(`${job.call.name}: ${line}`),
    };
  }

  private toolDone(job: Job, outcome: Outcome): void {
    const { call, tool } = job;
    const shown = this.shown.get(call.id);
    this.shown.delete(call.id);
    const wanted = this.wantShot.delete(call.id);
    const gen = this.callGen.get(call.id);
    this.callGen.delete(call.id);
    if (this.ended) return;
    this.touch();
    // The overlay's card for the call ends whatever the tool said last.
    if (shown?.phase === "start") {
      const phase = outcome.kind === "ok" ? "done" : outcome.kind === "failed" ? "failed" : "cancelled";
      this.send({ type: "action", id: shown.id, phase, kind: shown.kind, label: shown.label, ...(shown.at ? { at: shown.at } : {}), ...(shown.box ? { box: shown.box } : {}) });
    }
    if (outcome.kind !== "cancelled" && wanted) this.shotLabels.push(shown?.label ?? call.name);
    const rt = this.rt;
    if (!rt || gen !== this.gen) return;
    const ref = { id: call.id, name: call.name };
    if (outcome.kind === "cancelled") {
      // The model withdrew those itself and expects no answer; the others it is told were cut off.
      if (outcome.reason !== "withdrawn") rt.sendToolResult(ref, { cancelled: true, reason: cancelWhy(outcome.reason) }, "silent");
      return;
    }
    this.answered = true;
    let answer: { result: unknown; scheduling: Scheduling };
    if (outcome.kind === "ok") answer = { result: outcome.result === undefined ? { ok: true } : outcome.result, scheduling: tool.scheduling };
    else {
      this.log(`${call.name} failed: ${outcome.error}`);
      // A silent failure would leave the model believing it worked: it is told when it stops talking.
      answer = { result: { error: outcome.error }, scheduling: tool.scheduling === "silent" ? "when_idle" : tool.scheduling };
    }
    // The model goes on from this answer: it must have seen the screen after the action first.
    if (wanted) this.heldResults.push({ ref, ...answer, gen });
    else rt.sendToolResult(ref, answer.result, answer.scheduling);
  }

  /** After a batch of serial tools: one sharp screenshot, if any of them asked, carrying their held answers. */
  private batchEnded(): void {
    this.updateState();
    if (!this.shotLabels.length && !this.heldResults.length) return;
    const labels = this.shotLabels;
    const results = this.heldResults;
    this.shotLabels = [];
    this.heldResults = [];
    this.sendScreenshot(`screen after: ${labels.join(", ")}`, results);
  }

  /**
   * Takes a sharp screenshot on a detached promise (the event loop never waits for it) and queues it; it
   * goes up when the model is quiet, then the results it carries. A screenshot that cannot be taken still
   * lets the results go, with a note saying so.
   */
  private sendScreenshot(line: string, results: HeldResult[] = []): void {
    if (this.ended) return;
    const shot: Shot = { line, gen: this.gen, results };
    this.shots.push(shot);
    const host = this.host;
    if (!host) {
      shot.failed = "the desktop host is gone";
      return this.flushShots();
    }
    void host.screenshot().then(
      (s) => {
        shot.jpeg = s.jpeg;
        this.flushShots();
      },
      (e: unknown) => {
        shot.failed = e instanceof Error ? e.message : String(e);
        this.log(`screenshot failed: ${shot.failed}`);
        this.flushShots();
      },
    );
  }

  /** No speech for QUIET_MS: the model is not talking, whatever its turn says. */
  private quiet(): void {
    if (this.ended) return;
    this.speaking = false;
    this.flushShots();
    this.updateState();
  }

  /**
   * Sends the screenshots that are ready, in order, each followed by the results it carries: an image is a
   * client turn that cuts the model off, so it goes only while the model is not speaking. One still being
   * taken holds the ones behind it, so results keep their order.
   */
  private flushShots(): void {
    while (!this.ended && this.shots.length) {
      const shot = this.shots[0]!;
      if (shot.gen !== this.gen) {
        // An older connection's: its calls are gone with it.
        this.shots.shift();
        continue;
      }
      if (shot.failed !== undefined) {
        this.shots.shift();
        this.sendHeld(shot.results, `no screenshot could be taken (${shot.failed}): look at the live view, or call screenshot`);
        continue;
      }
      if (!shot.jpeg || this.speaking) return;
      this.shots.shift();
      this.rt?.sendImage(shot.jpeg, shot.line);
      this.sendHeld(shot.results);
    }
  }

  private sendHeld(results: HeldResult[], note?: string): void {
    for (const h of results) {
      if (h.gen !== this.gen || !this.rt) continue;
      this.rt.sendToolResult(h.ref, note ? withNote(h.result, note) : h.result, h.scheduling);
    }
  }

  /** The model withdrew calls whose answers are held: they are dropped unanswered, as the queue drops its own. */
  private withdrawHeld(ids: string[]): void {
    const set = new Set(ids);
    this.heldResults = this.heldResults.filter((h) => !set.has(h.ref.id));
    for (const s of this.shots) s.results = s.results.filter((h) => !set.has(h.ref.id));
  }

  /**
   * A question for the person: the card on the overlay, answered with its keys (`confirm` from the
   * client) or aloud (`heardAnswer`); `confirm.done` tells the client however it was settled. A no, also
   * by the timeout, drops the serial calls queued behind it: they were planned on a yes.
   */
  private confirm(question: string, signal: AbortSignal): Promise<boolean> {
    if (this.ended || signal.aborted) return Promise.resolve(false);
    const id = `c${++this.confirmSeq}`;
    this.send({ type: "confirm", id, question });
    return new Promise((resolve) => {
      let timer: unknown;
      const finish = (allow: boolean, reason: ConfirmReason) => {
        if (!this.confirms.has(id)) return;
        this.confirms.delete(id);
        this.clock.clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        this.send({ type: "confirm.done", id, allow, reason });
        if (!allow && (reason === "answer" || reason === "timeout")) this.queue.dropWaiting("declined");
        resolve(allow);
      };
      const onAbort = () => finish(false, this.ended ? "ended" : "interrupt");
      this.confirms.set(id, { finish });
      timer = this.clock.setTimeout(() => finish(false, "timeout"), CONFIRM_TIMEOUT_MS);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** The person's final line while a question is open: an unambiguous yes or no settles it (`spokenAnswer`). */
  private heardAnswer(line: string): void {
    if (!this.confirms.size) return;
    const allow = spokenAnswer(line);
    if (allow === null) return;
    // One question at a time (the confirm runs in the serial lane): the open one.
    const open = [...this.confirms.values()].at(-1);
    this.log(`confirm answered aloud: ${allow ? "yes" : "no"}`);
    open?.finish(allow, "answer");
  }

  // ───────────── interrupts and pauses ─────────────

  /** The person spoke over it or pressed the hotkey: speech flushed, actions cleared, the model told. */
  private interrupt(line: string): void {
    this.send({ type: "flush" });
    this.speaking = false;
    this.clearActions();
    this.rt?.sendText(line);
    this.touch();
    this.updateState();
  }

  private clearActions(reason: "interrupted" | "stopped" = "interrupted"): void {
    for (const p of [...this.confirms.values()]) p.finish(false, "interrupt");
    // A pause has nothing left to hold once the lane is cleared.
    this.clock.clearTimeout(this.resumeTimer);
    this.autoPaused = false;
    this.manualPaused = false;
    this.gate.drop();
    this.queue.resume();
    // Answers held for a screenshot are cut off too, before the calls behind them; their screenshots are not sent.
    const held = [...this.shots.flatMap((s) => s.results), ...this.heldResults];
    this.shots = this.shots.filter((s) => !s.results.length);
    this.heldResults = [];
    this.shotLabels = [];
    for (const h of held) if (h.gen === this.gen) this.rt?.sendToolResult(h.ref, { cancelled: true, reason: cancelWhy(reason) }, "silent");
    this.queue.clearSerial(reason);
  }

  /** The person's own mouse or keyboard (the helper never reports what it injected). */
  private personUsedInput(): void {
    if (this.ended) return;
    this.touch();
    // Nothing is acting: their use of their own machine is not news.
    if (!this.queue.serialBusy || this.manualPaused) return;
    if (!this.autoPaused) this.hold("input");
    this.clock.clearTimeout(this.resumeTimer);
    this.resumeTimer = this.clock.setTimeout(
      () => this.resumeActions("The person used the mouse or keyboard while you were acting, so your actions were paused; they go on now. A new screenshot follows: check it before the next step."),
      RESUME_AFTER_MS,
    );
  }

  private hold(by: "input" | "manual"): void {
    if (by === "manual") {
      this.manualPaused = true;
      this.autoPaused = false;
      this.clock.clearTimeout(this.resumeTimer);
    } else this.autoPaused = true;
    this.queue.pause();
    this.gate.hold();
    this.updateState();
  }

  private resumeActions(line: string): void {
    if (this.ended) return;
    this.clock.clearTimeout(this.resumeTimer);
    this.autoPaused = false;
    this.manualPaused = false;
    this.rt?.sendText(line);
    this.sendScreenshot("screen now");
    this.gate.release();
    this.queue.resume();
    this.touch();
    this.updateState();
  }

  // ───────────── state, idle, the end ─────────────

  private derive(): SessionState {
    if (this.ended) return "ended";
    if (!this.ready) return "connecting";
    if (this.autoPaused || this.manualPaused) return "paused";
    if (this.queue.serialBusy) return "acting";
    if (this.speaking) return "speaking";
    if (this.thinking) return "thinking";
    return "listening";
  }

  private updateState(reason?: string): void {
    if (!this.started) return;
    const s = this.derive();
    if (s === this.state) return;
    this.state = s;
    this.send({ type: "state", state: s, ...(reason ? { reason } : {}) });
  }

  private touch(): void {
    this.lastActivity = this.clock.now();
  }

  /** One timer, checked when it fires: speech and actions only move `lastActivity`. */
  private armIdle(): void {
    const idle = this.opts.config.idleMs;
    if (!idle || this.ended) return;
    this.clock.clearTimeout(this.idleTimer);
    const left = Math.max(0, this.lastActivity + idle - this.clock.now());
    this.idleTimer = this.clock.setTimeout(() => {
      if (this.ended) return;
      // Work going on (a tool, a delegated task, a question on the screen) is not idleness.
      if (this.queue.serialBusy || this.queue.backgroundBusy || this.confirms.size) this.touch();
      if (this.clock.now() - this.lastActivity >= idle) return this.end("idle", true);
      this.armIdle();
    }, left || idle);
  }

  private send(m: ServerMessage): void {
    this.opts.socket.send(JSON.stringify(m));
  }

  /** Refused before or while it opened: the error event, then the end. */
  private refuse(code: Extract<ServerMessage, { type: "error" }>["code"], message: string): void {
    this.send({ type: "error", code, message });
    this.end(message, false, CLOSE_CODES[code]);
  }

  /** The model failed the session: the row says so, for the gateway to rest its provider. */
  private modelFailed(message: string): void {
    this.modelError = message;
    this.refuse("unavailable", message);
  }

  /** Every end: the model and the host closed, `closed` sent, one ledger row (once the model was asked). */
  end(reason: string, ok: boolean, code = 1000): void {
    if (this.ended) return;
    for (const t of [this.startTimer, this.idleTimer, this.maxTimer, this.resumeTimer, this.quietTimer]) this.clock.clearTimeout(t);
    this.shots = [];
    this.heldResults = [];
    // Before the queue stops: its abort would settle the question as an interrupt.
    for (const p of [...this.confirms.values()]) p.finish(false, "ended");
    this.queue.stop();
    this.gate.drop();
    this.ended = true;
    const rt = this.rt;
    this.rt = undefined;
    this.ready = false;
    try {
      rt?.close(reason);
    } catch (e) {
      this.log(`model close failed: ${(e as Error).message}`);
    }
    const host = this.host;
    this.host = undefined;
    try {
      host?.close();
    } catch (e) {
      this.log(`host close failed: ${(e as Error).message}`);
    }
    if (this.started) this.send({ type: "state", state: "ended", reason });
    this.send({ type: "closed", reason });
    try {
      this.opts.socket.close(code, reason.slice(0, 120));
    } catch {
      /* already closed */
    }
    const at = this.startedAt || this.clock.now();
    const row: SessionRow = {
      model: this.opts.model,
      startedAt: at,
      durationMs: Math.max(0, this.clock.now() - at),
      ok,
      reason,
      ...(this.modelError ? { modelError: this.modelError } : {}),
      audioSeconds: this.micBytes / MIC_BYTES_PER_SECOND,
      typedChars: this.typedChars,
      ...(this.usage ? { usage: this.usage } : {}),
    };
    if (this.modelTried) {
      try {
        this.opts.record?.(row);
      } catch (e) {
        this.log(`ledger row not written: ${(e as Error).message}`);
      }
    }
    this.opts.onEnd?.(row);
  }
}

function cancelWhy(reason: CancelReason): string {
  return reason === "interrupted" ? "the person interrupted" : reason === "declined" ? "the person said no to the confirm before it" : reason === "withdrawn" ? "the call was withdrawn" : "the session is ending";
}

/** A held answer sent without its screenshot: the note says so, inside the answer. */
function withNote(result: unknown, note: string): unknown {
  if (result && typeof result === "object" && !Array.isArray(result)) return { ...result, screenshot: note };
  return { result, screenshot: note };
}

/**
 * The person's own input pauses actions (docs/livedesk.md#interrupts-and-safety): the next tool does not
 * start (the queue holds it) and the running one is held at its next input. What it sends while held is
 * kept in order and goes out on resume; an `axAct` waits. Dropped (on an interrupt or the end), only the
 * releases go out, so no key or button stays down.
 */
class InputGate {
  private held = false;
  private buffer: { host: DeskHost; input: DeskInput }[] = [];
  private waiters: { go: () => void; stop: () => void }[] = [];

  hold(): void {
    this.held = true;
  }

  release(): void {
    this.held = false;
    const buffered = this.buffer;
    this.buffer = [];
    for (const b of buffered) b.host.send(b.input);
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w.go();
  }

  drop(): void {
    this.held = false;
    const buffered = this.buffer;
    this.buffer = [];
    // Key releases, and the last pointer event when it lets go of the buttons.
    const last = buffered.findLast((b) => b.input.type === "pointer");
    for (const b of buffered) if ((b.input.type === "key" && !b.input.down) || (b === last && b.input.type === "pointer" && b.input.buttons === 0)) b.host.send(b.input);
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w.stop();
  }

  private wait(signal: AbortSignal): Promise<void> {
    if (!this.held) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const stop = () => {
        signal.removeEventListener("abort", stop);
        reject(signal.reason instanceof Error ? signal.reason : new Error("cancelled"));
      };
      const go = () => {
        signal.removeEventListener("abort", stop);
        resolve();
      };
      this.waiters.push({ go, stop });
      signal.addEventListener("abort", stop, { once: true });
    });
  }

  /**
   * The host a tool sees: the same host, its input through the gate. Once its run was aborted only the
   * releases of what it holds down go out (a tool lets go of its keys and buttons on the way out), so an
   * interrupt never leaves a modifier or a button stuck down; nothing else does.
   */
  wrap(host: DeskHost, signal: AbortSignal): DeskHost {
    const keys = new Set<string>();
    let buttons = 0;
    return {
      get width() {
        return host.width;
      },
      get height() {
        return host.height;
      },
      get input() {
        return host.input;
      },
      get ax() {
        return host.ax;
      },
      onFrame: (cb) => host.onFrame(cb),
      onUserInput: (cb) => host.onUserInput(cb),
      screenshot: (maxWidth) => host.screenshot(maxWidth),
      send: (input) => {
        const key = input.type === "key" ? `${input.code}|${input.key}` : "";
        const release = (input.type === "key" && !input.down && keys.has(key)) || (input.type === "pointer" && input.buttons === 0 && buttons !== 0);
        // What is down as the tool sent it; after the abort only releases change it.
        if (input.type === "key" && (!input.down || !signal.aborted)) {
          if (input.down) keys.add(key);
          else keys.delete(key);
        } else if (input.type === "pointer" && (input.buttons === 0 || !signal.aborted)) buttons = input.buttons;
        if (signal.aborted) {
          if (!release) return;
          try {
            host.send(input);
          } catch {
            /* the host has ended: nothing is held down any more */
          }
          return;
        }
        if (this.held) this.buffer.push({ host, input });
        else host.send(input);
      },
      frontmostApp: () => host.frontmostApp(),
      axSnapshot: (o) => host.axSnapshot(o),
      axFocused: () => host.axFocused(),
      axAct: async (ref, action, value) => {
        await this.wait(signal);
        if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("cancelled");
        return host.axAct(ref, action, value);
      },
      // The session owns the host: a tool closing it would end the session from under itself.
      close: () => {},
    };
  }
}
