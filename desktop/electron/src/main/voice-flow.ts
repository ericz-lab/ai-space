/**
 * One spoken thing, from the press to where the words go (docs/electron-desktop.md#voice-in-any-app):
 * Whatever touches the system is injected (the Space's calls,
 * the live socket, the microphone, the overlay, the paste, the screenshot, the clock), so the
 * tests run it against the fake Space without Electron; src/main/features/voice.ts gives it the
 * real ones.
 *
 * - A press asks the Space whether it can transcribe (`GET /api/voice`, kept a minute) and, for a
 *   note, where notes go (`GET /api/capture`), then records: core's `LiveSession`
 *   (src/core/voice.ts) over `WS /api/voice/realtime`, a WAV clip to
 *   `POST /api/voice/transcribe` when the live route will not answer.
 * - The words go into the field in front (`field`), to the note's app (`note`:
 *   `POST /api/capture/text|image?to=`), or back to Preferences (`try`).
 * - Corrections said in them ("at 3, no, 4") are made and drawn as they are said, and hesitations
 *   left out. Corrected words wait on the card for a moment, where the person has any of them back;
 *   the key pressed again, or the button, sends at once.
 * - A press of either key while something is on its way is ignored; only the key that started a
 *   recording ends it. One Space only: the one on show; it never falls over to another.
 */
import { asSaid, correct, type Doc, type Said, toggle, unsure } from "../../../../src/web/spoken-edits.ts";
import { unfilled } from "../../../../src/web/spoken-words.ts";
import { SpaceError } from "../core/check.ts";
import { canTranscribe, LiveSession, startMessage, uploadFields, type VoiceFailure } from "../core/voice.ts";
import { rmsOfPcm16 } from "../shared/audio.ts";
import {
  answerLabel,
  type CaptureTarget,
  captureBody,
  capturePath,
  captureTarget,
  CHECK_MS,
  type Delivery,
  type Destination,
  failReason,
  kept,
  LEVEL_MS,
  meterLevel,
  nextRoute,
  type OverlayState,
  pushLevel,
  REVIEW_MS,
  type ReviewAct,
  type Route,
  route as routeFor,
  saidOf,
  SEEN_MS,
  SHOT_WAIT_MS,
  shows,
  smooth,
  targetTitle,
  textTargets,
  VoiceProbes,
} from "../shared/dictation.ts";
import type { en } from "../shared/strings/voice.ts";

export type VoiceKey = keyof typeof en | "unpairedFirst";

export type FlowSpace = { id: string; name: string; status: string };

/** The part of a WebSocket the flow uses (Node's in Electron's main process, Bun's in a test). */
export type SocketLike = {
  binaryType?: string;
  send(data: string | Uint8Array): void;
  close(code?: number): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
};

export type MicEvents = { open(): void; audio(pcm: Uint8Array): void; fail(kind: "denied" | "missing" | "failed", detail: string): void };

export type FormFile = { field: string; name: string; type: string; data: Uint8Array };

export type FlowDeps = {
  now(): number;
  after(ms: number, fn: () => void): () => void;
  say(key: VoiceKey, vars?: Record<string, string>): string;
  lang(): string;
  /** The Space on show, as the flow needs it. */
  space(): FlowSpace | undefined;
  getJson(conn: string, path: string): Promise<unknown>;
  postJson(conn: string, path: string, body: unknown): Promise<unknown>;
  postForm(conn: string, path: string, fields: Record<string, string>, file: FormFile): Promise<unknown>;
  openSocket(conn: string, path: string): SocketLike;
  mic: { start(e: MicEvents): void; stop(): void };
  overlay(state: OverlayState | null): void;
  /** The words into the field in front; how they went. */
  deliverField(text: string): Promise<Delivery>;
  /** The words left on the clipboard (a note that did not arrive). */
  toClipboard(text: string): void;
  /** The notice when the words wait on the clipboard. */
  clipboardNote(): string;
  /** A screenshot taken at the press, as a JPEG within the budget, or null. */
  shot(): Promise<Uint8Array | null>;
  /** The language code sent (core's `voiceCode` of the setting). */
  language(): string;
  /** The app chosen for notes on this Space. */
  chosenTarget(conn: string): string | undefined;
  /** The press takes a screenshot (a note, the setting on, the permission granted). */
  wantsShot(dest: Destination): boolean;
  newId(): string;
  /** What Try it heard (or why not). */
  tried?(r: { text: string } | { error: string }): void;
  /** Where a note went, or the words that went into a field: the developer drive prints these. */
  report?(line: string): void;
  log(line: string): void;
};

export type PressOptions = { keyCap?: string; toggle?: boolean };

type Run = {
  seq: number;
  dest: Destination;
  phase: "asking" | "recording" | "finishing" | "review" | "sending";
  conn: string;
  space: string;
  opts: PressOptions;
  session?: LiveSession;
  socket?: SocketLike | null;
  target?: CaptureTarget;
  shot?: Promise<Uint8Array | null>;
  shotIn?: boolean;
  startedAt?: number;
  levels: number[];
  level: number;
  lastLevelAt: number;
  ended: boolean;
  timers: Set<() => void>;
  arm?: () => void;
  /** What was heard last, and it with the corrections said so far made. */
  heard?: string;
  live?: Doc;
  /** When nothing new has come for `PAUSE_MS`. */
  quiet?: () => void;
  /** What a model named, and the words it was asked about last. */
  named: Said[];
  asked?: { words: string; answer: Promise<void> };
  /** Phase "review": the corrected words, and what they wait for. */
  doc?: Doc;
  /** How long they show. */
  ms?: number;
  checking?: boolean;
  /** The pointer is on the card; the key that is down again. */
  over?: boolean;
  again?: Destination;
  round: number;
  wait?: () => void;
};

/** How long nothing new is heard before the person has paused: words come about every second. */
const PAUSE_MS = 1500;
/** The words of a text: a stop more is no new question to a model. */
const wordsOf = (text: string) => text.replace(/[^\p{L}\p{N}]/gu, "");
const marksOf = (doc: Doc | undefined) => JSON.stringify(doc?.marks.map((m) => [m.old, m.now]) ?? []);

const failureOf = (e: unknown) => (e instanceof SpaceError ? { network: e.kind === "network", status: e.status, message: e.message } : { network: false, status: 0, message: e instanceof Error ? e.message : String(e) });

export class VoiceFlow {
  private run: Run | null = null;
  private seq = 0;
  private hide: (() => void) | null = null;
  readonly probes = new VoiceProbes();

  constructor(private readonly d: FlowDeps) {}

  /** What a press would do now (`--dictate` toggles by it). */
  get busy(): "idle" | "asking" | "recording" | "finishing" | "review" {
    const r = this.run;
    if (!r) return "idle";
    return r.phase === "sending" ? "finishing" : r.phase;
  }
  /** The microphone is open and the recording is on. */
  get listening(): boolean {
    return this.run?.phase === "recording" && this.run.startedAt !== undefined;
  }
  get destination(): Destination | undefined {
    return this.run?.dest;
  }

  /** The key went down long enough (or `--dictate`, or Try it). Ignored while something is on its way. */
  press(dest: Destination, opts: PressOptions = {}): void {
    if (this.run?.phase === "review") {
      // It goes when the key is let go: a paste with the key down would be another shortcut.
      this.run.again = dest;
      return this.hold(this.run);
    }
    if (this.run) return;
    const sp = this.d.space();
    if (!sp) return this.note(dest, undefined, this.d.say("voiceNoSpace"));
    const r: Run = { seq: ++this.seq, dest, phase: "asking", conn: sp.id, space: sp.name, opts, levels: [], level: 0, lastLevelAt: 0, ended: false, named: [], round: 0, timers: new Set() };
    this.run = r;
    if (sp.status === "signin") return this.endWith(r, this.d.say("voiceSignIn", { space: sp.name }));
    if (sp.status === "unpaired") return this.endWith(r, this.d.say("unpairedFirst", { space: sp.name }));
    if (sp.status !== "ready") return this.endWith(r, this.d.say("voiceNotConnected", { space: sp.name }));
    if (this.d.wantsShot(dest)) r.shot = this.d.shot().catch(() => null);
    this.show(r, { phase: "starting" });
    void this.begin(r);
  }

  /** That key was let go: only the key that started a recording ends it. */
  release(dest: Destination): void {
    const r = this.run;
    if (r?.phase === "review") {
      if (r.again === dest || r.opts.toggle) this.settle(r);
      return;
    }
    if (!r || r.dest !== dest) return;
    if (r.phase === "asking") return this.cancel();
    if (r.phase === "recording") r.session?.stop();
  }

  /** Another key went with the held one: nothing is sent. */
  cancel(): void {
    const r = this.run;
    if (r?.phase === "review") {
      delete r.again;
      return this.hold(r);
    }
    if (!r || r.phase === "finishing" || r.phase === "sending") return;
    this.finish(r);
    r.session?.abort();
    this.d.overlay(null);
  }

  // ------------------------------------------------------------ the press

  private async begin(r: Run): Promise<void> {
    let targets: CaptureTarget[] = [];
    try {
      const known = this.probes.get(r.conn, this.d.now());
      const voiceP = known !== undefined ? Promise.resolve(known) : this.d.getJson(r.conn, "/api/voice").then(canTranscribe);
      const targetsP = r.dest === "note" ? this.d.getJson(r.conn, "/api/capture").then(textTargets) : Promise.resolve([]);
      const [can, list] = await Promise.all([voiceP, targetsP]);
      if (this.run !== r) return;
      this.probes.set(r.conn, can, this.d.now());
      if (!can) return this.endWith(r, this.d.say("voiceNotConfigured", { space: r.space }));
      targets = list;
    } catch (e) {
      if (this.run !== r) return;
      const f = failureOf(e);
      if (e instanceof SpaceError && e.kind === "signin") return this.endWith(r, this.d.say("voiceSignIn", { space: r.space }));
      if (e instanceof SpaceError && e.kind === "unpaired") return this.endWith(r, this.d.say("unpairedFirst", { space: r.space }));
      if (f.network) return this.endWith(r, this.d.say("voiceOffline", { space: r.space }));
      return this.endWith(r, this.d.say("voiceFailed", { reason: failReason(f.message) }));
    }
    if (r.dest === "note") {
      const t = captureTarget(targets, this.d.chosenTarget(r.conn));
      if (!t) return this.endWith(r, this.d.say("voiceNoTarget", { space: r.space }));
      r.target = t;
    }
    r.shot?.then((s) => {
      r.shotIn = !!s && !!r.target?.kinds?.includes("image");
      if (!r.ended && (r.phase === "recording" || r.phase === "asking")) this.show(r, {});
    });
    this.record(r);
  }

  private record(r: Run): void {
    const language = this.d.language();
    const session = new LiveSession({
      sendText: (t) => this.send(r, t),
      sendFrame: (f) => this.send(r, f),
      closeSocket: () => this.closeSocket(r),
      releaseMic: () => this.d.mic.stop(),
      upload: (clip) => {
        this.d.log(`voice: the live route did not answer; ${clip.length} bytes go up as a clip`);
        this.d
          .postForm(r.conn, "/api/voice/transcribe", uploadFields(language), { field: "file", name: "voice.wav", type: "audio/wav", data: clip })
          .then(
            (body) => session.uploaded(body),
            (e) => session.uploadFailed(failureOf(e).message),
          );
      },
      arm: (seconds) => {
        if (r.arm) {
          r.arm();
          r.timers.delete(r.arm);
          delete r.arm;
        }
        if (seconds > 0) {
          r.arm = this.d.after(seconds * 1000, () => session.timeout());
          r.timers.add(r.arm);
        }
      },
      changed: () => this.changed(r),
      deliver: (text) => this.deliver(r, text),
      failed: (why, heard) => this.failed(r, why, heard),
    });
    r.session = session;
    r.phase = "recording";
    try {
      const ws = this.d.openSocket(r.conn, "/api/voice/realtime");
      r.socket = ws;
      ws.binaryType = "arraybuffer";
      ws.onopen = () => this.send(r, startMessage(language));
      ws.onmessage = (ev) => {
        if (typeof ev.data === "string") session.message(ev.data);
      };
      ws.onerror = () => session.socketFailed("the connection to the Space failed");
      ws.onclose = (ev) => {
        if (r.socket) session.socketFailed(ev.reason || `the connection closed${ev.code ? ` (${ev.code})` : ""}`);
      };
    } catch (e) {
      r.socket = null;
      session.socketFailed(failureOf(e).message);
    }
    this.d.mic.start({
      open: () => {
        if (this.run !== r) return;
        r.startedAt = this.d.now();
        session.micOpen();
      },
      audio: (pcm) => {
        if (this.run !== r) return;
        session.audio(pcm);
        this.level(r, pcm);
      },
      fail: (kind, detail) => {
        if (this.run !== r) return;
        this.d.log(`voice: microphone ${kind}: ${detail}`);
        const msg = kind === "denied" ? this.d.say("voiceMicDenied") : kind === "missing" ? this.d.say("voiceMicMissing") : this.d.say("voiceMicFailed", { reason: failReason(detail) });
        this.finish(r);
        session.abort();
        this.note(r.dest, r, msg);
      },
    });
  }

  private send(r: Run, data: string | Uint8Array): void {
    try {
      r.socket?.send(data);
    } catch {
      // A send on a socket that just closed: its close says what happened.
    }
  }

  private closeSocket(r: Run): void {
    const ws = r.socket;
    r.socket = null;
    if (!ws) return;
    ws.onclose = null;
    ws.onerror = null;
    ws.onmessage = null;
    try {
      ws.close(1000);
    } catch {
      // already closed
    }
  }

  private level(r: Run, pcm: Uint8Array): void {
    r.level = smooth(r.level, meterLevel(rmsOfPcm16(pcm)));
    const now = this.d.now();
    if (now - r.lastLevelAt < LEVEL_MS) return;
    r.lastLevelAt = now;
    r.levels = pushLevel(r.levels, r.level);
    if (r.phase === "recording") this.show(r, {});
  }

  private changed(r: Run): void {
    const s = r.session;
    if (!s || this.run !== r) return;
    if (s.done) {
      // The session calls `deliver` or `failed` right after it ended; with neither, nothing was
      // heard (a cancel ends the run first).
      queueMicrotask(() => {
        if (this.run === r && !r.ended && r.phase !== "sending" && r.phase !== "review") this.endWith(r, this.d.say("voiceNotHeard"), r.dest === "try" ? { error: this.d.say("voiceTryNothing") } : undefined);
      });
      return;
    }
    if (s.state === "finishing") r.phase = "finishing";
    if (s.corrections && s.text !== (r.heard ?? "")) {
      r.heard = s.text;
      r.live = this.read(r, s.text, true);
      this.again(r, "quiet", PAUSE_MS, () => this.paused(r));
    }
    this.show(r, {});
  }

  /** What was heard, as it was meant. `live`: more is being said. */
  private read(r: Run, heard: string, live: boolean): Doc {
    return correct({ text: unfilled(heard), marks: [] }, 0, r.named, live);
  }

  /** The person paused: the words until now are over, and a model is asked about what the rules cannot tell. */
  private paused(r: Run): void {
    if (this.run !== r || r.phase !== "recording" || !r.heard) return;
    r.live = this.read(r, r.heard, false);
    if (unsure(r.live)) void this.ask(r, r.live.text).then(() => {
      if (this.run !== r || r.phase === "review" || !r.heard) return;
      r.live = this.read(r, r.heard, true);
      this.show(r, {});
    });
    this.show(r, {});
  }

  /** A model of the Space about these words, once. */
  private ask(r: Run, text: string): Promise<void> {
    const words = wordsOf(text);
    if (r.asked?.words !== words) {
      const answer = this.d.postJson(r.conn, "/api/voice/corrections", { text }).then((a) => void r.named.push(...saidOf(a)), () => {});
      r.asked = { words, answer };
    }
    return r.asked.answer;
  }

  /** A timer of the run's own, in place of the one it has. */
  private again(r: Run, which: "quiet" | "wait", ms: number, fn: (() => void) | null): void {
    const was = r[which];
    if (was) {
      was();
      r.timers.delete(was);
      delete r[which];
    }
    if (!fn) return;
    const next = this.d.after(ms, fn);
    r[which] = next;
    r.timers.add(next);
  }

  // ------------------------------------------------------------ where the words go

  private deliver(r: Run, heard: string): void {
    if (this.run !== r) return;
    if (!r.session?.corrections) return void this.hand(r, heard);
    const doc = this.read(r, heard, false);
    if (r.dest === "try") return void this.hand(r, doc.text);
    const asks = unsure(doc);
    if (!asks && !doc.marks.length) return void this.hand(r, doc.text);
    this.again(r, "quiet", 0, null);
    r.phase = "review";
    r.doc = doc;
    r.ms = marksOf(doc) === marksOf(r.live) ? SEEN_MS : REVIEW_MS;
    r.checking = asks;
    this.hold(r);
    if (asks) void this.check(r, doc, heard);
  }

  /** What the rules could not tell, a model of the Space says, if it does in time. */
  private async check(r: Run, doc: Doc, heard: string): Promise<void> {
    await Promise.race([this.ask(r, doc.text), new Promise<void>((res) => r.timers.add(this.d.after(CHECK_MS, res)))]);
    if (this.run !== r || !r.checking) return;
    r.checking = false;
    // Words the person had back meanwhile stay so.
    if (r.doc === doc) r.doc = this.read(r, heard, false);
    if (marksOf(r.doc) !== marksOf(doc)) r.ms = REVIEW_MS;
    if (!r.doc!.marks.length) return this.settle(r);
    this.hold(r);
  }

  /** Shows the corrected words, and starts the wait again unless something holds it. */
  private hold(r: Run): void {
    const held = !!r.over || r.again !== undefined;
    const ms = r.ms ?? REVIEW_MS;
    r.round++;
    this.again(r, "wait", ms, held || r.checking ? null : () => this.settle(r));
    this.show(r, { review: { doc: r.doc!, checking: !!r.checking, held, round: r.round, ms } });
  }

  /** What the person did on the card. */
  review(act: ReviewAct): void {
    const r = this.run;
    if (!r || r.phase !== "review" || !r.doc) return;
    if (act.kind === "go") return this.settle(r);
    if (act.kind === "asSaid") {
      r.doc = asSaid(r.doc);
      return this.settle(r);
    }
    if (act.kind === "hold") {
      if (!!r.over === act.on) return;
      r.over = act.on;
    } else {
      if (!r.doc.marks[act.mark]) return;
      r.doc = toggle(r.doc, act.mark);
    }
    this.hold(r);
  }

  private settle(r: Run): void {
    if (this.run !== r || r.phase !== "review") return;
    r.checking = false;
    void this.hand(r, r.doc!.text);
  }

  private async hand(r: Run, text: string): Promise<void> {
    if (r.dest === "try") {
      this.finish(r);
      this.d.tried?.({ text });
      this.d.report?.(`heard (try): ${text}`);
      this.d.overlay(null);
      return;
    }
    if (r.dest === "field") {
      this.finish(r);
      const how = await this.d.deliverField(text).catch((e: Error) => {
        this.d.log(`voice: paste failed: ${e.message}`);
        this.d.toClipboard(text);
        return "clipboard" as const;
      });
      this.d.report?.(`field (${how}): ${text}`);
      if (how === "clipboard") this.note(r.dest, r, this.d.clipboardNote(), true);
      else this.d.overlay(null);
      return;
    }
    r.phase = "sending";
    this.show(r, { text });
    await this.sendNote(r, text);
  }

  private async sendNote(r: Run, text: string): Promise<void> {
    const target = r.target!;
    const app = targetTitle(target, this.d.lang());
    const id = this.d.newId();
    const shot = r.shot ? await Promise.race([r.shot, new Promise<null>((res) => r.timers.add(this.d.after(SHOT_WAIT_MS, () => res(null))))]) : null;
    let rt: Route = routeFor(target, !!shot);
    let retried = false;
    let reason = "";
    for (let tries = 0; tries < 4; tries++) {
      try {
        const answer =
          rt === "image"
            ? await this.d.postForm(r.conn, capturePath("image", target.id), { id, text, via: "voice" }, { field: "file", name: "screen.jpg", type: "image/jpeg", data: shot! })
            : await this.d.postJson(r.conn, capturePath("text", target.id), captureBody(text, id));
        if (!kept(answer)) {
          reason = this.d.say("voiceRefused");
          break;
        }
        const label = answerLabel(answer);
        this.d.report?.(`note to ${target.id} (${rt}${rt === "image" ? `, ${shot!.length} bytes` : ""}): ${text}${label ? ` → ${label}` : ""}`);
        this.finish(r);
        const done: OverlayState = { ...this.state(r), phase: "kept", text, app, ...(label ? { label } : {}), shot: rt === "image" };
        return this.showFor(done);
      } catch (e) {
        const f = failureOf(e);
        reason = f.message;
        const next = nextRoute(f, rt, retried);
        this.d.log(`voice: note to ${target.id} by ${rt}: ${f.message}${next ? `; next ${next}` : ""}`);
        if (!next) break;
        if (next === rt) retried = true;
        rt = next;
      }
    }
    this.d.toClipboard(text);
    this.d.report?.(`note to ${target.id} failed (${reason}); on the clipboard: ${text}`);
    this.finish(r);
    this.note(r.dest, r, this.d.say("voiceSendFailed", { app, reason: failReason(reason) }), true);
  }

  private failed(r: Run, why: VoiceFailure, heard: string): void {
    if (this.run !== r) return;
    this.probes.forget(r.conn);
    const msg = why.kind === "timedOut" ? this.d.say("voiceTimedOut") : this.d.say("voiceFailed", { reason: failReason(why.detail) });
    if (heard && r.dest !== "try") {
      // Words are missing, so they are not put in place unasked.
      this.d.toClipboard(heard);
      this.d.report?.(`broke off (${msg}); on the clipboard: ${heard}`);
      this.finish(r);
      return this.note(r.dest, r, `${msg} ${this.d.clipboardNote()}`, true);
    }
    this.endWith(r, msg, r.dest === "try" ? { error: msg } : undefined);
  }

  // ------------------------------------------------------------ the overlay

  private state(r: Run): OverlayState {
    return {
      dest: r.dest,
      phase: r.phase === "asking" ? "starting" : r.phase === "recording" ? (r.startedAt ? "listening" : "starting") : r.phase === "finishing" ? "transcribing" : r.phase,
      space: r.space,
      ...(r.target ? { app: targetTitle(r.target, this.d.lang()) } : {}),
      text: r.session?.text ?? "",
      ...(r.live && (r.phase === "recording" || r.phase === "finishing") ? { live: r.live } : {}),
      ...(r.startedAt ? { startedAt: r.startedAt } : {}),
      ...(r.session ? { maxSeconds: r.session.maxSeconds } : {}),
      levels: r.levels,
      ...(r.shotIn ? { shot: true } : {}),
      ...(r.opts.keyCap ? { keyCap: r.opts.keyCap } : {}),
      ...(r.opts.toggle ? { toggle: true } : {}),
    };
  }

  private show(r: Run, patch: Partial<OverlayState>): void {
    if (this.run !== r) return;
    this.hide?.();
    this.hide = null;
    this.d.overlay({ ...this.state(r), ...patch });
  }

  private showFor(s: OverlayState): void {
    this.hide?.();
    this.d.overlay(s);
    const ms = shows(s) ?? 4000;
    const cancel = this.d.after(ms, () => {
      if (this.hide === cancel) {
        this.hide = null;
        this.d.overlay(null);
      }
    });
    this.hide = cancel;
  }

  private note(dest: Destination, r: Run | undefined, message: string, clipboard = false): void {
    this.showFor({ dest, phase: "note", ...(r ? { space: r.space } : {}), ...(r?.target ? { app: targetTitle(r.target, this.d.lang()) } : {}), text: "", levels: [], message, ...(clipboard ? { clipboard: true } : {}) });
  }

  private endWith(r: Run, message: string, tried?: { error: string }): void {
    if (r.ended) return;
    this.finish(r);
    r.session?.abort();
    if (tried) this.d.tried?.(tried);
    else if (r.dest === "try") this.d.tried?.({ error: message });
    this.d.report?.(`note: ${message}`);
    this.note(r.dest, r, message);
  }

  /** The run is over: its timers stop, a new press may start. */
  private finish(r: Run): void {
    r.ended = true;
    for (const c of r.timers) c();
    r.timers.clear();
    if (this.run === r) this.run = null;
  }
}
