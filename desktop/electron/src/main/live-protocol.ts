/**
 * The client side of the Space's live speech protocol, version 1 (docs/speech.md#live-protocol),
 * as a pure reducer: what arrives (the socket opening, the server's messages, audio, stop, cancel,
 * the close) and what to send in answer. The socket code (speech.ts) only carries the effects out.
 *
 *   → {"type":"start","format":"pcm_s16le","sample_rate":16000,"channels":1,"language":"zh"}
 *   ← loading … ready        audio recorded before `ready` is held and sent first, in order
 *   → binary frames (≤ 3,200 bytes)
 *   ← partial / final {segment_id, text}   a partial replaces its segment's draft, a final commits it
 *   → stop  ← … finals, done (then the close)          → cancel abandons it
 *   ← error {code, message} (then the close)
 *
 * No Electron, no socket here.
 */
import { FRAME_BYTES, SPEECH_RATE } from "../shared/audio.ts";

/** At most 90 s of 100 ms frames held before `ready` (the session stops itself at 90 s anyway). */
export const MAX_PENDING_FRAMES = 900;

export type LivePhase =
  /** The socket is being opened. */
  | "connecting"
  /** `start` sent; the provider is loading its model or has not answered yet. */
  | "starting"
  /** `ready`: frames go straight out. */
  | "ready"
  /** `stop` sent: waiting for the last finals and `done`. */
  | "stopping"
  | "done"
  | "cancelled"
  | "failed";

export type Segment = { id: number; text: string; final: boolean };

export type LiveState = {
  phase: LivePhase;
  language: string;
  /** Frames recorded before `ready`, oldest first. */
  pending: Uint8Array[];
  /** The person asked to stop before `ready`: stop once the held frames are out. */
  stopAsked: boolean;
  segments: Segment[];
  /** The provider's first `loading` was seen (the capsule may say "getting ready"). */
  loading: boolean;
  error?: { code: string; message: string };
  /** Bytes of audio sent to the socket (the ledger's seconds, for the log). */
  sentBytes: number;
};

export type LiveInput =
  | { kind: "open" }
  | { kind: "message"; data: string }
  | { kind: "frame"; data: Uint8Array }
  | { kind: "stop" }
  | { kind: "cancel" }
  | { kind: "closed"; code?: number; reason?: string }
  | { kind: "socket-error"; message: string };

export type LiveSend = string | Uint8Array;
export type LiveStep = { state: LiveState; send: LiveSend[]; close?: boolean };

export function initialLive(language: string): LiveState {
  return { phase: "connecting", language, pending: [], stopAsked: false, segments: [], loading: false, sentBytes: 0 };
}

export const startMessage = (language: string) => JSON.stringify({ type: "start", format: "pcm_s16le", sample_rate: SPEECH_RATE, channels: 1, language });

const over = (p: LivePhase) => p === "done" || p === "cancelled" || p === "failed";

function upsert(segments: Segment[], id: number, text: string, final: boolean): Segment[] {
  const i = segments.findIndex((s) => s.id === id);
  if (i < 0) return [...segments, { id, text, final }];
  // A committed segment stays as it was committed ("commits it once").
  if (segments[i]!.final) return segments;
  const next = segments.slice();
  next[i] = { id, text, final };
  return next;
}

export function liveStep(s: LiveState, input: LiveInput): LiveStep {
  if (over(s.phase)) return { state: s, send: [] };
  switch (input.kind) {
    case "open":
      if (s.phase !== "connecting") return { state: s, send: [] };
      return { state: { ...s, phase: "starting" }, send: [startMessage(s.language)] };

    case "frame": {
      if (input.data.length === 0 || input.data.length > FRAME_BYTES) return { state: s, send: [] };
      if (s.phase === "ready") return { state: { ...s, sentBytes: s.sentBytes + input.data.length }, send: [input.data] };
      if (s.phase === "connecting" || s.phase === "starting") {
        if (s.stopAsked || s.pending.length >= MAX_PENDING_FRAMES) return { state: s, send: [] };
        return { state: { ...s, pending: [...s.pending, input.data] }, send: [] };
      }
      return { state: s, send: [] };
    }

    case "stop":
      if (s.phase === "ready") return { state: { ...s, phase: "stopping" }, send: [JSON.stringify({ type: "stop" })] };
      return { state: { ...s, stopAsked: true }, send: [] };

    case "cancel":
      return { state: { ...s, phase: "cancelled", pending: [] }, send: s.phase === "connecting" ? [] : [JSON.stringify({ type: "cancel" })], close: true };

    case "closed":
      if (s.phase === "stopping" && s.segments.length > 0 && s.segments.every((x) => x.final)) return { state: { ...s, phase: "done" }, send: [] };
      return { state: { ...s, phase: "failed", error: s.error ?? { code: "closed", message: input.reason || `the connection closed${input.code ? ` (${input.code})` : ""}` } }, send: [] };

    case "socket-error":
      return { state: { ...s, phase: "failed", error: { code: "socket", message: input.message } }, send: [], close: true };

    case "message": {
      let msg: { type?: unknown; segment_id?: unknown; text?: unknown; code?: unknown; message?: unknown };
      try {
        msg = JSON.parse(input.data) as typeof msg;
      } catch {
        return { state: s, send: [] };
      }
      if (!msg || typeof msg !== "object") return { state: s, send: [] };
      switch (msg.type) {
        case "loading":
          return { state: { ...s, loading: true }, send: [] };
        case "ready": {
          if (s.phase !== "starting") return { state: s, send: [] };
          const send: LiveSend[] = [...s.pending];
          const sentBytes = s.sentBytes + s.pending.reduce((n, f) => n + f.length, 0);
          if (s.stopAsked) send.push(JSON.stringify({ type: "stop" }));
          return { state: { ...s, phase: s.stopAsked ? "stopping" : "ready", pending: [], sentBytes }, send };
        }
        case "partial":
        case "final": {
          const id = typeof msg.segment_id === "number" ? msg.segment_id : 0;
          const text = typeof msg.text === "string" ? msg.text : "";
          return { state: { ...s, segments: upsert(s.segments, id, text, msg.type === "final") }, send: [] };
        }
        case "done":
          return { state: { ...s, phase: "done", segments: s.segments.map((x) => ({ ...x, final: true })) }, send: [], close: true };
        case "error":
          return {
            state: { ...s, phase: "failed", error: { code: typeof msg.code === "string" ? msg.code : "error", message: typeof msg.message === "string" ? msg.message : "" } },
            send: [],
            close: true,
          };
        default:
          return { state: s, send: [] };
      }
    }
  }
}

/** The words so far: committed segments, then the drafts, in the order the segments began. */
export function liveText(s: Pick<LiveState, "segments">): { committed: string; tentative: string } {
  let committed = "";
  let tentative = "";
  for (const seg of s.segments) {
    if (seg.final && !tentative) committed = joinText(committed, seg.text);
    else tentative = joinText(tentative, seg.text);
  }
  return { committed, tentative };
}

/** Two pieces of recognised text: Chinese runs together, other scripts get one space. */
export function joinText(a: string, b: string): string {
  const x = a.trim();
  const y = b.trim();
  if (!x) return y;
  if (!y) return x;
  const cjk = /[　-鿿＀-￯]/;
  return cjk.test(x.at(-1)!) || cjk.test(y[0]!) ? x + y : `${x} ${y}`;
}

export type FallbackChoice = "live" | "clip" | "none";

/**
 * After the person finished: keep what the live route heard, or send the recording as one clip to
 * `POST /api/voice/transcribe`. The clip is the answer whenever the live session did not end
 * properly (the route was refused, the provider failed, the socket dropped), because only the clip
 * covers everything that was said. Nothing recorded: nothing to send.
 */
export function fallbackDecision(s: Pick<LiveState, "phase">, audioBytes: number): FallbackChoice {
  if (s.phase === "done") return "live";
  return audioBytes > 0 ? "clip" : "none";
}
