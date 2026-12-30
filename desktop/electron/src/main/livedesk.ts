/**
 * One Live Desk session, from the press to the end (docs/electron-desktop.md#live-desk, the design
 * docs/livedesk.md). Everything that touches the system is injected (the Space's status call, the
 * socket, the microphone, the overlay, the keys that are registered only for a while, the clock),
 * so the tests run it against a scripted socket without Electron; src/main/features/livedesk.ts
 * gives it the real ones.
 *
 * - **Start.** The Space on show must be this computer's (Live Desk is local only: the session
 *   drives this screen); another machine's is said in the overlay and nothing starts. Then
 *   `GET /api/livedesk/status`; when on, `WS /api/livedesk/live` with the client's sign-in, `start`
 *   with the voice language, and the microphone.
 * - **While it runs.** The microphone's 100 ms frames go up as binary once `ready` came; the
 *   model's speech comes down as binary for the overlay's speaker; every other message goes to the
 *   overlay (src/shared/livedesk-view.ts draws it).
 * - **The keys.** The hotkey (`press`): interrupt, twice within 1.5 s stop (src/shared/livedesk.ts
 *   `HotkeyRules`). Esc only while the state is `acting`, the confirm keys only while a confirm is
 *   shown: `keys.esc` and `keys.confirm` register and release them, so neither is ever held longer.
 * - **The end.** `closed`, the socket gone, a stop not answered within 2 s, the microphone refused:
 *   the overlay says why and hides; the keys are let go.
 */
import { SpaceError } from "../core/check.ts";
import { type ClientMessage, clientMessage, HotkeyRules, parseServerMessage, parseStatus, type ServerMessage, type SessionState } from "../shared/livedesk.ts";
import type { DeskInput } from "../shared/livedesk-view.ts";
import { CONFIRM_MS, NOTICE_MS } from "../shared/livedesk-view.ts";
import type { en } from "../shared/strings/livedesk.ts";
import type { MicEvents, SocketLike } from "./voice-flow.ts";

export type LiveDeskKey = keyof typeof en | "unpairedFirst";

/** The Space on show, as the session needs it: `local` when its address is this computer's. */
export type DeskSpace = { id: string; name: string; status: string; local: boolean };

export type DeskDeps = {
  now(): number;
  after(ms: number, fn: () => void): () => void;
  say(key: LiveDeskKey, vars?: Record<string, string>): string;
  space(): DeskSpace | undefined;
  /** `GET /api/livedesk/status` of that Space (its sign-in; a `SpaceError` when it fails). */
  status(conn: string): Promise<unknown>;
  /** `WS /api/livedesk/live` of that Space, with its sign-in. */
  openSocket(conn: string): SocketLike;
  /** The language for `start` (the voice language; "" lets the model detect it). */
  language(): string;
  overlay: {
    /** Shown (made first when needed), any pending hide cancelled. */
    open(): void;
    push(input: DeskInput): void;
    speaker(pcm: Uint8Array): void;
    /** Over the display the helper captures (`ready.display`, else told by `ready.screen`). */
    place(screen: { width: number; height: number }, display?: number): void;
    hide(afterMs: number): void;
  };
  mic: { start(e: MicEvents): void; stop(): void };
  keys: { esc(on: boolean): void; confirm(on: boolean): void };
  /** The session started or ended (the tray's item, Settings). */
  changed?(): void;
  log(line: string): void;
};

/** A stop the Server does not answer with `closed` within this long ends the session here. */
export const STOP_WAIT_MS = 2000;
/** How long the overlay stays after the end, with why. */
export const END_SHOWN_MS = 3500;

export type DeskPhase = "idle" | "checking" | "connecting" | "running" | "stopping";

export class LiveDesk {
  phase: DeskPhase = "idle";
  /** The Server's state of the running session. */
  state: SessionState = "connecting";
  private ws: SocketLike | null = null;
  private ready = false;
  private opened = false;
  private closedSeen = false;
  private confirmId: string | null = null;
  private cancelConfirm: (() => void) | null = null;
  private cancelStop: (() => void) | null = null;
  private escOn = false;
  private readonly rules = new HotkeyRules();
  /** Each session's number: whatever answers for an older one is dropped. */
  private seq = 0;

  constructor(private readonly d: DeskDeps) {}

  get running(): boolean {
    return this.phase !== "idle";
  }

  /** The hotkey, `--livedesk`, Settings' button: start, interrupt, or (twice) stop. */
  press(): void {
    const a = this.rules.press(this.d.now(), this.running);
    this.d.log(`livedesk: press: ${a}`);
    if (a === "start") void this.start();
    else if (a === "interrupt") this.interrupt();
    else this.stop();
  }

  /** The tray's item: start when idle, stop when running (no double press there). */
  toggle(): void {
    if (this.running) this.stop();
    else void this.start();
  }

  async start(): Promise<void> {
    if (this.running) return;
    const sp = this.d.space();
    if (!sp) return this.notice(this.d.say("liveDeskNoSpace"));
    if (!sp.local) return this.notice(this.d.say("liveDeskRemote", { space: sp.name }));
    if (sp.status === "signin") return this.notice(this.d.say("liveDeskSignIn", { space: sp.name }));
    if (sp.status === "unpaired") return this.notice(this.d.say("unpairedFirst", { space: sp.name }));
    if (sp.status !== "ready") return this.notice(this.d.say("liveDeskOffline", { space: sp.name }));
    const seq = ++this.seq;
    this.phase = "checking";
    this.state = "connecting";
    this.ready = this.opened = this.closedSeen = false;
    this.d.changed?.();
    this.d.overlay.open();
    this.d.overlay.push({ type: "reset" });
    this.d.overlay.push({ type: "notice", text: this.d.say("liveDeskStarting", { space: sp.name }), tone: "info" });
    let on: ReturnType<typeof parseStatus>;
    try {
      on = parseStatus(await this.d.status(sp.id));
    } catch (e) {
      if (seq !== this.seq) return;
      const err = e instanceof SpaceError ? e : null;
      this.d.log(`livedesk: status: ${(e as Error).message}`);
      return this.finish(
        err?.kind === "signin" ? this.d.say("liveDeskSignIn", { space: sp.name }) : err?.kind === "unpaired" ? this.d.say("unpairedFirst", { space: sp.name }) : err?.kind === "http" && err.status === 404 ? this.d.say("liveDeskMissing", { space: sp.name }) : this.d.say("liveDeskOffline", { space: sp.name }),
      );
    }
    if (seq !== this.seq) return;
    if (!on.on) return this.finish(this.d.say("liveDeskOff", { space: sp.name }));
    // On, but the Server already knows a session cannot open (no realtime model, no capture): its words.
    if (on.reason) return this.finish(this.d.say("liveDeskOffReason", { space: sp.name, reason: on.reason }));
    this.phase = "connecting";
    this.connect(sp, seq);
  }

  private connect(sp: DeskSpace, seq: number): void {
    const ws = this.d.openSocket(sp.id);
    this.ws = ws;
    ws.binaryType = "arraybuffer";
    ws.onopen = () => {
      if (seq !== this.seq) return;
      this.opened = true;
      const language = this.d.language();
      this.send({ type: "start", ...(language ? { language } : {}) });
      this.d.mic.start({
        open: () => {},
        audio: (pcm) => {
          // Before `ready` the Server has no model to hear it: dropped, not held.
          if (seq === this.seq && this.ready && this.ws) this.ws.send(pcm);
        },
        fail: (kind, detail) => {
          if (seq !== this.seq) return;
          this.d.log(`livedesk: microphone ${kind}: ${detail}`);
          this.send({ type: "stop" });
          this.finish(kind === "denied" ? this.d.say("liveDeskMicDenied") : kind === "missing" ? this.d.say("liveDeskMicMissing") : this.d.say("liveDeskMicFailed", { detail }));
        },
      });
    };
    ws.onmessage = (ev) => {
      if (seq !== this.seq) return;
      const data = ev.data;
      if (typeof data === "string") {
        const m = parseServerMessage(data);
        if (m) this.handle(m);
        else this.d.log(`livedesk: skipped a message: ${data.slice(0, 120)}`);
      } else if (data instanceof ArrayBuffer) this.d.overlay.speaker(new Uint8Array(data));
      else if (ArrayBuffer.isView(data)) this.d.overlay.speaker(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    };
    ws.onerror = (ev) => {
      if (seq !== this.seq) return;
      this.d.log(`livedesk: socket error: ${ev instanceof Error ? ev.message : "the socket failed"}`);
      if (!this.opened) this.finish(this.d.say("liveDeskConnectFailed", { space: sp.name }));
    };
    ws.onclose = (ev) => {
      if (seq !== this.seq) return;
      this.d.log(`livedesk: socket closed ${ev.code ?? ""} ${ev.reason ?? ""}`);
      if (this.closedSeen || this.phase === "stopping") return this.finish();
      this.finish(this.opened ? this.d.say("liveDeskLost") : this.d.say("liveDeskConnectFailed", { space: sp.name }));
    };
  }

  /** A message of the Server: what the session does with it, then the overlay draws it. */
  private handle(m: ServerMessage): void {
    switch (m.type) {
      case "ready":
        this.ready = true;
        if (this.phase === "connecting") this.phase = "running";
        this.d.overlay.place(m.screen, m.display);
        break;
      case "state":
        this.state = m.state;
        // Not a sign the question was answered: the confirm itself runs in the serial lane, so the state
        // is `acting` while it waits (and turns so again after a pause); `confirm.done` says.
        this.setEsc(m.state === "acting");
        break;
      case "action":
        // An action after a question: it was answered (aloud) or given up on.
        if (m.phase === "start") this.clearConfirm();
        break;
      case "confirm.done":
        // Settled on the Server (answered aloud, here, the timeout, an interrupt): the keys go with the card.
        if (this.confirmId === m.id) this.clearConfirm();
        break;
      case "confirm": {
        this.clearConfirm();
        const id = m.id;
        this.confirmId = id;
        this.d.keys.confirm(true);
        this.cancelConfirm = this.d.after(CONFIRM_MS, () => {
          if (this.confirmId === id) this.clearConfirm();
        });
        break;
      }
      case "closed":
        this.closedSeen = true;
        this.d.overlay.push(m);
        return this.finish(undefined, true);
      default:
        break;
    }
    this.d.overlay.push(m);
  }

  /** Stop what is being said and done; the session stays (the hotkey, Esc). */
  interrupt(): void {
    if (!this.ws || !this.opened) return;
    this.send({ type: "interrupt" });
    // The speaker is emptied at once, not when the Server's `flush` comes back.
    this.d.overlay.push({ type: "flush" });
    if (this.confirmId) {
      this.clearConfirm();
      this.d.overlay.push({ type: "confirm.answered" });
    }
  }

  /** Esc, registered only while acting. */
  escape(): void {
    if (this.state === "acting") this.interrupt();
  }

  /** The person answered the confirm card with its keys. */
  answer(allow: boolean): void {
    const id = this.confirmId;
    if (!id) return;
    this.send({ type: "confirm", id, allow });
    this.clearConfirm();
    this.d.overlay.push({ type: "confirm.answered" });
  }

  stop(): void {
    if (this.phase === "idle" || this.phase === "stopping") return;
    if (this.phase === "checking" || !this.opened) return this.finish();
    this.phase = "stopping";
    this.d.mic.stop();
    this.setEsc(false);
    this.clearConfirm();
    this.d.overlay.push({ type: "flush" });
    this.send({ type: "stop" });
    const seq = this.seq;
    this.cancelStop = this.d.after(STOP_WAIT_MS, () => {
      if (seq === this.seq && this.phase === "stopping") this.finish();
    });
  }

  private send(m: ClientMessage): void {
    try {
      this.ws?.send(clientMessage(m));
    } catch (e) {
      this.d.log(`livedesk: send: ${(e as Error).message}`);
    }
  }

  private setEsc(on: boolean): void {
    if (on === this.escOn) return;
    this.escOn = on;
    this.d.keys.esc(on);
  }

  private clearConfirm(): void {
    this.cancelConfirm?.();
    this.cancelConfirm = null;
    if (this.confirmId) this.d.keys.confirm(false);
    this.confirmId = null;
  }

  /** A word in the overlay while nothing runs, which then hides. */
  private notice(text: string): void {
    this.d.log(`livedesk: ${text}`);
    this.d.overlay.open();
    this.d.overlay.push({ type: "idle" });
    this.d.overlay.push({ type: "notice", text, tone: "warn" });
    this.d.overlay.hide(NOTICE_MS);
  }

  /** The end, whatever the cause: everything let go; the overlay says why (or the Server's `closed` already did) and hides. */
  private finish(why?: string, closedShown = false): void {
    if (this.phase === "idle") return;
    const opened = this.opened;
    this.seq++;
    this.phase = "idle";
    this.state = "ended";
    this.ready = false;
    this.d.mic.stop();
    this.setEsc(false);
    this.clearConfirm();
    this.cancelStop?.();
    this.cancelStop = null;
    this.rules.reset();
    const ws = this.ws;
    this.ws = null;
    if (ws)
      try {
        ws.close(1000);
      } catch {}
    // A session that never opened ends as if none had run: the reason alone, no "ended" pill.
    if (!closedShown) this.d.overlay.push(opened ? { type: "closed", reason: "" } : { type: "idle" });
    if (why) this.d.overlay.push({ type: "notice", text: why, tone: "warn" });
    this.d.overlay.hide(why ? NOTICE_MS : END_SHOWN_MS);
    this.d.changed?.();
  }
}
