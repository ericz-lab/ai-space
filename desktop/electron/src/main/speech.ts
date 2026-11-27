/**
 * Speech for the capsule, in the main process (the bearer never reaches a page). The capsule's page
 * records and sends 100 ms PCM frames over IPC; this owns the socket to the Space:
 *
 *   GET  /api/voice              { transcribe }: can this Space turn speech into text at all
 *   WS   /api/voice/realtime     the live protocol (live-protocol.ts), tag voice-input
 *   POST /api/voice/transcribe   the fallback: the whole recording as one WAV clip
 *
 * Every frame is also kept (90 s at most, 2.9 MB), so when the live session does not end properly
 * the clip still has everything that was said. No Electron here: the socket is injected.
 */
import { FRAME_BYTES, wavFromPcm16 } from "../shared/audio.ts";
import type { Problem, Result } from "../shared/types.ts";
import { fallbackDecision, initialLive, liveStep, liveText, type LiveInput, type LivePhase, type LiveState } from "./live-protocol.ts";
import type { SpaceClient } from "./space-client.ts";

export const LIVE_PATH = "/api/voice/realtime";
/** How long, after the person finished, the live route may take to hand over its last words. */
export const FINISH_WAIT_MS = 12_000;
/** 90 s of 16 kHz PCM16: the session ends itself at 90 s; anything past it is not kept. */
export const MAX_AUDIO_BYTES = 90 * 32_000;

/** The part of a WebSocket the session uses (the platform's `WebSocket`, or a test's stand-in). */
export type SocketLike = {
  binaryType?: string;
  send(data: string | Uint8Array): void;
  close(code?: number): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
};
export type SocketFactory = (url: string, headers: Record<string, string>) => SocketLike;

/** The platform's WebSocket (Node's, in Electron's main process), with the headers it allows. */
export const platformSocket: SocketFactory = (url, headers) => {
  const WS = (globalThis as { WebSocket?: new (url: string, init?: unknown) => SocketLike }).WebSocket;
  if (!WS) throw new Error("no WebSocket in this runtime");
  const ws = new WS(url, { headers });
  ws.binaryType = "arraybuffer";
  return ws;
};

export type VoiceStatus = { transcribe: boolean } | { problem: Problem };

/** `GET /api/voice`. A Space without the route (404) cannot transcribe. */
export async function voiceStatus(client: SpaceClient): Promise<VoiceStatus> {
  const r = await client.json<{ transcribe?: unknown }>("GET", "/api/voice", undefined, { timeoutMs: 5_000 });
  if (!r.ok) return r.problem.kind === "gone" ? { transcribe: false } : { problem: r.problem };
  return { transcribe: r.data.transcribe === true };
}

export type Heard = { text: string; via: "live" | "clip" };
export type SpeechEvents = {
  /** The words so far (committed, then the draft that may still change). */
  onText?: (committed: string, tentative: string) => void;
  onPhase?: (phase: LivePhase, loading: boolean) => void;
};

/** One spoken thing: from the first frame to the text. */
export class SpeechSession {
  private live: LiveState;
  private socket: SocketLike | null = null;
  private readonly audio: Uint8Array[] = [];
  private audioBytes = 0;
  private settle: (() => void) | null = null;
  private finished = false;

  constructor(
    private readonly client: SpaceClient,
    private readonly language: string,
    private readonly socketFactory: SocketFactory,
    private readonly events: SpeechEvents = {},
    private readonly finishWaitMs = FINISH_WAIT_MS,
  ) {
    this.live = initialLive(language);
  }

  get phase(): LivePhase {
    return this.live.phase;
  }
  get recordedBytes(): number {
    return this.audioBytes;
  }

  /** Open the live socket. Frames sent meanwhile are held and go first once the provider is ready. */
  async start(): Promise<void> {
    let target: { url: string; headers: Record<string, string> };
    try {
      target = await this.client.socketTarget(LIVE_PATH);
      if (this.live.phase !== "connecting") return; // cancelled meanwhile
      this.socket = this.socketFactory(target.url, target.headers);
    } catch (e) {
      this.feed({ kind: "socket-error", message: (e as Error).message ?? String(e) });
      return;
    }
    const ws = this.socket;
    ws.onopen = () => this.feed({ kind: "open" });
    ws.onmessage = (ev) => {
      if (typeof ev.data === "string") this.feed({ kind: "message", data: ev.data });
    };
    ws.onerror = () => this.feed({ kind: "socket-error", message: "the connection to the Space failed" });
    ws.onclose = (ev) => this.feed({ kind: "closed", ...(ev.code !== undefined ? { code: ev.code } : {}), ...(ev.reason ? { reason: ev.reason } : {}) });
  }

  /** One frame from the microphone (≤ 3,200 bytes of 16 kHz PCM16). */
  frame(data: Uint8Array): void {
    if (this.finished || data.length === 0 || data.length > FRAME_BYTES) return;
    if (this.audioBytes + data.length > MAX_AUDIO_BYTES) return;
    this.audio.push(data);
    this.audioBytes += data.length;
    this.feed({ kind: "frame", data });
  }

  /** The person finished: the live route's words, or the clip's when the live route did not make it. */
  async finish(): Promise<Result<Heard>> {
    this.finished = true;
    this.feed({ kind: "stop" });
    if (!this.over()) {
      await new Promise<void>((res) => {
        const t = setTimeout(res, this.finishWaitMs);
        this.settle = () => {
          clearTimeout(t);
          res();
        };
      });
      this.settle = null;
    }
    if (!this.over()) this.feed({ kind: "cancel" });
    const choice = fallbackDecision(this.live, this.audioBytes);
    if (choice === "live") {
      const { committed, tentative } = liveText(this.live);
      return { ok: true, data: { text: [committed, tentative].filter(Boolean).join(""), via: "live" } };
    }
    if (choice === "none") return { ok: true, data: { text: "", via: "live" } };
    return this.clip();
  }

  cancel(): void {
    this.finished = true;
    this.feed({ kind: "cancel" });
    this.settle?.();
  }

  /** `POST /api/voice/transcribe` with everything recorded, as one WAV. */
  private async clip(): Promise<Result<Heard>> {
    const form = new FormData();
    form.append("file", new Blob([wavFromPcm16(this.audio) as BlobPart], { type: "audio/wav" }), "voice.wav");
    form.append("language", this.language);
    const r = await this.client.form<{ text?: unknown }>("/api/voice/transcribe", form, { timeoutMs: 60_000 });
    if (!r.ok) return r;
    return { ok: true, data: { text: typeof r.data.text === "string" ? r.data.text.trim() : "", via: "clip" } };
  }

  private over(): boolean {
    return this.live.phase === "done" || this.live.phase === "failed" || this.live.phase === "cancelled";
  }

  private feed(input: LiveInput): void {
    const before = this.live;
    const step = liveStep(before, input);
    this.live = step.state;
    for (const m of step.send) {
      try {
        this.socket?.send(m);
      } catch {
        // A send on a socket that just closed: its close event says what happened.
      }
    }
    if (step.close) {
      const ws = this.socket;
      this.socket = null;
      if (ws) {
        ws.onclose = null;
        ws.onerror = null;
        ws.onmessage = null;
        try {
          ws.close(1000);
        } catch {
          // already closed
        }
      }
    }
    if (step.state.segments !== before.segments) {
      const { committed, tentative } = liveText(step.state);
      this.events.onText?.(committed, tentative);
    }
    if (step.state.phase !== before.phase || step.state.loading !== before.loading) this.events.onPhase?.(step.state.phase, step.state.loading);
    if (this.over()) this.settle?.();
  }
}
