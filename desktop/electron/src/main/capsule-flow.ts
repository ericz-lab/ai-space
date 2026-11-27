/**
 * The capsule's session from the key going down to the thing on Home: listening (frames to the
 * speech session), typing, the review, sending, and what went wrong, with nothing the person said
 * lost on the way. The window, the key and the Space are injected (capsule.ts wires them), so the
 * whole flow runs under `bun test`. No Electron here.
 */
import { type CapsuleError, type CapsuleView, HIDDEN_VIEW, type TryView, type TypingReason } from "../shared/capsule.ts";
import type { PressMode } from "../shared/key-machine.ts";
import type { Problem, Result } from "../shared/types.ts";
import type { SendRequest, Sent } from "./send.ts";
import type { Heard, SpeechEvents } from "./speech.ts";

export type SpeechLike = { start(): Promise<void>; frame(data: Uint8Array): void; finish(): Promise<Result<Heard>>; cancel(): void };

export type FlowSettings = { reviewBeforeSend: boolean; pressMode: PressMode; keyLabel: string; speechLanguage: string; microphone: string };

export type FlowDeps = {
  /** The capsule page's state. */
  push(view: CapsuleView): void;
  /** Show the capsule; `focus` when the person types into it. */
  show(focus: boolean): void;
  hide(): void;
  speech(language: string, events: SpeechEvents): SpeechLike;
  /** Can speech work now? A reason when it cannot (no speech on the Space, the microphone refused). */
  voice(): Promise<TypingReason | null>;
  send(req: SendRequest): Promise<Result<Sent>>;
  /** The thing the main window shows, when it shows one: a follow-up goes into it. */
  followUp(): { topic: number; title: string } | null;
  settings(): FlowSettings;
  onSent(sent: Sent): void;
  onTry(view: TryView): void;
  /** The key machine back to idle (the flow ended the press itself). */
  resetKeys(): void;
  uuid(): string;
  log?(line: string): void;
};

export const MAX_LISTEN_MS = 90_000;
/** After release: frames already on their way from the page still count. */
export const TAIL_MS = 150;
/** "没听清" closes itself after this long. */
export const NOT_HEARD_MS = 2_500;

const errorOf = (p: Problem): CapsuleError => (p.kind === "unsupported" ? "unsupported" : p.kind === "signin" ? "signin" : p.kind === "offline" || p.kind === "not-found" ? "offline" : "send-failed");

export class CapsuleFlow {
  private view: CapsuleView = HIDDEN_VIEW;
  private speech: SpeechLike | null = null;
  private via: "voice" | "type" = "type";
  private followUp: { topic: number; title: string } | null = null;
  private trying = false;
  /** How this session was started when not by the key (the composer's microphone: press to finish). */
  private press: PressMode | null = null;
  /** The id of the thing being sent, kept for a retry of the same words. */
  private pending: { id: string; text: string } | null = null;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private session = 0;

  constructor(
    private readonly deps: FlowDeps,
    private readonly opts: { maxListenMs?: number; tailMs?: number; notHeardMs?: number } = {},
  ) {}

  get state(): CapsuleView {
    return this.view;
  }

  /**
   * The key went down (or 试一下 was clicked, or the composer's microphone): listen. A capsule
   * already open for typing is brought forward. `press`: the hint the capsule shows for how this
   * session ends, when it was not started by holding the key.
   */
  start(o: { trying?: boolean; micOff?: boolean; press?: PressMode } = {}): void {
    if (this.view.phase === "listening" || this.view.phase === "sending") return;
    if (this.view.phase !== "hidden") {
      this.deps.show(true);
      return;
    }
    const s = this.deps.settings();
    this.session++;
    const session = this.session;
    this.trying = !!o.trying;
    this.press = o.press ?? null;
    this.followUp = this.trying ? null : this.deps.followUp();
    this.via = "voice";
    this.pending = null;
    this.set({ ...this.base(s), phase: "listening", microphone: s.microphone, ...(o.micOff ? { micOff: true } : {}) });
    this.deps.show(false);
    if (this.trying) this.deps.onTry({ active: true, level: 0, text: "", tentative: "", done: false });
    const speech = this.deps.speech(s.speechLanguage, {
      onText: (committed, tentative) => {
        if (this.session !== session || this.view.phase !== "listening") return;
        this.set({ ...this.view, text: committed, tentative });
        if (this.trying) this.deps.onTry({ active: true, level: 0, text: committed, tentative, done: false });
      },
      onPhase: (_phase, loading) => {
        if (this.session === session && this.view.phase === "listening" && loading !== !!this.view.loading) this.set({ ...this.view, loading });
      },
    });
    this.speech = speech;
    void speech.start();
    this.later(() => {
      if (this.session === session && this.view.phase === "listening") void this.finish();
    }, this.opts.maxListenMs ?? MAX_LISTEN_MS);
    void this.deps.voice().then((reason) => {
      if (reason && this.session === session && this.view.phase === "listening") this.toTyping(reason);
    });
  }

  /** A frame from the page's microphone. */
  frame(data: Uint8Array): void {
    if (this.view.phase === "listening" || (this.view.phase === "sending" && this.speech)) this.speech?.frame(data);
  }

  /** The level bars' value, forwarded to the 试一下 box. */
  level(value: number): void {
    if (this.trying && this.view.phase === "listening") this.deps.onTry({ active: true, level: value, text: this.view.text, tentative: this.view.tentative, done: false });
  }

  /** The key came up (or was pressed again): the words go out. */
  async finish(): Promise<void> {
    if (this.view.phase !== "listening" || !this.speech) return;
    const session = this.session;
    const speech = this.speech;
    this.clearTimers();
    this.set({ ...this.view, phase: "sending", text: [this.view.text, this.view.tentative].filter(Boolean).join(""), tentative: "" });
    await new Promise((r) => setTimeout(r, this.opts.tailMs ?? TAIL_MS));
    const heard = await speech.finish();
    if (this.speech === speech) this.speech = null;
    if (this.session !== session || (this.view.phase as string) !== "sending") return;
    if (!heard.ok) {
      this.deps.log?.(`speech failed: ${heard.problem.kind} ${heard.problem.message ?? ""}`);
      return this.fail("speech-failed", heard.problem.message, "");
    }
    const text = heard.data.text.trim();
    if (this.trying) {
      this.deps.onTry({ active: false, level: 0, text, tentative: "", done: true, ...(text ? {} : { error: "not-heard" as const }) });
      return this.close();
    }
    if (!text) {
      this.fail("not-heard", undefined, "");
      this.later(() => {
        if (this.session === session && this.view.phase === "error" && this.view.error === "not-heard") this.close();
      }, this.opts.notHeardMs ?? NOT_HEARD_MS);
      return;
    }
    if (this.deps.settings().reviewBeforeSend) {
      this.set({ ...this.view, phase: "review", text, tentative: "" });
      this.deps.show(true);
      return;
    }
    await this.send(text);
  }

  /** The key was tapped: the same capsule becomes the typing box. */
  tap(): void {
    if (this.view.phase !== "listening") return;
    this.toTyping("tap");
  }

  /** "点这里打字", a "试着说" row (with its words), or the key when speech is not there. */
  openTyping(text = "", reason: TypingReason = "asked"): void {
    if (this.view.phase === "listening" || this.view.phase === "sending") return;
    if (this.view.phase === "hidden") {
      this.session++;
      this.trying = false;
      this.press = null;
      this.followUp = this.deps.followUp();
      this.pending = null;
    }
    this.via = "type";
    this.set({ ...this.base(this.deps.settings()), phase: "typing", text, typingReason: reason });
    this.deps.show(true);
  }

  /** The microphone did not open on the page. */
  micFailed(kind: "denied" | "missing"): void {
    if (this.view.phase !== "listening") return;
    this.toTyping(kind === "denied" ? "mic-denied" : "mic-missing");
  }

  /** Enter in the box, 确认 in the review, 再试一次 after a failure: these words go out. */
  async submit(text: string): Promise<void> {
    if (this.view.phase !== "typing" && this.view.phase !== "review" && this.view.phase !== "error") return;
    const t = text.trim();
    if (!t) return;
    if (this.view.phase === "typing") this.via = "type";
    await this.send(t);
  }

  /** Esc, 取消, the close button. */
  cancel(): void {
    this.speech?.cancel();
    this.speech = null;
    if (this.trying && this.view.phase === "listening") this.deps.onTry({ active: false, level: 0, text: "", tentative: "", done: true });
    this.close();
  }

  private async send(text: string): Promise<void> {
    const session = this.session;
    if (!this.pending || this.pending.text !== text) this.pending = { id: this.deps.uuid(), text };
    this.set({ ...this.view, phase: "sending", text, tentative: "" });
    const fu = this.followUp;
    const r = await this.deps.send({ text, id: this.pending.id, via: this.via, ...(fu ? { topic: fu.topic } : {}) });
    if (this.session !== session) return;
    if (!r.ok) {
      this.deps.log?.(`send failed: ${r.problem.kind} ${r.problem.status ?? ""}`);
      return this.fail(errorOf(r.problem), r.problem.message, text);
    }
    this.pending = null;
    this.close();
    this.deps.onSent(r.data);
  }

  private toTyping(reason: TypingReason): void {
    this.speech?.cancel();
    this.speech = null;
    this.clearTimers();
    this.deps.resetKeys();
    if (this.trying) {
      this.deps.onTry({ active: false, level: 0, text: "", tentative: "", done: true, error: "speech-unavailable" });
      this.trying = false;
    }
    this.via = "type";
    const keep = [this.view.text, this.view.tentative].filter(Boolean).join("");
    this.set({ ...this.view, phase: "typing", text: keep, tentative: "", loading: false, typingReason: reason });
    this.deps.show(true);
  }

  private fail(error: CapsuleError, detail: string | undefined, text: string): void {
    this.deps.resetKeys();
    const { detail: _old, ...rest } = this.view;
    this.set({ ...rest, phase: "error", error, text, tentative: "", ...(detail ? { detail } : {}) });
    this.deps.show(true);
  }

  private close(): void {
    this.clearTimers();
    this.deps.resetKeys();
    this.trying = false;
    this.set({ ...HIDDEN_VIEW, session: this.session });
    this.deps.hide();
  }

  private base(s: FlowSettings): CapsuleView {
    return {
      phase: "hidden",
      text: "",
      tentative: "",
      key: s.keyLabel,
      pressMode: this.press ?? s.pressMode,
      session: this.session,
      ...(this.followUp ? { followUp: this.followUp.title } : {}),
      ...(this.trying ? { trying: true } : {}),
    };
  }

  private set(v: CapsuleView): void {
    this.view = v;
    this.deps.push(v);
  }

  private later(fn: () => void, ms: number): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    this.timers.add(t);
  }

  private clearTimers(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }
}
