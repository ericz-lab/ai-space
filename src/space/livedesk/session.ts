import { boolean, decode, object, oneOf, optional, refine, string, tagged, text } from "../decode.ts";
import {
  type Box,
  type CallKey,
  callKey,
  compare,
  decodeGray,
  EVIDENCE,
  EVIDENCE_FAILS_MAX,
  EVIDENCE_NOISE_PROBE,
  EVIDENCE_POLL_MS,
  EVIDENCE_SNAP_CAP_MS,
  EVIDENCE_WIDTH,
  EVIDENCE_WINDOW_WIDTH,
  EvidenceError,
  type Gray,
  hiddenNote,
  LATE_NOTE,
  noiseMask,
  PROVED_NOTE,
  pointerBox,
  provedByTool,
  REPEAT_LOOKBACK,
  REPEAT_RESULT,
  SCREEN_CHANGED,
  SCREEN_UNCHANGED,
  SETTLE_TABLE,
  SKIPPED_RESULT,
  sameCall,
  settleKindOf,
  shareWords,
  isScrollCall,
  unchangedNote,
  unionMask,
  WHERE_WORDS,
} from "./evidence.ts";
import { OPERATOR_SHOT_WIDTH } from "./config.ts";
import { OperatorRun, type OperatorShot, type OperatorStep, taskRelation, taskText } from "./operator.ts";
import { livedeskPrompt, operatorPrompt } from "./prompt.ts";
import { ActionQueue, type CancelReason, type Job, type Outcome } from "./queue.ts";
import { redact, SessionTrace, TRACE_TYPED_CHARS, type TraceSink, traceResult } from "./trace.ts";
import type { ActionEvent, AxSnapshot, ClickRung, ClientMessage, DeskHost, DeskInput, Effect, FrontApp, InputMode, OpenedApp, OperateKept, OperatorModel, OperatorReport, RealtimeAdapter, RealtimeEvent, RealtimeSession, Scheduling, ServerMessage, SessionState, TargetWindow, TokenCounts, Tool, ToolCall, ToolContext } from "./types.ts";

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
  usage?: TokenCounts;
};

export type SessionOptions = {
  id: string;
  socket: ClientSocket;
  model: string;
  adapter: RealtimeAdapter;
  openHost: () => Promise<LiveHost>;
  tools: Tool[];
  /** `foreground`: the person allowed taking their pointer when the background cannot do a step (SPACE_LIVEDESK_FOREGROUND), for the prompt. */
  config: { idleMs: number; maxMs: number; viewOnly: boolean; foreground?: boolean; /** The brief front (docs/livedesk.md#brief-front); default on. */ briefFront?: boolean };
  clock?: Clock;
  record?: (row: SessionRow) => void;
  log?: (line: string) => void;
  /** Told once, after the session closed both sides. */
  onEnd?: (row: SessionRow) => void;
  /** Where the trace's lines go (`SPACE_LIVEDESK_TRACE`); it is kept in memory either way (`LiveSession.trace`). */
  trace?: TraceSink;
  /** How the sharp screenshot goes up, and how wide; default `SHARP_VIA`, `SHARP_WIDTH`. */
  sharp?: { via?: SharpVia; width?: number };
  /**
   * Whether the screen changed after each action (docs/livedesk.md#did-the-screen-change): on by `EVIDENCE`,
   * `false` turns it off for this session; `decode` reads a picture as luminance (tests give their own).
   */
  evidence?: false | { decode?: (jpeg: Uint8Array, size?: { w: number; h: number }) => Promise<Gray> };
  /**
   * Operator mode (docs/livedesk.md#the-operator): the voice model's `operate` starts a run of the Operator, whose
   * tools these are and whose model `model()` makes for each run (one ledger row per run); its steps run through
   * this session's serial lane. Absent: the voice model acts itself (single-model mode).
   */
  operator?: { tools: Tool[]; model: () => OperatorModel; limits?: ConstructorParameters<typeof OperatorRun>[2]["limits"] };
};

/**
 * A confirm question nobody answered is a no (types.ts `ToolContext.confirm`): after this long with nobody
 * speaking. The count starts again whenever the voice model or the person speaks (the X session of 2026-12-16:
 * the 30 s ran out while the voice was still talking the new text through with the person).
 */
export const CONFIRM_TIMEOUT_MS = 60_000;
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
type Pending = { finish: (allow: boolean, reason: ConfirmReason) => void; /** The silence count starts again (someone spoke). */ rearm: () => void };

/**
 * Words in the person's line, while the Operator's question is open, that take back what it asks: a
 * correction ("不是今天发布", "改一下", "等等", "no, change it"). Such a line answers the question no
 * (docs/livedesk.md#the-operator): the X session of 2026-12-16 posted a text the person had just rejected.
 */
const OBJECTION = /不是|不对|不要|不行|别|停|改|换|错|等等|等一下|先不|算了|重新|\b(no|not|don'?t|wait|change|edit|instead|wrong|stop|rather|hold on)\b/i;
export function spokenObjection(line: string): boolean {
  return OBJECTION.test(line.normalize("NFKC"));
}

/** A line that asks something: it ends with a question mark, or a Chinese question particle before its last punctuation. */
const asks = (line: string) => /[?？]\s*$|[吗呢么][\s\p{P}]*$/u.test(line.trim());

/** The quoted parts of a line (“…”, "…", 「…」), the longest first. */
function quotes(line: string): string[] {
  return [...line.matchAll(/["“”「『]([^"“”」』]{2,})["“”」』]/g)].map((m) => m[1] ?? "").sort((a, b) => b.length - a.length);
}
/** Text as quotes are compared: compatibility forms, punctuation, white space and case aside. */
const quoteNorm = (t: string) => t.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");

/** The text a task or a correction quotes (operator.ts `taskText`): the text to type is what matters, not the wording around it. */
const textOf = taskText;
/** Two quoted texts are the same one: alike as `quoteNorm` compares, or one a quote cut short with an ellipsis of the other. */
function sameText(a: string, b: string): boolean {
  const cut = (t: string) => /(…|\.\.\.)\s*$/.test(t);
  const na = quoteNorm(a);
  const nb = quoteNorm(b);
  if (na === nb) return true;
  if (cut(a) && na && nb.startsWith(na)) return true;
  return cut(b) && !!nb && na.startsWith(nb);
}
/** A tool's answer held until its batch's screenshot went up (`wantScreenshot`). */
type HeldResult = { ref: Pick<ToolCall, "id" | "name">; result: unknown; scheduling: Scheduling; gen: number; /** It said "no visible change": the sharp screenshot is checked once more before it goes. */ late?: { ev: CallEvidence; run?: LedgerRun } };
/** What the evidence of one call found (docs/livedesk.md#did-the-screen-change). */
type CallEvidence = {
  changed: boolean;
  where?: "around" | "elsewhere";
  /** The app the input went to is behind the one in front: a change there may not show. */
  hidden?: string;
  /** The tool showed its own effect (`provedByTool`). */
  proved: boolean;
  /** No visible change, the target in front, not proved, a screen effect: the guards act on it. */
  conclusive: boolean;
  limitMs: number;
  before: Gray;
  mask?: Uint8Array;
  at?: { x: number; y: number };
  ignore?: Box[];
  /** A scroll: judged by `SCROLL_REGION_MIN_PX` around its point. */
  scroll?: boolean;
  /** The changed pixels' share of the picture. */
  share?: number;
  /** The pictures were of this window alone (docs/livedesk.md#windows-as-targets), not of the screen. */
  window?: number;
};
/** What a running call did through its host, for the evidence. */
type Seen = { acted: boolean; at?: { x: number; y: number }; pointer: boolean; realPointer?: { x: number; y: number }; typedTo: Set<number>; refs: string[]; lastKey: boolean };
/**
 * A sharp screenshot on its way to the model, with the results it carries: being taken (no `jpeg` yet),
 * waiting for the model to be quiet, or `failed` (the results then go with a note).
 */
type Shot = {
  line: string;
  gen: number;
  results: HeldResult[];
  jpeg?: Uint8Array;
  failed?: string;
  /** When it was asked for, when the picture came (the quiet cap counts from there). */
  askedAt: number;
  readyAt?: number;
  /** The settle, the screenshot's timeout or the quiet cap. */
  timer?: unknown;
  /** The wait for quiet was traced. */
  waitTraced?: boolean;
};
/** What the overlay last showed of a running call, to close its card when the tool did not. */
type Shown = { id: string; label: string; kind: ActionEvent["kind"]; phase: ActionEvent["phase"]; at?: ActionEvent["at"]; box?: ActionEvent["box"] };

/**
 * A confirm answered aloud (docs/livedesk.md#interrupts-and-safety): the person's whole final line, after
 * trimming punctuation and case, is one of these. Anything else ("yes, but first…", "what?") leaves the
 * question open for the card's keys, a clearer answer, or the timeout (60 s of silence). Small on purpose: a wrong yes
 * is worse than a question left open.
 */
const SPOKEN_YES = new Set([
  "yes", "yeah", "yep", "yup", "sure", "ok", "okay", "go ahead", "do it", "yes please", "yes do it", "confirm", "confirmed", "correct",
  // The question's own verb said back (the voice session of 2026-12-16: "删除" to "Delete this post?" was heard as a new request).
  "delete", "delete it", "yes delete it", "post", "post it", "send", "send it", "publish", "publish it", "submit", "remove it",
  "是", "是的", "好", "好的", "好吧", "可以", "行", "对", "对的", "嗯", "确认", "确定", "没问题", "没错",
  "删", "删除", "删吧", "删掉", "删了吧", "发", "发吧", "发送", "发布", "发出去", "提交",
]);
const SPOKEN_NO = new Set(["no", "nope", "nah", "no thanks", "don't", "do not", "dont", "cancel", "stop", "wait", "不", "不要", "不用", "不行", "不可以", "别", "取消", "停", "算了", "不要不要", "先别", "别发", "别删", "不发", "不删"]);

/** The person's whole final line, said while the Operator works and no question is open, that stops it at once. */
const SPOKEN_STOP = new Set(["stop", "stop it", "stop that", "stop now", "cancel", "cancel it", "停", "停下", "停止", "停一下", "别动", "取消", "算了", "不要了"]);

export function spokenStop(line: string): boolean {
  return SPOKEN_STOP.has(line.toLowerCase().replace(/[\p{P}\p{S}]+/gu, " ").replace(/\s+/g, " ").trim());
}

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
 * How the sharp screenshot reaches the model:
 *
 * - `video`: as one full-size frame of the realtime video stream (`sendFrame`), right before the held
 *   results. Realtime input never cuts the model off, so it needs no wait for quiet, and it opens no client
 *   turn. Google's reference says a `clientContent` turn with `turnComplete: false` makes the server "await
 *   additional messages before starting generation", which is a likely reason the `when_idle` results after
 *   it did not make the model go on for 18 to 35 s in the run of 2026-12-15. The model read a flight number
 *   off such frames at 1280 px. The cost: realtime input is not ordered against the tool response, so the
 *   frame may be read a moment after the result (each result says the frame was sent).
 * - `turn`: as a client turn with a line of text (`sendImage`), after the model has been quiet (`QUIET_MS`,
 *   at most `QUIET_CAP_MS`). Ordered before the results, but it cuts the model's speech and leaves a turn open.
 *
 * Switch here to compare the two on the real model.
 */
export type SharpVia = "video" | "turn";
export const SHARP_VIA: SharpVia = "video";
/**
 * The sharp screenshot's width. A 3456x2234 screen at 1920 px is a JPEG of several hundred kilobytes (base64
 * on the wire), and the model resamples every picture to its own token budget (`mediaResolution`) anyway;
 * at 1280 px menu and button text stays readable (the run read a flight number at that width) and the picture
 * is about half the bytes. The host's JPEG quality is the helper's own (host.ts takes no quality).
 */
export const SHARP_WIDTH = 1280;
/** A screenshot not taken by then lets its held results go, with the "no screenshot" note (host.ts has its own 5 s). */
export const SHOT_TIMEOUT_MS = 3000;
/** The Operator's picture of a target window that exists but cannot be captured, tried again this long (docs/livedesk.md#brief-front). */
export const OPERATOR_SHOT_RETRY = { pollMs: 100, maxMs: 1500 };
/** In `turn` mode a ready screenshot waits for the model to be quiet at most this long, then goes anyway. */
export const QUIET_CAP_MS = 1500;
/**
 * After a batch that acted on the screen, the screenshot waits for the screen to settle (an app launching or
 * coming to the front draws for a while after the last key): until no low-rate frame has come for this long.
 * The host sends a frame only when the picture changed (identical frames never arrive), at most one a second,
 * so "no new frame" is the only sign of a still screen there is.
 */
export const SETTLE_MS = 800;
/** The settle never waits longer than this from the batch's end. */
export const SETTLE_MAX_MS = 1500;
/** The model neither spoke nor called a tool this long after a batch's results went out: it is nudged, once per batch and never twice without a tool call in between. */
export const NUDGE_AFTER_MS = 20_000;
export const NUDGE_LINE = "If the task is done, say so in one sentence; otherwise carry on.";
/**
 * Whether the low-rate frames go up while the model works through a task (docs/livedesk.md#speed). Measured on
 * `gemini-4-live` on 2026-12-16: with a picture that changed every second (a clock; the real screen's frames
 * changed every second too), the time from a result to the model's next call grew with the session, 2.9, 6.3,
 * 9.5, 14 and 28 s; with the same frame resent each second it stayed at 0.9 to 2.4 s (median 1.1 s), thinking
 * tokens alike. So from a tool call until `FRAMES_RESUME_MS` after the last results went out with no call
 * since, they are held back: the sharp screenshot after each action still goes up, the settle still counts
 * them, and the newest held one goes up when they resume. The person speaking or typing resumes them at once.
 * Only a call of a serial tool holds them (a background one, such as `delegate`, lets the conversation go on).
 */
export const FRAMES_WHILE_WORKING: boolean = false;
export const FRAMES_RESUME_MS = 8000;
/**
 * One run per intent (docs/livedesk.md#one-run-per-intent): the realtime model's voice activity detection cuts
 * the person's sentence at a pause, and the first piece already calls `operate`. When the person's microphone
 * carried speech in the last `SPEAKING_RECENT_MS` as the call comes (they went on talking after the cut), its
 * start waits `START_DELAY_MS`; an `operate` for the same app in that time takes its place, so only the last
 * piece's task starts. Otherwise it starts at once. Speech is a microphone chunk whose mean absolute sample is
 * at least `VOICE_LEVEL` (about -35 dBFS; the client's echo cancellation keeps the model's own voice out).
 */
export const START_DELAY_MS = 1500;
export const SPEAKING_RECENT_MS = 1200;
export const VOICE_LEVEL = 600;
/** Held-back session context older than this is dropped instead of riding on a later tool result (`tell`). */
export const CONTEXT_MAX_AGE_MS = 60_000;
/** The model saying the same line again within this is traced as `speech.repeat`. */
export const REPEAT_SPEECH_MS = 20_000;
/** An operate this soon after the person answered the Operator's question is that answer, not a new task. */
const ANSWERED_RECENTLY_MS = 10_000;
/** However the work went (a call withdrawn, a long confirm), held frames resume this long after the last call. */
export const FRAMES_HOLD_MAX_MS = 30_000;
/**
 * The runaway guard: screen actions answer `when_idle`, so each one makes the model go on, and a model
 * stuck in a loop would act on the screen without end. After this many serial tool calls with no word
 * from the person (speech, a typed line, a confirm answer), the next call is not run: its answer tells the
 * model to stop and ask the person how to go on. A real task of many steps then costs the person one word.
 */
export const MAX_UNATTENDED_CALLS = 25;
/**
 * The claim check (docs/livedesk.md#the-claim-check): a spoken turn that ended with nothing changed since the
 * person's request is checked once the model has been quiet this long. The model has been seen to speak one
 * turn ("now I will create the document") and call its next tool seconds later in a turn of its own (4.5 s
 * and 19 s in the run of 2026-12-16), so the check waits a little, and says "if you were about to do it, go
 * on" for the case it still came early.
 */
export const CHECK_AFTER_MS = 4000;
/** The same, after the results of calls the model spoke of in their own turn (`claim.early`): its next call may take that long. */
export const EARLY_CHECK_AFTER_MS = 10_000;
/** What the overlay says when the session checked the model (`check`); the client has its own words. */
export const CHECK_NOTICE = "It ended its turn with nothing changed since your request; it was asked to check.";
/** The same, when things changed but its last action changed nothing visible, was not run or failed. */
export const CHECK_DOUBT_NOTICE = "Its last action showed no effect on the screen; it was asked to check.";

/**
 * One run of a tool in the person's current request: what it did, as the tool itself declared it. `acts`: the
 * tool is one that changes an app (declared `screen`). `screen`: what the evidence saw, when it could tell
 * (docs/livedesk.md#did-the-screen-change); `proved`: the tool showed its own effect (a read-back, `changed`).
 */
export type LedgerRun = { name: string; outcome: "ok" | "failed" | "refused" | "cancelled"; effect: Effect; acts?: boolean; screen?: "changed" | "unchanged"; proved?: boolean };

/**
 * What counts as having done what the person asked: a change in an app, or work handed off. Opening an app, a
 * note on the overlay and reads do not; nor does input after which nothing visible changed, unless the tool
 * proved its effect itself. Input the evidence could not judge counts.
 */
export const isChange = (r: LedgerRun) => r.outcome === "ok" && (r.effect === "work" || (r.effect === "screen" && (r.screen !== "unchanged" || r.proved === true)));

/** The request's last action leaves its effect unproven: it changed nothing visible, was not run, or failed. */
export function doubtOf(runs: LedgerRun[]): { name: string; what: string } | undefined {
  const last = runs.findLast((r) => r.acts);
  if (!last) return undefined;
  if (last.outcome === "refused") return { name: last.name, what: "was not run" };
  if (last.outcome === "failed") return { name: last.name, what: "failed" };
  if (last.outcome === "ok" && last.effect === "screen" && last.screen === "unchanged" && !last.proved) return { name: last.name, what: "changed nothing visible on the screen" };
  return undefined;
}

/** The ledger as words for the model: each run with what it did, at most 12 (the rest counted). */
export function ledgerText(runs: LedgerRun[]): string {
  const what = (r: LedgerRun) => {
    if (r.outcome !== "ok") return r.outcome;
    switch (r.effect) {
      case "none":
        return r.name === "open_app" ? "found it running, launched nothing" : "changed nothing";
      case "opened":
        return "launched the app, changed nothing in it";
      case "overlay":
        return "wrote on the overlay only";
      case "screen":
        return r.screen === "unchanged" ? (r.proved ? "nothing visible changed, but read back as done" : "sent, but nothing visible changed") : "changed the screen";
      case "work":
        return "handed off work";
    }
  };
  const shown = runs.slice(0, 12).map((r) => `${r.name} (${what(r)})`);
  if (runs.length > 12) shown.push(`${runs.length - 12} more`);
  return shown.join(", ");
}

/** The correction sent to the model (`sendText`): facts, not a verdict, so a question the model answered is not harmed. */
export function checkLine(runs: LedgerRun[], o: { early?: boolean } = {}): string {
  return [
    `Check by the session (not the person): since the person's last request nothing in any app was changed. Tools run: ${ledgerText(runs)}; successful changes: none.`,
    ...(o.early ? [EARLY_LINE] : []),
    "If the request needed a change, make it now with the tools, and say it is done only after a tool result shows the change; content that was already there is not your work. If you told the person it is done, first correct yourself in one sentence.",
    "If you were about to do it, go on. If the person only asked a question, or only asked to open an app or to write a note, say nothing more.",
  ].join(" ");
}

const EARLY_LINE = "You spoke in the same turn as your calls, before their results came back: what you said then was not a result.";

/** The correction when things changed, but the request's last action left its effect unproven (`doubtOf`). */
export function doubtLine(runs: LedgerRun[], doubt: { name: string; what: string }, o: { early?: boolean } = {}): string {
  return [
    `Check by the session (not the person): your last action, ${doubt.name}, ${doubt.what}. Tools run: ${ledgerText(runs)}.`,
    ...(o.early ? [EARLY_LINE] : []),
    "It is not done until a tool result or the sharp screenshot shows the change: try another way now (ui_snapshot, then ui_act), or tell the person plainly what is in the way, without guessing at a reason. If you told the person it is done, first correct yourself in one sentence.",
    "If you were about to do it, go on. If the person only asked a question, say nothing more.",
  ].join(" ");
}

/** While the Operator works: the voice model ended a spoken turn, and it may have said "done" (once per run). */
export function operatorBusyLine(o: { task: string; steps: number; current?: string }): string {
  return `Check by the session (not the person): the Operator is still working on "${o.task.slice(0, 200)}" (${o.steps} step${o.steps === 1 ? "" : "s"} so far${o.current ? `, now: ${o.current}` : ""}); nothing is reported done yet. Do not tell the person it is done: its report comes back as the result of operate. If you already said only that it is working, say nothing more.`;
}

/** The Operator's run ended without doing the task (or changed nothing): the voice model is told the report's facts once. */
export function operatorReportLine(r: OperatorReport): string {
  return [
    `Check by the session (not the person): the Operator's report for this request is ${r.outcome}: ${r.summary} Changed on the screen: ${r.changed.length ? r.changed.join("; ") : "nothing"}.`,
    r.outcome === "done" ? "Nothing changed, so it is not done." : "So it is not done.",
    "Tell the person that in one sentence, without guessing at a reason; if you told them it is done, first correct yourself. If you already told them exactly that, say nothing more.",
  ].join(" ");
}

/**
 * The person's current request (`LiveSession.task`): every tool run since, and whether it was checked.
 * `early`: the model spoke in the same turn as acting calls, before their results (a "done" before the
 * fact), so the check is armed again once their results went out. `recent`: the request's last actions,
 * with the screen before each, for the repeat guard.
 */
type Task = { /** Counts the person's requests: `ToolContext.request`. */ seq: number; by: "text" | "speech"; at: number; runs: LedgerRun[]; checked: boolean; early: boolean; /** The early turn's results went out: a call now clears `early`. */ earlyOut?: boolean; recent: { key: CallKey; before: Gray; mask?: Uint8Array }[] };

/** The model's turn so far: it spoke, it called a tool (one that acts), it spoke after the call, results went out after it began. */
/** `spokeBeforeCall`: its speech began before its first call (the announcement the prompt asks for), whenever its audio or transcript ends. */
type Turn = { begun: boolean; spoke: boolean; called: boolean; calledActing: boolean; spokeBeforeCall: boolean; spokeAfterCall: boolean; resultsAfter: boolean };
const freshTurn = (): Turn => ({ begun: false, spoke: false, called: false, calledActing: false, spokeBeforeCall: false, spokeAfterCall: false, resultsAfter: false });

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
  /** How the last question was settled (the Operator ends a run whose question timed out). */
  private lastConfirmEnd: ConfirmReason | undefined;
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
  private usage: TokenCounts | undefined;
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
  private nudgeTimer: unknown;
  /** A nudge went out and no tool was called since: no second one (the run of 2026-12-16 got "done" again and again). */
  private nudgedSinceCall = false;
  /** Low-rate frames are held back while the model works (`FRAMES_WHILE_WORKING`); the newest held one. */
  private holdingFrames = false;
  private heldFrame: Uint8Array | undefined;
  private heldFrames = 0;
  private framesTimer: unknown;

  /** The session's trace (trace.ts): in memory always, in a file when a sink was given. */
  readonly trace: SessionTrace;
  private readonly via: SharpVia;
  private readonly sharpWidth: number;
  /** A serial tool of the batch sent input or acted on an element: the screen may still be changing. */
  private actedInBatch = false;
  /** A serial tool of the batch was answered (not cancelled): the model has something to go on from. */
  private answeredInBatch = false;
  private lastFrameAt = 0;
  /** The model's speech as one span in the trace: its first chunk, chunks, bytes. */
  private audioSpan: { at: number; chunks: number; bytes: number } | undefined;
  private readonly toolStarted = new Map<string, number>();
  /**
   * How each running call touches the screen (`ToolContext.inputMode`), `foreground` until the tool says
   * otherwise; and the serial call running now, whose mode decides whether the person's input pauses it.
   */
  private readonly modes = new Map<string, InputMode>();
  private serialCall: string | undefined;
  /** Per running call: input sent to one app in the background, counted by pid (for the trace; no text). */
  private readonly targeted = new Map<string, Map<number, number>>();
  /** Per running call: the ladder rungs that delivered its input, for the trace (`rungs` on `tool.end`). */
  private readonly rungs = new Map<string, { rung: ClickRung; kind: string; ms?: number }[]>();
  /** App names by pid, as the host named them (openApp, frontmostApp, windowAt), for the trace. */
  private readonly appOfPid = new Map<number, string>();
  /** The person's current request and the ledger of its tool runs (docs/livedesk.md#the-claim-check). */
  private task: Task | undefined;
  private taskSeq = 0;
  /** The request each call was made in: a run counts for that one, also when it ends after a newer one. */
  private readonly taskOf = new Map<string, Task>();
  /** Each running call's effect: the tool's declaration until the run says otherwise (`ToolContext.effect`). */
  private readonly effects = new Map<string, Effect>();
  private turn: Turn = freshTurn();
  private checkTimer: unknown;

  /** The evidence (docs/livedesk.md#did-the-screen-change): how pictures are read, and why it stopped, when it did. */
  private readonly decodePicture: ((jpeg: Uint8Array, size?: { w: number; h: number }) => Promise<Gray>) | undefined;
  private evidenceOff: string | undefined;
  private evidenceFails = 0;
  /** Per call: what the evidence found, what it did through the host. */
  private readonly evid = new Map<string, CallEvidence>();
  private readonly seen = new Map<string, Seen>();
  /** Each call's model batch (one `toolCall` event), and the batch whose rest is skipped: a step of it changed nothing visible. */
  private batchSeq = 0;
  private readonly batchOf = new Map<string, number>();
  private skipBatch: number | undefined;
  /** Calls answered without running: skipped (the step before changed nothing) or a repeat on the same screen. */
  private readonly notRun = new Set<string>();
  /** Snapshot ids to their app, for the app of a `ui_act` ref. */
  private readonly snapshotApp = new Map<string, string>();
  /** Input went out after the last call whose evidence settled: the batch's screenshot still waits for the screen. */
  private actedSinceEvidence = false;
  /** The Operator's run going now (docs/livedesk.md#the-operator), and whether the voice was told it is still going. */
  private operatorRun: OperatorRun | undefined;
  /** The Operator's confirm question open now (docs/livedesk.md#the-operator), and the last one the person answered. */
  private opQuestion: string | undefined;
  /**
   * Which question the voice model put to the person last, while the Operator's is open: false, the Operator's
   * (relayed); true, one of its own since (it asked about a new text it quoted): a plain yes then belongs to
   * that question, not to the Operator's (the X session of 2026-12-16).
   */
  private opOwnQuestion = false;
  private opAnswered: { at: number; allow: boolean; question: string } | undefined;
  private operatorTold = false;
  /** The last run's report, for the voice's claim check. */
  private lastReport: OperatorReport | undefined;
  /** The Operator's steps in the serial lane, by call id: how each one's outcome reaches its run. */
  private readonly opSteps = new Map<string, (s: OperatorStep) => void>();
  /**
   * The request's target window (docs/livedesk.md#windows-as-targets), as the tools set it
   * (`ToolContext.targetWindow`): the Operator's pictures and the evidence are of it alone.
   */
  private reqWindow: { request: number | undefined; w: TargetWindow } | undefined;
  /** When each window was last drawn in front by a brief front (docs/livedesk.md#brief-front): its next picture is current. */
  private readonly drawnAt = new Map<number, number>();
  /** When the Operator's last picture of a window was taken. */
  private opShotAt: number | undefined;
  /** The window the Operator's last picture showed alone: its steps' grid is that window's (`ToolContext.windowGrid`). */
  private opGrid: number | undefined;
  private opSeq = 0;
  /** When the person's microphone last carried speech (`VOICE_LEVEL`). */
  private lastVoiceAt = Number.NEGATIVE_INFINITY;
  /** An `operate` waiting out `START_DELAY_MS` before it starts (the person was still speaking). */
  private pendingStart: { o: OperateArgs; callId: string; signal: AbortSignal; timer: unknown; settle: (r: Promise<OperatorReport | OperateKept>) => void } | undefined;
  /** Runs stopped because a newer one took over: their reports need no words (`OperatorReport.quiet`). */
  private readonly replacedRuns = new WeakSet<OperatorRun>();
  /** When the last Operator report went to the voice, until its first audio after it (`report.spoken`). */
  private reportSentAt: number | undefined;
  /** Session lines held back as context for the next tool result (`tell` silent). */
  private context_: { text: string; why: string; at: number }[] = [];
  /** The model's spoken lines of the last `REPEAT_SPEECH_MS`, normalised (`speech.repeat`). */
  private spoken: { norm: string; at: number }[] = [];
  /** Per running call: the scheduling its result goes with, when the run changed it (`ToolContext.scheduling`). */
  private readonly schedOf = new Map<string, Scheduling>();
  /** The evidence's times per call (`beforeMs`, `settleMs`), for the Operator's step timings. */
  private readonly evidenceMs = new Map<string, { beforeMs: number; settleMs?: number }>();

  constructor(private readonly opts: SessionOptions) {
    this.clock = opts.clock ?? realClock;
    this.log = opts.log ?? (() => {});
    this.trace = new SessionTrace(() => this.clock.now(), opts.trace);
    this.via = opts.sharp?.via ?? SHARP_VIA;
    this.sharpWidth = opts.sharp?.width ?? SHARP_WIDTH;
    this.decodePicture = !EVIDENCE || opts.evidence === false || opts.config.viewOnly ? undefined : (opts.evidence?.decode ?? decodeGray);
    for (const t of opts.tools) this.tools.set(t.decl.name, t);
    this.queue = new ActionQueue({
      run: (job, signal) => {
        this.toolStarted.set(job.call.id, this.clock.now());
        this.modes.set(job.call.id, "foreground");
        this.effects.set(job.call.id, job.tool.effect);
        if (job.tool.lane === "serial") this.serialCall = job.call.id;
        this.trace.add("tool.start", { id: job.call.id, name: job.call.name, lane: job.tool.lane });
        const skip = this.skipped(job);
        if (skip) return Promise.resolve(skip);
        this.seen.set(job.call.id, { acted: false, pointer: false, typedTo: new Set(), refs: [], lastKey: false });
        const ctx = this.context(job, signal);
        if (this.evidenceOn && job.tool.lane === "serial" && (job.tool.effect === "screen" || job.tool.effect === "opened")) return this.runWithEvidence(job, signal, ctx);
        return job.tool.run(job.call.args, ctx);
      },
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
    this.trace.add("client", clientFields(msg));
    if (!this.started) {
      if (msg.type !== "start") return this.refuse("invalid_request", "the first message must be start");
      this.started = true;
      this.trace.restart();
      this.trace.add("start", { language: msg.language ?? "" });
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
        this.newTask("text");
        this.typedChars += msg.text.length;
        this.unattended = 0;
        this.cancelNudge();
        this.releaseFrames();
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
    if (micLevel(pcm) >= VOICE_LEVEL) this.lastVoiceAt = this.clock.now();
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
      // A frame means the picture changed (the host drops identical ones): the settle counts from the last.
      this.lastFrameAt = this.clock.now();
      if (!this.ready || !this.rt) return;
      if (this.holdingFrames) {
        this.heldFrame = jpeg;
        this.heldFrames++;
        return;
      }
      this.rt.sendFrame(jpeg);
      this.trace.frame(jpeg.byteLength);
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
        system: livedeskPrompt({ viewOnly: this.opts.config.viewOnly, language: this.language, tools: [...this.tools.keys()], foreground: this.opts.config.foreground === true, briefFront: this.opts.config.briefFront !== false }),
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
    this.traceModel(e);
    switch (e.type) {
      case "ready":
        return this.log(`model ready: ${e.model}`);
      case "audio":
        this.opts.socket.send(e.pcm);
        this.speaking = true;
        // Nobody answers while the voice is still talking: the question's silence count starts again.
        for (const c of this.confirms.values()) c.rearm();
        this.turn.begun = true;
        this.turn.spoke = true;
        if (!this.turn.called) this.turn.spokeBeforeCall = true;
        else if (!this.turn.resultsAfter) this.turn.spokeAfterCall = true;
        this.cancelCheck();
        this.cancelNudge();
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
          // The person may speak of what is on the screen now.
          this.releaseFrames();
        }
        if (e.role === "assistant" && e.final) this.spoke(e.text);
        if (e.role === "assistant" && e.text) {
          this.turn.begun = true;
          this.turn.spoke = true;
          if (this.turn.called && !this.turn.resultsAfter) this.turn.spokeAfterCall = true;
        }
        // The model speaking, or the person: either way it is not stuck, and not done.
        this.cancelNudge();
        this.cancelCheck();
        for (const c of this.confirms.values()) c.rearm();
        if (e.role === "assistant" && this.opQuestion !== undefined) this.voiceAsked(e.text);
        // The person takes back what the Operator's question asks ("不是今天发布"): its answer is no.
        if (e.role === "user" && e.final && this.opQuestion !== undefined && this.confirms.size && spokenAnswer(e.text) === null && spokenObjection(e.text)) this.objected(e.text);
        // A plain "stop" while the Operator works stops it at once, before the voice model has heard it.
        if (e.role === "user" && e.final && (this.operatorRun || this.pendingStart) && !this.confirms.size && spokenStop(e.text)) this.stopOperator("the person said stop");
        // The person's final line is a new request, unless it answered an open question.
        if (e.role === "user" && e.final && !this.heardAnswer(e.text)) this.newTask("speech");
        this.touch();
        return this.updateState();
      case "toolCall":
        this.touch();
        this.cancelNudge();
        this.cancelCheck();
        this.turn.begun = true;
        this.turn.called = true;
        if (e.calls.some((c) => this.tools.get(c.name)?.effect === "screen")) this.turn.calledActing = true;
        // A call after a turn marked early: the model goes on working, so what it said then is no claim to check.
        if (this.task?.early && this.task.earlyOut) {
          this.task.early = false;
          this.task.earlyOut = false;
          this.trace.add("claim.early.cleared");
        }
        this.nudgedSinceCall = false;
        if (e.calls.some((c) => this.tools.get(c.name)?.lane === "serial")) this.holdFrames();
        this.batchSeq++;
        for (const call of e.calls) {
          this.batchOf.set(call.id, this.batchSeq);
          const tool = this.tools.get(call.name);
          if (!tool) {
            this.task?.runs.push({ name: call.name, outcome: "refused", effect: "none" });
            this.sendResult(call, { error: `there is no tool named ${call.name}` }, "when_idle");
            continue;
          }
          if (tool.lane === "serial" && ++this.unattended > MAX_UNATTENDED_CALLS) {
            this.task?.runs.push({ name: call.name, outcome: "refused", effect: "none" });
            this.log(`${call.name} not run: ${MAX_UNATTENDED_CALLS} actions in a row without the person`);
            this.trace.add("tool.refused", { id: call.id, name: call.name, why: "unattended" });
            this.sendResult(
              call,
              { error: `Not run: you have made ${MAX_UNATTENDED_CALLS} actions in a row without hearing from the person. Stop here, say in a sentence what you have done and where you are, and ask the person how to go on.` },
              "when_idle",
            );
            continue;
          }
          this.callGen.set(call.id, gen);
          if (this.task) this.taskOf.set(call.id, this.task);
          this.queue.enqueue({ call, tool });
        }
        return this.updateState();
      case "toolCancel":
        this.withdrawHeld(e.ids);
        return this.queue.cancel(e.ids);
      case "interrupted":
        this.send({ type: "flush" });
        this.speaking = false;
        this.endAudioSpan("interrupted");
        this.cancelNudge();
        this.cancelCheck();
        this.turn = freshTurn();
        // A question is open: the person speaking over the model is most likely answering it, and nothing
        // acts while it waits (the confirm holds the serial lane), so the question stays for their words.
        // The Operator's steps go on: speaking over the voice is not stopping the task (Esc, the hotkey,
        // "stop" or stop_operating are).
        if (!this.confirms.size) this.clearActions("interrupted", { keepOperator: true });
        return this.updateState();
      case "turnComplete": {
        this.speaking = false;
        this.thinking = false;
        this.endAudioSpan("turnComplete");
        this.flushShots();
        const turn = this.turn;
        this.turn = freshTurn();
        // A spoken turn with no call, after the last results: the model may think it is done.
        if (turn.spoke && !turn.called && !turn.resultsAfter) this.armCheck();
        // It spoke after calls that act, before their results: a "done" before the fact is checked once they went
        // out. Speech that began before the calls is the announcement (its transcript comes after them, 2026-12-16).
        if (turn.calledActing && turn.spokeAfterCall && !turn.spokeBeforeCall && this.task && !this.task.checked && !this.opts.config.viewOnly) {
          this.task.early = true;
          this.trace.add("claim.early");
          // Its results went out while the turn was still under way: the wait starts now.
          if (turn.resultsAfter && !this.queue.serialBusy && !this.heldResults.length) {
            this.task.earlyOut = true;
            this.armCheck(EARLY_CHECK_AFTER_MS);
          }
        }
        return this.updateState();
      }
      case "usage": {
        // Per turn, as the Gemini adapter reports them: summed.
        const u = (this.usage ??= { inputTokens: 0, outputTokens: 0 });
        u.inputTokens += e.inputTokens ?? 0;
        u.outputTokens += e.outputTokens ?? 0;
        if (e.cacheReadTokens) u.cacheReadTokens = (u.cacheReadTokens ?? 0) + e.cacheReadTokens;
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
    const seen = this.seen.get(id);
    const request = this.taskOf.get(id)?.seq;
    const op = this.opSteps.has(id) ? this.operatorRun : undefined;
    const grid = op ? this.opGrid : undefined;
    return {
      ...(request !== undefined ? { request } : {}),
      ...(grid !== undefined ? { windowGrid: grid } : {}),
      ...(op ? { operatorTask: op.task } : {}),
      host: this.gate.wrap(host, signal, {
        acted: () => {
          this.actedInBatch = true;
          this.actedSinceEvidence = true;
          if (seen) seen.acted = true;
        },
        input: (i) => {
          if (!seen) return;
          seen.lastKey = (i.type === "key" || i.type === "text") && i.target !== undefined;
          if (i.type === "pointer" || i.type === "wheel") {
            if (i.target) seen.pointer = true;
            else seen.realPointer = { x: i.x, y: i.y };
          }
        },
        snapshot: (s) => {
          this.snapshotApp.set(s.id, s.app);
          // The host keeps the last four snapshots; a few more names cost nothing.
          if (this.snapshotApp.size > 16) this.snapshotApp.delete(this.snapshotApp.keys().next().value ?? "");
        },
        acting: (ref) => {
          seen?.refs.push(ref);
        },
        opened: (o) => {
          this.appOfPid.set(o.pid, o.app);
          this.trace.add("app.opened", { id, app: o.app, pid: o.pid, launched: o.launched, windows: o.windows });
        },
        named: (pid, app) => {
          this.appOfPid.set(pid, app);
        },
        rung: (r) => {
          const list = this.rungs.get(id) ?? [];
          this.rungs.set(id, list);
          if (list.length < 50) list.push({ rung: r.rung, kind: r.kind, ...(r.ms !== undefined ? { ms: r.ms } : {}) });
          // Keys by a rung go to one app as typed input; anything else is pointer input where its window shows.
          if (seen && r.keys) seen.lastKey = true;
        },
        targeted: (pid) => {
          const byPid = this.targeted.get(id) ?? new Map<number, number>();
          this.targeted.set(id, byPid);
          byPid.set(pid, (byPid.get(pid) ?? 0) + 1);
          // Keys and text by pid may go to an app behind the person's; a click by pid (or by accessibility at a point) only where its window shows.
          if (seen) {
            if (seen.lastKey) seen.typedTo.add(pid);
            else seen.pointer = true;
            seen.lastKey = false;
          }
        },
      }),
      signal,
      show: (a) => {
        if (this.ended || signal.aborted) return;
        if (a.at && seen) seen.at = a.at;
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
      confirm: (question) => {
        // The Operator's question is asked aloud by the voice: it is told the words, the card shows them.
        if (!this.opSteps.has(id)) return this.confirm(question, signal);
        this.relayConfirm(question);
        this.opQuestion = question;
        return this.confirm(question, signal).finally(() => {
          if (this.opQuestion === question) this.opQuestion = undefined;
        });
      },
      confirmEnd: () => this.lastConfirmEnd,
      answerQuestion: (allow) => this.answerOpen(allow, "tool") ?? this.answeredAloud(allow),
      operate: (o) => this.startOperator(o, id, signal),
      stopOperating: (why) => this.stopOperator(why),
      wantScreenshot: () => {
        this.wantShot.add(id);
      },
      log: (line) => this.log(`${job.call.name}: ${line}`),
      inputMode: (mode) => {
        if (this.ended || this.modes.get(id) === mode) return;
        this.modes.set(id, mode);
        this.trace.add("tool.mode", { id, mode });
      },
      effect: (e) => {
        if (!this.ended && this.effects.has(id)) this.effects.set(id, e);
      },
      scheduling: (sch) => {
        if (!this.ended) this.schedOf.set(id, sch);
      },
      front: (f) => {
        if (this.ended) return;
        this.trace.add("front", { id, app: f.app, window: f.window, frontMs: f.frontMs, raiseMs: f.raiseMs, backMs: f.backMs, waitedMs: f.waitedMs, restored: f.restored, desktop: f.desktop, how: f.how, ...(f.why ? { why: f.why } : {}) });
        this.log(`brief front: ${f.app} ${f.frontMs} ms in front (raise ${f.raiseMs} ms, back ${f.backMs} ms)${f.desktop ? ", switched desktops" : ""}${f.restored ? "" : `, NOT put back: ${f.why ?? ""}`}`);
        // Drawn while it was in front: the Operator's next picture of that window is current.
        this.drawnAt.set(f.window, this.clock.now());
        if (f.frontMs || f.raiseMs) this.send({ type: "operator", phase: "front", text: f.app, ms: f.raiseMs + f.frontMs });
      },
      typed: (t) => {
        if (!this.ended) this.trace.add("typed", { id, ...t });
      },
      targetWindow: (w) => {
        if (this.ended) return;
        this.reqWindow = w ? { request, w } : undefined;
        this.trace.add("target.window", { id, ...(w ? { app: w.app, window: w.id } : { cleared: true }) });
      },
    };
  }

  /** The target window of this request (`reqWindow`), if it has one. */
  private windowOf(request: number | undefined): TargetWindow | undefined {
    const r = this.reqWindow;
    return r && r.request === request ? r.w : undefined;
  }

  private toolDone(job: Job, outcome: Outcome): void {
    const { call, tool } = job;
    const shown = this.shown.get(call.id);
    this.shown.delete(call.id);
    const wanted = this.wantShot.delete(call.id);
    const gen = this.callGen.get(call.id);
    this.callGen.delete(call.id);
    const began = this.toolStarted.get(call.id);
    this.toolStarted.delete(call.id);
    const mode = this.modes.get(call.id) ?? "foreground";
    this.modes.delete(call.id);
    if (this.serialCall === call.id) this.serialCall = undefined;
    const targeted = this.targeted.get(call.id);
    this.targeted.delete(call.id);
    const rungs = this.rungs.get(call.id);
    this.rungs.delete(call.id);
    const effect = this.effects.get(call.id) ?? tool.effect;
    this.effects.delete(call.id);
    const task = this.taskOf.get(call.id);
    this.taskOf.delete(call.id);
    const ev = this.evid.get(call.id);
    this.evid.delete(call.id);
    this.seen.delete(call.id);
    this.batchOf.delete(call.id);
    const notRun = this.notRun.delete(call.id);
    const opStep = this.opSteps.get(call.id);
    this.opSteps.delete(call.id);
    const ms = this.evidenceMs.get(call.id);
    this.evidenceMs.delete(call.id);
    const sched = this.schedOf.get(call.id);
    this.schedOf.delete(call.id);
    if (this.ended) {
      opStep?.({ outcome: { kind: "cancelled", reason: "stopped" }, changed: false, toolMs: 0 });
      return;
    }
    // The ledger: a call the model withdrew itself is not a run; a result that says it failed is a failure.
    let run: LedgerRun | undefined;
    if ((task || opStep) && !(outcome.kind === "cancelled" && outcome.reason === "withdrawn")) {
      run = {
        name: call.name,
        outcome: notRun ? "refused" : outcome.kind === "cancelled" ? "cancelled" : outcome.kind === "failed" || saysFailed(outcome.result) ? "failed" : "ok",
        effect,
        ...(tool.effect === "screen" ? { acts: true } : {}),
        // What the evidence saw, when it could tell: a change behind the app in front may not show.
        ...(ev && !ev.hidden ? { screen: ev.changed ? ("changed" as const) : ("unchanged" as const) } : {}),
        ...(ev?.proved ? { proved: true } : {}),
      };
      task?.runs.push(run);
    }
    this.trace.add("tool.end", {
      id: call.id,
      name: call.name,
      ...(began !== undefined ? { ms: this.clock.now() - began } : {}),
      mode,
      ...(targeted ? { targets: [...targeted].map(([pid, inputs]) => ({ pid, ...(this.appOfPid.has(pid) ? { app: this.appOfPid.get(pid) } : {}), inputs })) } : {}),
      ...(rungs ? { rungs } : {}),
      outcome: outcome.kind,
      ...(outcome.kind === "ok" ? { result: traceResult(outcome.result) } : outcome.kind === "failed" ? { error: traceResult(outcome.error) } : { reason: outcome.reason }),
      ...(wanted ? { held: true } : {}),
      ...(effect !== "none" ? { effect } : {}),
    });
    this.touch();
    // The overlay's card for the call ends whatever the tool said last.
    if (shown?.phase === "start") {
      const phase = outcome.kind === "ok" ? "done" : outcome.kind === "failed" ? "failed" : "cancelled";
      this.send({ type: "action", id: shown.id, phase, kind: shown.kind, label: shown.label, ...(shown.at ? { at: shown.at } : {}), ...(shown.box ? { box: shown.box } : {}) });
    }
    // The Operator's step: its answer goes to its run (which takes its own screenshot next), not to the voice.
    if (opStep) {
      this.answered = true;
      let result: unknown = outcome.kind === "ok" ? (outcome.result === undefined ? { ok: true } : outcome.result) : undefined;
      if (ev && outcome.kind === "ok") result = withScreen(result, ev);
      opStep({
        outcome,
        ...(result !== undefined ? { result } : {}),
        changed: run ? isChange(run) && run.effect !== "work" : false,
        ...(notRun ? { notRun: true } : {}),
        toolMs: began !== undefined ? this.clock.now() - began : 0,
        ...(ms ? ms : {}),
        ...(shown?.label ? { label: shown.label } : {}),
      });
      return;
    }
    if (outcome.kind !== "cancelled" && wanted && !notRun) this.shotLabels.push(shown?.label ?? call.name);
    const rt = this.rt;
    if (!rt || gen !== this.gen) return;
    const ref = { id: call.id, name: call.name };
    if (outcome.kind === "cancelled") {
      // The model withdrew those itself and expects no answer; the others it is told were cut off.
      if (outcome.reason !== "withdrawn") this.sendResult(ref, { cancelled: true, reason: cancelWhy(outcome.reason) }, "silent");
      return;
    }
    this.answered = true;
    if (tool.lane === "serial") this.answeredInBatch = true;
    let answer: { result: unknown; scheduling: Scheduling };
    if (outcome.kind === "ok") answer = { result: outcome.result === undefined ? { ok: true } : outcome.result, scheduling: sched ?? tool.scheduling };
    else {
      this.log(`${call.name} failed: ${outcome.error}`);
      // A silent failure would leave the model believing it worked: it is told when it stops talking.
      answer = { result: { error: outcome.error }, scheduling: tool.scheduling === "silent" ? "when_idle" : tool.scheduling };
    }
    // Whether the screen changed, said in the answer itself (docs/livedesk.md#did-the-screen-change).
    if (ev && outcome.kind === "ok") answer.result = withScreen(answer.result, ev);
    const late = ev?.conclusive && outcome.kind === "ok" ? { ev, ...(run ? { run } : {}) } : undefined;
    // The Operator's report (docs/livedesk.md#the-report-said-at-once): never held for a screenshot (operate asks
    // for none), and the time to the voice's first audio after it is traced.
    if (call.name === "operate" && answer.scheduling !== "silent" && outcome.kind === "ok") {
      this.reportSentAt = this.clock.now();
      this.trace.add("report.sent", { id: call.id });
    }
    // The model goes on from this answer: it must have seen the screen after the action first.
    if (wanted) this.heldResults.push({ ref, ...answer, gen, ...(late ? { late } : {}) });
    else this.sendResult(ref, answer.result, answer.scheduling);
  }

  // ───────────── evidence: did the screen change (docs/livedesk.md#did-the-screen-change) ─────────────

  private get evidenceOn(): boolean {
    return this.decodePicture !== undefined && this.evidenceOff === undefined;
  }

  /**
   * A call of a model batch in which a step changed nothing visible (or was a refused repeat): the steps after
   * it were planned on a screen that is not there, so those that act or ask are answered without running.
   * Reads still run. The answer is held like the others, so the order of results stays.
   */
  private skipped(job: Job): unknown {
    const { call, tool } = job;
    if (this.skipBatch === undefined || this.batchOf.get(call.id) !== this.skipBatch || tool.lane !== "serial") return undefined;
    if (tool.effect === "none" && call.name !== "confirm") return undefined;
    this.notRun.add(call.id);
    this.effects.set(call.id, "none");
    this.wantShot.add(call.id);
    this.trace.add("evidence.skip", { id: call.id, name: call.name });
    return SKIPPED_RESULT;
  }

  /**
   * A serial call that may change the screen, with evidence around it (never on the event loop: this runs in
   * the queue). Before: one small picture, and a second a moment later whose differences are animation
   * (`EVIDENCE_NOISE_PROBE`); the app in front. A repeat of an action of this request on a screen that has
   * not changed since it ran is refused. After the tool, if it acted: small pictures every `EVIDENCE_POLL_MS`
   * until the screen changed and held still, or the kind's limit passed (`SETTLE_TABLE`). What was found goes
   * into the call's answer (`withScreen`), the ledger and the trace (`evidence`). No picture, no evidence:
   * the call runs as it would without.
   */
  private async runWithEvidence(job: Job, signal: AbortSignal, ctx: ToolContext): Promise<unknown> {
    const { call, tool } = job;
    const id = call.id;
    const t0 = this.clock.now();
    const front = this.frontNow();
    // A target window: its own pictures, before and after (docs/livedesk.md#windows-as-targets).
    const win = this.windowOf(this.taskOf.get(id)?.seq)?.id;
    const before = await this.evidencePicture(signal, win);
    const second = before && EVIDENCE_NOISE_PROBE ? await this.evidencePicture(signal, win) : undefined;
    const mask = before && second ? noiseMask(before, second) : undefined;
    const beforeMs = this.clock.now() - t0;
    this.evidenceMs.set(id, { beforeMs });
    if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("cancelled");
    const task = this.taskOf.get(id);
    const key = tool.effect === "screen" ? callKey(call, (ref) => this.appOfRef(ref)) : undefined;
    if (before && key && task) {
      const last = task.recent.findLast((r) => sameCall(r.key, key));
      if (last && !compare(last.before, before, unionMask(last.mask, mask) ? { mask: unionMask(last.mask, mask) } : {}).changed) {
        this.notRun.add(id);
        this.effects.set(id, "none");
        this.wantShot.add(id);
        this.skipBatch = this.batchOf.get(id);
        this.trace.add("evidence.repeat", { id, name: call.name, beforeMs });
        this.log(`${call.name} not run: the same action on the same screen changed nothing before`);
        return REPEAT_RESULT;
      }
    }
    const result = await tool.run(call.args, ctx);
    if (signal.aborted || !before) return result;
    if (key && task) {
      task.recent.push({ key, before, ...(mask ? { mask } : {}) });
      if (task.recent.length > REPEAT_LOOKBACK) task.recent.shift();
    }
    const seen = this.seen.get(id);
    // Nothing sent, or only moves and waits: nothing to wait for.
    if (!seen?.acted || this.effects.get(id) === "none") return result;
    const { quietMs, limitMs } = SETTLE_TABLE[settleKindOf(call)];
    const ignore = this.modes.get(id) === "foreground" && seen.realPointer && win === undefined ? [pointerBox(seen.realPointer)] : undefined;
    // The point is on the screen's grid: no use on a window's own picture, which is judged whole.
    const how = { ...(seen.at && win === undefined ? { at: seen.at } : {}), ...(mask ? { mask } : {}), ...(ignore ? { ignore } : {}), ...(isScrollCall(call) && win === undefined ? { scroll: true } : {}) };
    const t1 = this.clock.now();
    const s = await this.settleScreen(before, how, quietMs, limitMs, signal, win);
    if (signal.aborted) return result;
    if (!s) {
      this.trace.add("evidence", { id, name: call.name, screen: "not measured", beforeMs, ...(this.evidenceOff ? { off: this.evidenceOff } : {}) });
      return result;
    }
    this.actedSinceEvidence = false;
    this.evidenceMs.set(id, { beforeMs, settleMs: this.clock.now() - t1 });
    // A window's own picture shows its change also when it is behind.
    const hidden = s.changed || win !== undefined ? undefined : this.hiddenTarget(seen, await front);
    const proved = provedByTool(result);
    const conclusive = !s.changed && !hidden && !proved && this.effects.get(id) === "screen";
    this.evid.set(id, { changed: s.changed, ...(s.where ? { where: s.where } : {}), ...(hidden ? { hidden } : {}), proved, conclusive, limitMs, before, share: s.share, ...how, ...(win !== undefined ? { window: win } : {}) });
    if (conclusive) this.skipBatch = this.batchOf.get(id);
    this.trace.add("evidence", {
      id,
      name: call.name,
      screen: s.changed ? SCREEN_CHANGED : SCREEN_UNCHANGED,
      ...(win !== undefined ? { window: win } : {}),
      ...(s.where ? { where: s.where } : {}),
      ...(hidden ? { hidden } : {}),
      ...(proved ? { proved: true } : {}),
      ...(conclusive ? { guards: true } : {}),
      beforeMs,
      settleMs: this.clock.now() - t1,
      polls: s.polls,
      still: s.still,
      px: s.px,
      share: Math.round(s.share * 10000) / 10000,
    });
    return result;
  }

  /**
   * Until the screen changed from `before` and then held still for `quietMs` (compared poll to poll), or
   * `limitMs` passed. Undefined when a picture could not be had (or the call was cut off).
   */
  private async settleScreen(
    before: Gray,
    how: { at?: { x: number; y: number }; mask?: Uint8Array; ignore?: Box[]; scroll?: boolean },
    quietMs: number,
    limitMs: number,
    signal: AbortSignal,
    window?: number,
  ): Promise<{ changed: boolean; where?: "around" | "elsewhere"; polls: number; still: boolean; px: number; share: number } | undefined> {
    const t0 = this.clock.now();
    const still = { ...(how.mask ? { mask: how.mask } : {}), ...(how.ignore ? { ignore: how.ignore } : {}) };
    let last = before;
    let changed = false;
    let stillSince = 0;
    let polls = 0;
    for (;;) {
      await this.sleep(EVIDENCE_POLL_MS, signal);
      if (signal.aborted || this.ended) return undefined;
      const asked = this.clock.now();
      const fp = await this.evidencePicture(signal, window);
      if (!fp) return undefined;
      polls++;
      const now = this.clock.now();
      if (!changed) {
        if (compare(before, fp, how).changed) {
          changed = true;
          stillSince = asked;
        }
      } else if (compare(last, fp, still).changed) stillSince = asked;
      last = fp;
      const held = changed && now - stillSince >= quietMs;
      if (held || now - t0 >= limitMs) {
        // The last picture against the first: a change that went back (a flash) is no change.
        const d = compare(before, last, how);
        return { changed: changed && d.changed, ...(d.where ? { where: d.where } : {}), polls, still: held, px: d.px, share: d.share };
      }
    }
  }

  /**
   * One small picture of the screen (or of `window` alone) as luminance; undefined when there is none (after
   * `EVIDENCE_FAILS_MAX` in a row, or a picture that cannot be read, the evidence stops for the session).
   */
  private async evidencePicture(signal: AbortSignal, window?: number): Promise<Gray | undefined> {
    const host = this.host;
    const decode = this.decodePicture;
    if (!host || !decode || this.evidenceOff !== undefined || signal.aborted) return undefined;
    try {
      const shot = await this.capped(window !== undefined ? host.windowShot(window, EVIDENCE_WINDOW_WIDTH) : host.screenshot(EVIDENCE_WIDTH), EVIDENCE_SNAP_CAP_MS);
      if (!shot) throw new Error(`no picture within ${EVIDENCE_SNAP_CAP_MS} ms`);
      const g = await decode(shot.jpeg);
      this.evidenceFails = 0;
      return g;
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      if (e instanceof EvidenceError || ++this.evidenceFails >= EVIDENCE_FAILS_MAX) {
        this.evidenceOff = why;
        this.trace.add("evidence.off", { error: why });
        this.log(`no evidence of the screen from now on: ${why}`);
      }
      return undefined;
    }
  }

  /** The app in front now, at most `EVIDENCE_SNAP_CAP_MS` (an `ax` request queued behind a slow one gives up: no app known). */
  private frontNow(): Promise<FrontApp | undefined> {
    const host = this.host;
    if (!host) return Promise.resolve(undefined);
    return this.capped(
      host.frontmostApp().catch(() => undefined),
      EVIDENCE_SNAP_CAP_MS,
    );
  }

  /**
   * The app a call's input went to, when it is not the one in front and the input was keys, text or an
   * element action (pointer input goes only where its window shows, `computer` checks that): its change may
   * not show on the screen. Undefined when it was in front, or the app in front is not known.
   */
  private hiddenTarget(seen: Seen, front: FrontApp | undefined): string | undefined {
    if (!front || seen.pointer) return undefined;
    const apps = new Set<string>();
    for (const pid of seen.typedTo) {
      const app = this.appOfPid.get(pid);
      if (front.pid !== undefined ? pid === front.pid : app === front.app) continue;
      apps.add(app ?? `the app with pid ${pid}`);
    }
    for (const ref of seen.refs) {
      const app = this.appOfRef(ref);
      if (app && app.toLowerCase() !== front.app.toLowerCase()) apps.add(app);
    }
    return apps.size ? [...apps].join(", ") : undefined;
  }

  /** The app of a ref `@<snapshot id>:e<n>`, from the snapshots seen through the tools' host. */
  private appOfRef(ref: string): string | undefined {
    const snap = /^@?([^:]+):/.exec(ref)?.[1];
    return snap ? this.snapshotApp.get(snap) : undefined;
  }

  /**
   * The results that said "no visible change", against the sharp screenshot taken after the batch: a change
   * that came after the settle's limit (a slow app) still counts, and their answers say so.
   */
  private async lateCheck(late: HeldResult[], jpeg: Uint8Array): Promise<void> {
    const decode = this.decodePicture;
    const first = late.find((h) => h.late && h.late.ev.window === undefined)?.late?.ev.before;
    if (!decode || !first) return;
    const g = await this.capped(decode(jpeg, { w: first.w, h: first.h }), EVIDENCE_SNAP_CAP_MS);
    if (!g) return;
    for (const h of late) {
      // The sharp screenshot is of the screen: no measure of a window's own pictures.
      if (!h.late || h.late.ev.window !== undefined) continue;
      const { ev, run } = h.late;
      const d = compare(ev.before, g, { ...(ev.at ? { at: ev.at } : {}), ...(ev.mask ? { mask: ev.mask } : {}), ...(ev.ignore ? { ignore: ev.ignore } : {}), ...(ev.scroll ? { scroll: true } : {}) });
      if (!d.comparable || !d.changed) continue;
      ev.changed = true;
      ev.share = d.share;
      if (d.where) ev.where = d.where;
      ev.conclusive = false;
      if (run) run.screen = "changed";
      h.result = withScreen(h.result, ev, LATE_NOTE);
      this.trace.add("evidence.late", { id: h.ref.id, px: d.px });
    }
  }

  /** `p`, or undefined when it has not settled within `ms` (by the session's clock) or failed. */
  private capped<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
    return new Promise((resolve, reject) => {
      const t = this.clock.setTimeout(() => resolve(undefined), ms);
      p.then(
        (v) => {
          this.clock.clearTimeout(t);
          resolve(v);
        },
        (e: unknown) => {
          this.clock.clearTimeout(t);
          reject(e);
        },
      );
    });
  }

  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) return resolve();
      const stop = () => {
        this.clock.clearTimeout(t);
        resolve();
      };
      const t = this.clock.setTimeout(() => {
        signal.removeEventListener("abort", stop);
        resolve();
      }, ms);
      signal.addEventListener("abort", stop, { once: true });
    });
  }

  /** After a batch of serial tools: one sharp screenshot, if any of them asked, carrying their held answers. */
  private batchEnded(): void {
    this.updateState();
    const acted = this.actedInBatch;
    const answered = this.answeredInBatch;
    // The evidence already waited for the screen after the batch's last action: no second wait.
    const unsettled = acted && this.actedSinceEvidence;
    this.actedInBatch = false;
    this.answeredInBatch = false;
    this.actedSinceEvidence = false;
    this.trace.add("batch.end", { acted, held: this.heldResults.length, ...(acted && !unsettled ? { settled: "evidence" } : {}) });
    if (!this.shotLabels.length && !this.heldResults.length) {
      // Its results went out as each tool ended: the model goes on from them, or is nudged.
      if (answered) this.armNudge();
      return;
    }
    const labels = this.shotLabels;
    const results = this.heldResults;
    this.shotLabels = [];
    this.heldResults = [];
    this.sendScreenshot(`screen after: ${labels.join(", ") || "skipped steps"}`, results, unsettled);
  }

  /**
   * Queues a sharp screenshot and takes it on a detached promise (the event loop never waits for it); after
   * actions, once the screen settled (`SETTLE_MS`). It goes up (`SHARP_VIA`), then the results it carries. A
   * screenshot that cannot be taken, or is not taken within `SHOT_TIMEOUT_MS`, still lets the results go,
   * with a note saying so.
   */
  private sendScreenshot(line: string, results: HeldResult[] = [], settle = false): void {
    if (this.ended) return;
    const shot: Shot = { line, gen: this.gen, results, askedAt: this.clock.now() };
    this.shots.push(shot);
    this.trace.add("shot.requested", { line, results: results.map((r) => r.ref.id), settle });
    if (settle) this.settle(shot);
    else this.take(shot);
  }

  /** Until no frame has come for SETTLE_MS (a frame = the picture changed), at most SETTLE_MAX_MS. */
  private settle(shot: Shot): void {
    if (this.ended || !this.shots.includes(shot)) return;
    const now = this.clock.now();
    const last = Math.max(shot.askedAt, this.lastFrameAt);
    const due = Math.min(shot.askedAt + SETTLE_MAX_MS, last + SETTLE_MS);
    if (now >= due) {
      this.trace.add("shot.settled", { ms: now - shot.askedAt, still: now - last >= SETTLE_MS });
      return this.take(shot);
    }
    shot.timer = this.clock.setTimeout(() => this.settle(shot), due - now);
  }

  private take(shot: Shot): void {
    if (this.ended || !this.shots.includes(shot)) return;
    const host = this.host;
    if (!host) {
      shot.failed = "the desktop host is gone";
      return this.flushShots();
    }
    const at = this.clock.now();
    shot.timer = this.clock.setTimeout(() => {
      if (shot.jpeg || shot.failed !== undefined) return;
      shot.failed = `it took longer than ${SHOT_TIMEOUT_MS / 1000} s`;
      this.trace.add("shot.failed", { ms: this.clock.now() - at, error: shot.failed });
      this.log(`screenshot failed: ${shot.failed}`);
      this.flushShots();
    }, SHOT_TIMEOUT_MS);
    void host.screenshot(this.sharpWidth).then(
      (s) => {
        if (shot.failed !== undefined) {
          // Timed out: its results already went with the note.
          this.trace.add("shot.late", { ms: this.clock.now() - at });
          return;
        }
        this.clock.clearTimeout(shot.timer);
        const ready = () => {
          shot.jpeg = s.jpeg;
          shot.readyAt = this.clock.now();
          this.flushShots();
        };
        this.trace.add("shot.taken", { ms: this.clock.now() - at, bytes: s.jpeg.byteLength, width: s.width, height: s.height });
        // Results that say "no visible change" are checked once more against this later picture (a slow app).
        const late = shot.results.filter((h) => h.late);
        if (!late.length) return ready();
        void this.lateCheck(late, s.jpeg).then(ready, ready);
      },
      (e: unknown) => {
        if (shot.failed !== undefined) return;
        this.clock.clearTimeout(shot.timer);
        shot.failed = e instanceof Error ? e.message : String(e);
        this.trace.add("shot.failed", { ms: this.clock.now() - at, error: shot.failed });
        this.log(`screenshot failed: ${shot.failed}`);
        this.flushShots();
      },
    );
  }

  /** No speech for QUIET_MS: the model is not talking, whatever its turn says. */
  private quiet(): void {
    if (this.ended) return;
    this.speaking = false;
    this.endAudioSpan("quiet");
    this.flushShots();
    this.updateState();
  }

  /**
   * Sends the screenshots that are ready, in order, each followed by the results it carries. As a video
   * frame it goes at once; as a client turn (which cuts the model off) only while the model is not
   * speaking, or once it has waited QUIET_CAP_MS. One still settling or being taken holds the ones behind
   * it, so results keep their order.
   */
  private flushShots(): void {
    while (!this.ended && this.shots.length) {
      const shot = this.shots[0]!;
      if (shot.gen !== this.gen) {
        // An older connection's: its calls are gone with it.
        this.dropShot();
        continue;
      }
      if (shot.failed !== undefined) {
        this.dropShot();
        this.sendHeld(shot.results, `no screenshot could be taken (${shot.failed}): look at the live view, or call screenshot`);
        continue;
      }
      if (!shot.jpeg || shot.readyAt === undefined) return;
      const waited = this.clock.now() - shot.readyAt;
      if (this.via === "turn" && this.speaking && waited < QUIET_CAP_MS) {
        if (!shot.waitTraced) {
          shot.waitTraced = true;
          this.trace.add("shot.wait", { for: "quiet" });
          // The cap: a model that keeps talking does not hold the results for ever.
          shot.timer = this.clock.setTimeout(() => this.flushShots(), QUIET_CAP_MS - waited);
        }
        return;
      }
      this.dropShot();
      this.trace.add("shot.sent", { via: this.via, bytes: shot.jpeg.byteLength, waitedMs: waited, sinceAskedMs: this.clock.now() - shot.askedAt, ...(this.speaking ? { overSpeech: true } : {}) });
      if (this.via === "video") {
        this.rt?.sendFrame(shot.jpeg);
        this.sendHeld(shot.results, "a sharp screenshot taken after this went up just before it, as the latest video frame");
      } else {
        this.rt?.sendImage(shot.jpeg, shot.line);
        this.sendHeld(shot.results);
      }
    }
  }

  /** The first screenshot leaves the queue, its timer with it. */
  private dropShot(): void {
    const shot = this.shots.shift();
    if (shot) this.clock.clearTimeout(shot.timer);
  }

  private sendHeld(results: HeldResult[], note?: string): void {
    const sent: string[] = [];
    for (const h of results) {
      if (h.gen !== this.gen || !this.rt) continue;
      this.sendResult(h.ref, note ? withNote(h.result, note) : h.result, h.scheduling);
      sent.push(h.ref.id);
    }
    if (!sent.length) return;
    this.trace.add("results.sent", { ids: sent, ...(note ? { note } : {}) });
    this.armNudge();
    // The model spoke of these actions before their results: if it now stays quiet, the check looks, later
    // than after a spoken turn, as its next call commonly comes 2 to 10 s after results (docs/livedesk.md#speed).
    if (this.task?.early && !this.task.checked) {
      this.task.earlyOut = true;
      this.armCheck(EARLY_CHECK_AFTER_MS);
    }
  }

  /** The model called a tool: it is working, and the changing frames slow it down (`FRAMES_WHILE_WORKING`). */
  private holdFrames(): void {
    if (FRAMES_WHILE_WORKING) return;
    this.clock.clearTimeout(this.framesTimer);
    this.framesTimer = this.clock.setTimeout(() => this.releaseFrames(), FRAMES_HOLD_MAX_MS);
    this.holdingFrames = true;
  }

  /** The frames go up again, the newest held one first. */
  private releaseFrames(): void {
    this.clock.clearTimeout(this.framesTimer);
    this.framesTimer = undefined;
    if (!this.holdingFrames) return;
    this.holdingFrames = false;
    const jpeg = this.heldFrame;
    const held = this.heldFrames;
    this.heldFrame = undefined;
    this.heldFrames = 0;
    this.trace.add("frames.resumed", { held });
    if (jpeg && this.ready && this.rt && !this.ended) {
      this.rt.sendFrame(jpeg);
      this.trace.frame(jpeg.byteLength);
    }
  }

  /**
   * A batch's results went out: if the model neither speaks nor calls a tool for NUDGE_AFTER_MS while the
   * person is silent, it is asked once whether it is done (it has been seen to stop without saying so).
   * Armed once per batch, and not again after a nudge until the model calls a tool; speech, a call, the
   * person's words, an interrupt or a pause call it off. Also starts the countdown to resume held frames.
   */
  private armNudge(): void {
    if (this.holdingFrames) {
      // Results went out: the frames resume unless the model calls again before then.
      this.clock.clearTimeout(this.framesTimer);
      this.framesTimer = this.clock.setTimeout(() => this.releaseFrames(), FRAMES_RESUME_MS);
    }
    if (this.nudgedSinceCall) return;
    this.clock.clearTimeout(this.nudgeTimer);
    this.nudgeTimer = this.clock.setTimeout(() => {
      this.nudgeTimer = undefined;
      if (this.ended || !this.rt || this.nudgedSinceCall) return;
      if (this.queue.serialBusy || this.shots.length || this.confirms.size || this.autoPaused || this.manualPaused || this.speaking) return;
      this.nudgedSinceCall = true;
      this.trace.add("nudge", { afterMs: NUDGE_AFTER_MS });
      this.log("the model went quiet after a batch's results: nudged");
      this.tell("say", "nudge", NUDGE_LINE);
    }, NUDGE_AFTER_MS);
  }

  /** Every tool result goes out here: one sent while the model's turn is under way makes it take another. */
  private sendResult(ref: Pick<ToolCall, "id" | "name">, result: unknown, scheduling: Scheduling): void {
    if (!this.rt) return;
    if (this.turn.begun && scheduling !== "silent") this.turn.resultsAfter = true;
    // Context the session held back (`tell` silent) rides along: it needs no turn of its own.
    const fresh = this.context_.filter((c) => this.clock.now() - c.at <= CONTEXT_MAX_AGE_MS);
    this.context_ = [];
    if (fresh.length) this.trace.add("session.context", { id: ref.id, why: fresh.map((c) => c.why) });
    this.rt.sendToolResult(ref, fresh.length ? withSessionLines(result, fresh.map((c) => c.text)) : result, scheduling);
  }

  /**
   * Every line the session itself sends the voice model goes here (docs/livedesk.md#words-said-once), classed:
   * `say` the person must hear something now (a question to put to them, a correction of a false claim, a
   * nudge, a resume), sent as text, which makes the model take a turn; `silent` context only (the Operator is
   * still working, an answer already applied), held and sent inside the next tool result,
   * whose own scheduling decides whether the model speaks. Live API text input (`realtimeInput.text`) is part
   * of the person's turn and a client turn interrupts generation (`clientContent`), and one with
   * `turnComplete: false` makes the server wait for more before it answers anything: neither adds a line
   * without a turn, so context waits for a tool result instead (at most `CONTEXT_MAX_AGE_MS`, then dropped).
   */
  private tell(kind: "say" | "silent", why: string, text: string): void {
    if (!this.rt) return;
    this.trace.add(kind === "say" ? "session.say" : "session.silent", { why });
    if (kind === "say") return this.rt.sendText(text);
    this.context_.push({ text, why, at: this.clock.now() });
    if (this.context_.length > 4) this.context_.shift();
  }

  /** `answer` from the voice model after the person's spoken answer already settled it: the same answer, applied, needs nothing more. */
  private answeredAloud(allow: boolean): string | undefined {
    const a = this.opAnswered;
    if (!a || a.allow !== allow || this.clock.now() - a.at > ANSWERED_RECENTLY_MS) return undefined;
    return `${a.question} (already applied from the person's words: say nothing more)`;
  }

  /**
   * The model's spoken line, final: the same words (case, spaces and punctuation aside) as a line it spoke in
   * the last `REPEAT_SPEECH_MS` are traced as `speech.repeat`. Measurement only: the audio is not cut.
   */
  private spoke(text: string): void {
    const norm = text.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, "");
    if (!norm) return;
    const now = this.clock.now();
    this.spoken = this.spoken.filter((x) => now - x.at <= REPEAT_SPEECH_MS);
    const again = this.spoken.find((x) => x.norm === norm);
    if (again) this.trace.add("speech.repeat", { afterMs: now - again.at, text: text.slice(0, 80) });
    this.spoken.push({ norm, at: now });
  }

  /** The person asked for something (a typed line, a final spoken line that did not answer a question): a new ledger. */
  private newTask(by: Task["by"]): void {
    this.cancelCheck();
    this.task = { seq: ++this.taskSeq, by, at: this.clock.now(), runs: [], checked: false, early: false, recent: [] };
    this.trace.add("task", { by });
  }

  /**
   * The claim check (docs/livedesk.md#the-claim-check). The model ended a spoken turn without a call: if it
   * stays quiet for CHECK_AFTER_MS, nothing is pending, and the person's request so far ran tools but changed
   * nothing in an app, it is told the facts once per request. It cannot tell a claim of "done" from an answer
   * to a question (it does not read the words), so the line is worded to leave an answer alone.
   */
  private armCheck(afterMs = CHECK_AFTER_MS): void {
    if (this.opts.config.viewOnly || !this.task || this.task.checked) return;
    this.cancelCheck();
    this.checkTimer = this.clock.setTimeout(() => {
      this.checkTimer = undefined;
      this.checkClaim();
    }, afterMs);
  }

  private cancelCheck(): void {
    if (this.checkTimer === undefined) return;
    this.clock.clearTimeout(this.checkTimer);
    this.checkTimer = undefined;
  }

  private checkClaim(): void {
    const task = this.task;
    if (this.ended || !this.rt) return;
    // The Operator still works: a spoken turn now is no result; once per run, the voice is told so.
    const op = this.operatorRun;
    if (op) {
      if (this.operatorTold || this.speaking || this.confirms.size) return;
      this.operatorTold = true;
      this.trace.add("claim.check", { operator: "running", steps: op.stepsDone });
      this.log("claim check: the voice ended a turn while the Operator works");
      this.tell("silent", "operator.busy", operatorBusyLine({ task: op.task, steps: op.stepsDone, ...(op.current ? { current: op.current } : {}) }));
      return;
    }
    if (!task || task.checked || !task.runs.length) return;
    // Work still going on, a question open, a pause, the model talking: not the end of anything.
    if (this.queue.serialBusy || this.queue.backgroundBusy || this.shots.length || this.heldResults.length || this.confirms.size || this.autoPaused || this.manualPaused || this.speaking) return;
    const changes = task.runs.filter(isChange).length;
    // Changes were made, but the last action left its effect unproven: the facts once too.
    const doubt = doubtOf(task.runs);
    if (changes && !doubt) return;
    task.checked = true;
    this.trace.add("claim.check", {
      by: task.by,
      sinceMs: this.clock.now() - task.at,
      runs: task.runs.map((r) => ({ name: r.name, outcome: r.outcome, effect: r.effect, ...(r.screen ? { screen: r.screen } : {}), ...(r.proved ? { proved: true } : {}) })),
      changes,
      ...(doubt ? { doubt: `${doubt.name} ${doubt.what}` } : {}),
      ...(task.early ? { early: true } : {}),
    });
    this.log(changes ? `claim check: the last action ${doubt?.name} ${doubt?.what}` : `claim check: the model ended its turn with nothing changed (${ledgerText(task.runs)})`);
    // In operator mode the facts are the Operator's report, and the way on is operate, not the screen tools.
    const report = this.lastReport && task.runs.findLast((r) => r.acts)?.name === "operate" ? this.lastReport : undefined;
    this.tell("say", "claim.check", report ? operatorReportLine(report) : changes && doubt ? doubtLine(task.runs, doubt, { early: task.early }) : checkLine(task.runs, { early: task.early }));
    this.send({ type: "check", text: changes && doubt ? CHECK_DOUBT_NOTICE : CHECK_NOTICE });
    this.thinking = true;
    this.updateState();
  }

  private cancelNudge(): void {
    if (this.nudgeTimer === undefined) return;
    this.clock.clearTimeout(this.nudgeTimer);
    this.nudgeTimer = undefined;
  }

  /** The model's events in the trace (audio as spans: `endAudioSpan`). */
  private traceModel(e: RealtimeEvent): void {
    switch (e.type) {
      case "audio":
        if (!this.audioSpan) {
          this.audioSpan = { at: this.clock.now(), chunks: 0, bytes: 0 };
          this.trace.add("model.audio.start");
          if (this.reportSentAt !== undefined) {
            this.trace.add("report.spoken", { afterMs: this.clock.now() - this.reportSentAt });
            this.reportSentAt = undefined;
          }
        }
        this.audioSpan.chunks++;
        this.audioSpan.bytes += e.pcm.byteLength;
        return;
      case "transcript":
        if (e.final) this.trace.add("model.transcript", { role: e.role, text: e.text });
        return;
      case "toolCall":
        return this.trace.add("model.toolCall", { calls: e.calls.map((c) => ({ id: c.id, name: c.name, args: redact(c.args) })) });
      case "toolCancel":
        return this.trace.add("model.toolCancel", { ids: e.ids });
      case "usage":
        return this.trace.add("model.usage", { inputTokens: e.inputTokens ?? 0, outputTokens: e.outputTokens ?? 0, ...(e.cacheReadTokens ? { cacheReadTokens: e.cacheReadTokens } : {}) });
      case "error":
        return this.trace.add("model.error", { message: e.message, retryable: e.retryable });
      case "closed":
        return this.trace.add("model.closed", { reason: e.reason });
      case "ready":
        return this.trace.add("model.ready", { model: e.model });
      default:
        return this.trace.add(`model.${e.type}`);
    }
  }

  private endAudioSpan(why: string): void {
    const a = this.audioSpan;
    if (!a) return;
    this.audioSpan = undefined;
    this.trace.add("model.audio.end", { ms: this.clock.now() - a.at, chunks: a.chunks, bytes: a.bytes, by: why });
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
        this.lastConfirmEnd = reason;
        this.confirms.delete(id);
        this.clock.clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        this.send({ type: "confirm.done", id, allow, reason });
        if (!allow && (reason === "answer" || reason === "timeout")) this.queue.dropWaiting("declined");
        resolve(allow);
      };
      const onAbort = () => finish(false, this.ended ? "ended" : "interrupt");
      const rearm = () => {
        this.clock.clearTimeout(timer);
        timer = this.clock.setTimeout(() => finish(false, "timeout"), CONFIRM_TIMEOUT_MS);
      };
      this.confirms.set(id, { finish, rearm });
      rearm();
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** The person's final line while a question is open: an unambiguous yes or no settles it (`spokenAnswer`). */
  private heardAnswer(line: string): boolean {
    if (!this.confirms.size) return false;
    const allow = spokenAnswer(line);
    if (allow === null) return false;
    // A yes after the voice asked a question of its own (about a new text) is the answer to that one.
    if (allow && this.opQuestion !== undefined && this.opOwnQuestion) {
      this.trace.add("confirm.unbound", { line: line.slice(0, 40) });
      this.rt?.sendText(
        `The person's ${JSON.stringify(line.slice(0, 40))} was NOT applied to the Operator's open question "${this.opQuestion.slice(0, 200)}": your own last question to them was another one. If they agreed to a changed text, call operate with replace: true and that exact text (the open question is then answered no and the old text is not posted). If they meant the open question as it stands, put it to them again in their words.`,
      );
      return false;
    }
    this.answerOpen(allow, "speech", line);
    return true;
  }

  /**
   * The voice model's line while the Operator's question is open: a question that quotes a text other than the
   * one the Operator's question quotes is a question of its own (the person is talking a new text through);
   * one that quotes the Operator's text, or the start of it, is the Operator's question put to them.
   */
  private voiceAsked(line: string): void {
    const question = this.opQuestion;
    if (question === undefined || !asks(line)) return;
    const theirs = quotes(question)[0];
    const said = quotes(line);
    // The same text, or the start of it (the voice may read out only its beginning).
    const same = (q: string) => !!theirs && quoteNorm(q).length > 0 && quoteNorm(theirs).startsWith(quoteNorm(q));
    if (said.length && !said.some(same)) this.opOwnQuestion = true;
    else if (said.some(same) || (theirs && quoteNorm(line).includes(quoteNorm(theirs).slice(0, 8)))) this.opOwnQuestion = false;
  }

  /** The person's correction while the Operator's question is open: the question is answered no, and the voice is told so. */
  private objected(line: string): void {
    const open = [...this.confirms.values()].at(-1);
    const question = this.opQuestion;
    if (!open || question === undefined) return;
    this.log("confirm answered no: the person objected");
    this.trace.add("confirm.answer", { by: "objection", allow: false, operator: true });
    open.finish(false, "answer");
    this.opAnswered = { at: this.clock.now(), allow: false, question };
    this.rt?.sendText(
      `The person's words ${JSON.stringify(line.slice(0, 80))} take back what was asked ("${question.slice(0, 200)}"), so it was answered no: nothing is posted or sent. If they want a changed text, read your exact new text to them, wait for their yes, then call operate with replace: true and that text.`,
    );
  }

  /**
   * Settles the open question (one at a time: the confirm runs in the serial lane), by the person's words
   * or the voice model's `answer` tool; the question it answered, or undefined when none was open. An
   * Operator's question answered from the transcript is told to the voice model, which would otherwise
   * start the task again with operate (the voice session of 2026-12-16: fifteen times, nothing deleted).
   */
  private answerOpen(allow: boolean, by: "speech" | "tool", line?: string): string | { refused: string } | undefined {
    const open = [...this.confirms.values()].at(-1);
    if (!open) return undefined;
    const question = this.opQuestion;
    if (by === "tool" && allow && question !== undefined && this.opOwnQuestion)
      return {
        refused: `not applied: your last question to the person was your own (about another text), not the Operator's "${question.slice(0, 200)}". If they agreed to a changed text, call operate with replace: true and that exact text; if they agreed to the Operator's question as it stands, put it to them again first.`,
      };
    this.log(`confirm answered ${by === "speech" ? "aloud" : "by the voice model"}: ${allow ? "yes" : "no"}`);
    this.trace.add("confirm.answer", { by, allow, operator: question !== undefined });
    this.unattended = 0;
    open.finish(allow, "answer");
    if (question !== undefined) {
      this.opAnswered = { at: this.clock.now(), allow, question };
      if (by === "speech")
        this.tell(
          "silent",
          "answer.applied",
          `The person's answer ${JSON.stringify((line ?? "").slice(0, 40))} was applied to the Operator's question "${question.slice(0, 200)}": ${allow ? "yes, so it goes on with the task" : "no, so it does not do it"}. Do not call operate for this: the same run carries on. Say at most a few words.`,
        );
    }
    return question ?? "the question";
  }

  // ───────────── the Operator (docs/livedesk.md#the-operator) ─────────────

  /**
   * `operate`: a run of the Operator for the request the call was made in. One at a time: a second is refused
   * unless it replaces the first, which is stopped (its own report then says so). The run goes on a detached
   * promise; its steps go through the serial lane (`operatorAct`).
   */
  private startOperator(o: OperateArgs, callId: string, signal: AbortSignal): Promise<OperatorReport | OperateKept> {
    if (!this.opts.operator) return Promise.reject(new Error("there is no Operator in this session"));
    if (this.ended || signal.aborted) return Promise.reject(new Error("the session is ending"));
    const pending = this.pendingStart;
    if (pending) {
      // A call still waiting out its start delay: a newer one for the same app takes its place (a split sentence).
      if (!o.app || !pending.o.app || o.app === pending.o.app) {
        this.clock.clearTimeout(pending.timer);
        this.pendingStart = undefined;
        this.trace.add("operator.superseded", { by: callId });
        const merged: OperateArgs = o.add && !o.replace ? { ...pending.o, task: `${pending.o.task} ${o.add}` } : o;
        pending.settle(Promise.resolve({ kept: "superseded", task: merged.task, steps: 0 }));
        return this.startOperator(merged, callId, signal);
      }
      this.firePending();
    }
    // The person went on speaking after the cut that made this call: wait a moment for the rest.
    if (this.clock.now() - this.lastVoiceAt < SPEAKING_RECENT_MS) {
      this.trace.add("operator.delay", { ms: START_DELAY_MS });
      return new Promise((resolve) => {
        const settle = (r: Promise<OperatorReport | OperateKept>) => resolve(r);
        const timer = this.clock.setTimeout(() => this.firePending(), START_DELAY_MS);
        this.pendingStart = { o, callId, signal, timer, settle };
        signal.addEventListener("abort", () => {
          if (this.pendingStart?.callId !== callId) return;
          this.clock.clearTimeout(timer);
          this.pendingStart = undefined;
          settle(Promise.reject(new Error("cancelled before it started")));
        }, { once: true });
      });
    }
    return this.decideOperate(o, callId, signal);
  }

  /** The waiting operate starts now (its delay ran out, or another app's call came). */
  private firePending(): void {
    const p = this.pendingStart;
    if (!p) return;
    this.clock.clearTimeout(p.timer);
    this.pendingStart = undefined;
    p.settle(this.ended || p.signal.aborted ? Promise.reject(new Error("the session is ending")) : this.decideOperate(p.o, p.callId, p.signal));
  }

  /**
   * One run per intent (docs/livedesk.md#one-run-per-intent): with a run going, `add` and a task of the same
   * intent (`taskRelation` similar, or with `replace` the same) go to it as the person's added words; the same
   * task again starts nothing; only a different task with `replace` stops it, and the new run is told what
   * the stopped one already did.
   */
  private decideOperate(o: OperateArgs, callId: string, signal: AbortSignal): Promise<OperatorReport | OperateKept> {
    const running = this.operatorRun;
    let after: { task: string; changed: string[] } | undefined;
    if (running) {
      const task = `"${running.task.slice(0, 200)}" (${running.stepsDone} step${running.stepsDone === 1 ? "" : "s"} so far)`;
      const kept = (kind: OperateKept["kept"]): Promise<OperateKept> => Promise.resolve({ kept: kind, task: running.task, steps: running.stepsDone, ...(running.current ? { doing: running.current } : {}) });
      const answered = this.opAnswered;
      const recent = !!answered && this.clock.now() - answered.at < ANSWERED_RECENTLY_MS;
      // The text the person was asked about: the open question's, or the one they just said no to.
      const asked = this.opQuestion ?? (recent && answered?.allow === false ? answered.question : undefined);
      const askedText = asked !== undefined ? (quotes(asked)[0] ?? textOf(running.task)) : undefined;
      // What the call says the text is now: a quoted text in add or the task, or an add of the person's words that
      // is no plain yes or no (on the rig on 2026-12-16 the voice put the new text in add without quotes, four times).
      const addQuoted = textOf(o.add ?? "");
      const addWords = o.add !== undefined && !addQuoted && spokenAnswer(o.add) === null && !sameText(o.add, askedText ?? "") ? o.add.trim() : undefined;
      const taskQuoted = o.add === undefined ? textOf(o.task) : undefined;
      const newText = addQuoted ?? (taskQuoted && !sameText(taskQuoted, askedText ?? "") ? taskQuoted : undefined);
      // A new text while the question about the old one is open (or just answered no): the old text must never go
      // out. The question is answered no, the run is stopped, and a new run starts with the new text, told what the
      // stopped one already did (docs/livedesk.md#one-run-per-intent). Not a note: the run is waiting on its question.
      if (asked !== undefined && ((newText && !sameText(newText, askedText ?? "")) || addWords)) {
        if (this.opQuestion !== undefined) {
          const open = [...this.confirms.values()].at(-1);
          this.trace.add("confirm.answer", { by: "replace", allow: false, operator: true });
          this.log("confirm answered no: the text was changed");
          open?.finish(false, "answer");
          this.opQuestion = undefined;
          this.opAnswered = { at: this.clock.now(), allow: false, question: asked };
        }
        this.trace.add("operator.restart", { why: "text changed", steps: running.stepsDone });
        after = { task: running.task, changed: running.changedSoFar };
        this.replacedRuns.add(running);
        running.stop("replaced: the person changed the text");
        const next =
          taskQuoted && newText
            ? o.task
            : newText
              ? `${running.task}\nThe person changed the text: type \u201c${newText}\u201d instead; the old text must not be posted.`
              : `${running.task}\nThe person changed it: ${JSON.stringify(addWords)}. Make the text what they say now (replace it in its field); the old text must not be posted, and ask again quoting the new text.`;
        return this.launchOperator({ ...o, task: next }, callId, signal, after);
      }
      // Its question is open: the person's yes or no goes to it, a new run would throw it away.
      if (this.opQuestion !== undefined)
        return Promise.reject(
          new Error(
            `not started: the Operator is waiting for the person's answer to its question "${this.opQuestion.slice(0, 200)}" on ${task}. If the person answered, call answer with yes true or false; it goes on with the same run. If they changed the text, call operate with add set to their new text (that answers this question no and goes on with the new text). Only if they want something else instead, call stop_operating first, then operate. Say nothing to the person about this answer: make the right call.`,
          ),
        );
      if (recent && answered) {
        // The person's answer, passed on as a task: the run already has it (docs/livedesk.md#the-operator).
        this.trace.add("operator.kept", { kept: "same", why: "answered" });
        return kept("same");
      }
      const relation = o.add ? "similar" : taskRelation(running.task, o.task);
      if (relation === "same" && !o.replace) {
        this.trace.add("operator.kept", { kept: "same" });
        return kept("same");
      }
      if (relation !== "different") {
        const words = o.add ?? `the task is now: ${o.task}`;
        running.add(words);
        this.trace.add("operator.kept", { kept: "added", chars: words.length, ...(o.replace ? { replace: true } : {}) });
        return kept("added");
      }
      if (!o.replace)
        return Promise.reject(
          new Error(
            `not started: the Operator is still on ${task}. If the person's words add to or correct that task, call operate with add set to their new words; if they want a different task instead, call operate with replace: true; stop_operating stops it. Say nothing to the person about this answer: make the right call.`,
          ),
        );
      after = { task: running.task, changed: running.changedSoFar };
      this.replacedRuns.add(running);
      running.stop("replaced by a new task");
    }
    return this.launchOperator(o.add && !running ? { ...o, task: o.task === o.add ? o.add : `${o.task} ${o.add}` } : o, callId, signal, after);
  }

  private launchOperator(o: OperateArgs, callId: string, signal: AbortSignal, after?: { task: string; changed: string[] }): Promise<OperatorReport> {
    const op = this.opts.operator;
    if (!op) return Promise.reject(new Error("there is no Operator in this session"));
    const task = this.taskOf.get(callId) ?? this.task;
    const names = op.tools.map((t) => t.decl.name);
    const run: OperatorRun = new OperatorRun(
      o.task,
      o.app,
      {
      model: op.model(),
      tools: op.tools,
      system: operatorPrompt({ tools: names, foreground: this.opts.config.foreground === true, briefFront: this.opts.config.briefFront !== false, ...(this.language ? { language: this.language } : {}) }),
      screenshot: (sig) => this.operatorShot(sig, task?.seq),
      act: (call, tool, sig) => this.operatorAct(task, call, tool, sig),
      status: (phase, text, extra) => {
        if (!this.ended && this.operatorRun === run) this.send({ type: "operator", phase, text: text.slice(0, 300), ...(extra?.step !== undefined ? { step: extra.step } : {}), ...(extra?.outcome ? { outcome: extra.outcome } : {}) });
      },
      trace: (type, fields) => this.trace.add(type, fields),
      now: () => this.clock.now(),
      ...(op.limits ? { limits: op.limits } : {}),
      },
      o.window,
      after,
    );
    this.opGrid = undefined;
    this.operatorRun = run;
    this.operatorTold = false;
    signal.addEventListener("abort", () => run.stop(this.ended ? "the session ended" : "cancelled"), { once: true });
    this.touch();
    this.updateState();
    return run.run().then(
      (report) => {
        if (this.operatorRun === run) {
          this.operatorRun = undefined;
          this.lastReport = report;
        }
        this.touch();
        this.updateState();
        return this.replacedRuns.has(run) ? { ...report, quiet: true } : report;
      },
      (e: unknown) => {
        if (this.operatorRun === run) this.operatorRun = undefined;
        this.updateState();
        throw e;
      },
    );
  }

  /** Stops the run going now; the task it was on, or undefined when none runs. */
  private stopOperator(why: string): string | undefined {
    // An operate still waiting out its start delay is the person's running task too: it must not start after a stop.
    const pending = this.pendingStart;
    if (pending) {
      this.clock.clearTimeout(pending.timer);
      this.pendingStart = undefined;
      this.trace.add("operator.stop", { why });
      this.log(`operator stopped before it started: ${why}`);
      pending.settle(Promise.resolve({ outcome: "stopped", summary: `Stopped before it started: ${why}.`, changed: [], steps: 0, ms: 0 }));
    }
    const run = this.operatorRun;
    if (!run || run.stopped) return pending?.o.task;
    this.trace.add("operator.stop", { why });
    this.log(`operator stopped: ${why}`);
    run.stop(why);
    return run.task;
  }

  /** The Operator's question goes to the voice model, which asks it aloud; the spoken yes or no settles it (`heardAnswer`). */
  private relayConfirm(question: string): void {
    this.trace.add("operator.confirm");
    this.opOwnQuestion = false;
    this.tell(
      "say",
      "operator.confirm",
      `Before going on, the person's yes is needed for: "${question.slice(0, 300)}" Ask them this aloud now, in their language, as your own plain question about what will be done (never say "Operator", "session" or other internal words to them), quoting the exact text, and wait: their spoken yes or no answers it.`,
    );
  }

  /**
   * One sharp picture for the Operator's next step, at most `SHOT_TIMEOUT_MS`: of the request's target window
   * alone when it has one (docs/livedesk.md#windows-as-targets; its steps' grid is then that window's), else
   * of the screen. A window that cannot be pictured (closed) gives the screen, and the grid goes back to it.
   */
  private async operatorShot(signal: AbortSignal, request: number | undefined): Promise<OperatorShot | undefined> {
    const host = this.host;
    if (!host || signal.aborted || this.ended) return undefined;
    const t0 = this.clock.now();
    const w = this.windowOf(request);
    if (w) {
      let [s, list] = await Promise.all([this.capped(host.windowShot(w.id, OPERATOR_SHOT_WIDTH), SHOT_TIMEOUT_MS).catch(() => undefined), this.capped(host.appWindows(w.pid), SHOT_TIMEOUT_MS).catch(() => undefined)]);
      // Still there but not capturable: right after a brief front's switch of desktops the capture fails while the
      // desktops slide (9 of 9 such fronts on the rig on 2026-12-16), and the Operator was then sent a picture of
      // the person's whole screen. Tried again for a moment; the screen only for a window that is gone.
      if (!s && list?.some((x) => x.id === w.id)) {
        const t1 = performance.now();
        let tries = 0;
        while (!s && performance.now() - t1 < OPERATOR_SHOT_RETRY.maxMs && !signal.aborted && !this.ended) {
          await new Promise((r) => setTimeout(r, OPERATOR_SHOT_RETRY.pollMs));
          tries++;
          s = await this.capped(host.windowShot(w.id, OPERATOR_SHOT_WIDTH), SHOT_TIMEOUT_MS).catch(() => undefined);
        }
        if (s) list = await this.capped(host.appWindows(w.pid), SHOT_TIMEOUT_MS).catch(() => list);
        this.trace.add("operator.shot.retry", { window: w.id, tries, ms: Math.round(performance.now() - t1), ok: !!s });
      }
      if (s) {
        const now = list?.find((x) => x.id === w.id);
        const inFront = !!now && now.onScreen && now.shown >= 0.98;
        this.opGrid = w.id;
        this.trace.add("operator.shot", { ms: this.clock.now() - t0, bytes: s.jpeg.byteLength, window: w.id, ...(now ? { shown: now.shown, onScreen: now.onScreen } : {}) });
        // A window that showed for a brief front since the last picture was drawn then: its picture is current.
        const at = this.drawnAt.get(w.id);
        const drawn = at !== undefined && at >= (this.opShotAt ?? Number.NEGATIVE_INFINITY);
        this.opShotAt = this.clock.now();
        return { jpeg: s.jpeg, window: now?.title ?? w.title ?? w.app, inFront, ...(now && !inFront && now.shown <= 0.02 && !drawn ? { undrawn: true } : {}), ...(drawn && !inFront ? { drawn: true } : {}) };
      }
      this.trace.add("operator.shot", { ms: this.clock.now() - t0, window: w.id, failed: true });
    }
    this.opGrid = undefined;
    const s = await this.capped(host.screenshot(OPERATOR_SHOT_WIDTH), SHOT_TIMEOUT_MS).catch(() => undefined);
    this.trace.add("operator.shot", { ms: this.clock.now() - t0, ...(s ? { bytes: s.jpeg.byteLength } : { failed: true }) });
    return s ? { jpeg: s.jpeg } : undefined;
  }

  /**
   * One step of the Operator, through the serial lane as a call of its own (its id the session's, not the
   * model's), so the evidence, the settle, the repeat guard, the target, the ladder and the trace apply; the
   * request is the one `operate` was called in. Stopping the run withdraws it.
   */
  private operatorAct(task: Task | undefined, call: ToolCall, tool: Tool, signal: AbortSignal): Promise<OperatorStep> {
    const id = `op${++this.opSeq}`;
    return new Promise((resolve) => {
      if (this.ended || signal.aborted) return resolve({ outcome: { kind: "cancelled", reason: "stopped" }, changed: false, toolMs: 0 });
      const onAbort = () => this.queue.cancel([id]);
      this.opSteps.set(id, (s) => {
        signal.removeEventListener("abort", onAbort);
        resolve(s);
      });
      signal.addEventListener("abort", onAbort, { once: true });
      this.batchOf.set(id, ++this.batchSeq);
      this.callGen.set(id, this.gen);
      if (task) this.taskOf.set(id, task);
      this.trace.add("operator.call", { id, name: call.name, args: redact(call.args) });
      this.queue.enqueue({ call: { id, name: call.name, args: call.args }, tool });
    });
  }

  // ───────────── interrupts and pauses ─────────────

  /** The person spoke over it or pressed the hotkey: speech flushed, actions cleared, the model told. */
  private interrupt(line: string): void {
    this.trace.add("interrupt", { by: "client" });
    this.send({ type: "flush" });
    this.speaking = false;
    this.endAudioSpan("interrupt");
    this.cancelNudge();
    this.cancelCheck();
    this.clearActions();
    // A turn of its own on purpose: text input cuts off what the model is still generating (it does not know the client flushed its audio).
    this.tell("say", "interrupt", line);
    this.touch();
    this.updateState();
  }

  /** `keepOperator`: the Operator's run and its steps go on (the person only spoke over the voice model). */
  private clearActions(reason: "interrupted" | "stopped" = "interrupted", o: { keepOperator?: boolean } = {}): void {
    if (!o.keepOperator) this.stopOperator(reason === "stopped" ? "the session stopped it" : "the person interrupted");
    for (const p of [...this.confirms.values()]) p.finish(false, "interrupt");
    // A pause has nothing left to hold once the lane is cleared.
    this.clock.clearTimeout(this.resumeTimer);
    this.autoPaused = false;
    this.manualPaused = false;
    this.gate.drop();
    this.queue.resume();
    // Answers held for a screenshot are cut off too, before the calls behind them; their screenshots are not sent.
    const held = [...this.shots.flatMap((s) => s.results), ...this.heldResults];
    for (const s of this.shots) if (s.results.length) this.clock.clearTimeout(s.timer);
    this.shots = this.shots.filter((s) => !s.results.length);
    if (held.length) this.trace.add("results.cancelled", { ids: held.map((h) => h.ref.id), reason });
    this.heldResults = [];
    this.shotLabels = [];
    for (const h of held) if (h.gen === this.gen) this.sendResult(h.ref, { cancelled: true, reason: cancelWhy(reason) }, "silent");
    this.queue.clearSerial(reason, o.keepOperator ? (j) => this.opSteps.has(j.call.id) : undefined);
    this.releaseFrames();
  }

  /**
   * The person's own mouse or keyboard (the helper never reports what it injected). It pauses foreground
   * work only: a serial call that said it works in the background (`ToolContext.inputMode`) leaves the
   * person's pointer and keyboard focus alone, so both go on side by side (docs/livedesk.md#two-pointers).
   * Esc, the hotkey and speaking over the model still stop background work (`interrupt`, `clearActions`).
   */
  private personUsedInput(): void {
    if (this.ended) return;
    this.touch();
    // Nothing is acting: their use of their own machine is not news.
    if (!this.queue.serialBusy || this.manualPaused) return;
    if (!this.autoPaused && this.serialCall !== undefined && this.modes.get(this.serialCall) === "background") return;
    if (!this.autoPaused) this.hold("input");
    this.clock.clearTimeout(this.resumeTimer);
    this.resumeTimer = this.clock.setTimeout(
      () => this.resumeActions("The person used the mouse or keyboard while you were acting, so your actions were paused; they go on now. A new screenshot follows: check it before the next step."),
      RESUME_AFTER_MS,
    );
  }

  private hold(by: "input" | "manual"): void {
    this.trace.add("pause", { by });
    this.cancelNudge();
    this.cancelCheck();
    if (by === "manual") {
      this.manualPaused = true;
      this.autoPaused = false;
      this.clock.clearTimeout(this.resumeTimer);
    } else this.autoPaused = true;
    this.queue.pause();
    this.gate.hold(by);
    this.updateState();
  }

  private resumeActions(line: string): void {
    if (this.ended) return;
    this.trace.add("resume");
    this.clock.clearTimeout(this.resumeTimer);
    this.autoPaused = false;
    this.manualPaused = false;
    this.tell("say", "resume", line);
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
    if (this.operatorRun) return "acting";
    if (this.thinking) return "thinking";
    return "listening";
  }

  private updateState(reason?: string): void {
    if (!this.started) return;
    const s = this.derive();
    if (s === this.state) return;
    this.state = s;
    this.trace.add("state", { state: s });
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
    for (const t of [this.startTimer, this.idleTimer, this.maxTimer, this.resumeTimer, this.quietTimer, this.nudgeTimer, this.framesTimer, this.checkTimer]) this.clock.clearTimeout(t);
    // An operate still waiting to start is answered: the session is ending.
    const pending = this.pendingStart;
    this.pendingStart = undefined;
    if (pending) {
      this.clock.clearTimeout(pending.timer);
      pending.settle(Promise.reject(new Error("the session is ending")));
    }
    for (const s of this.shots) this.clock.clearTimeout(s.timer);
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
    this.endAudioSpan("end");
    this.trace.end({ reason, ok, durationMs: row.durationMs });
    this.opts.onEnd?.(row);
  }
}

/** A client message for the trace: its type and what it carries, the typed line cut (trace.ts). */
function clientFields(m: ClientMessage): Record<string, unknown> {
  switch (m.type) {
    case "text":
      return { type: m.type, chars: m.text.length, text: m.text.slice(0, TRACE_TYPED_CHARS) };
    case "confirm":
      return { type: m.type, id: m.id, allow: m.allow };
    case "pause":
      return { type: m.type, paused: m.paused };
    default:
      return { type: m.type };
  }
}

function cancelWhy(reason: CancelReason): string {
  return reason === "interrupted" ? "the person interrupted" : reason === "declined" ? "the person said no to the confirm before it" : reason === "withdrawn" ? "the call was withdrawn" : "the session is ending";
}

/** A tool's answer that says it did not work (`ok: false`, or an `error`): tools answer most failures instead of throwing. */
function saysFailed(result: unknown): boolean {
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  const r = result as Record<string, unknown>;
  return r.ok === false || (r.error !== undefined && r.ok !== true);
}

/** `operate`'s arguments as the tool passes them on. */
type OperateArgs = { task: string; app?: string; window?: string; replace?: boolean; add?: string };

/** A microphone chunk's loudness: the mean absolute value of its 16-bit samples. */
export function micLevel(pcm: Uint8Array): number {
  const n = Math.floor(pcm.byteLength / 2);
  if (!n) return 0;
  const v = new DataView(pcm.buffer, pcm.byteOffset, n * 2);
  let sum = 0;
  for (let i = 0; i < n; i++) sum += Math.abs(v.getInt16(i * 2, true));
  return sum / n;
}

/** Session lines held back (`tell` silent), inside a tool result: context, not something to say on their own. */
function withSessionLines(result: unknown, lines: string[]): unknown {
  const session = lines.join(" ");
  if (result && typeof result === "object" && !Array.isArray(result)) return { ...result, session };
  return { result, session };
}

/** A held answer sent without its screenshot: the note says so, inside the answer. */
function withNote(result: unknown, note: string): unknown {
  if (result && typeof result === "object" && !Array.isArray(result)) return { ...result, screenshot: note };
  return { result, screenshot: note };
}

/**
 * What the evidence found, in the answer itself (docs/livedesk.md#did-the-screen-change): `screen` is
 * "changed" or "no visible change", `changedWhere` with an action point, `screenNote` what to make of it.
 */
function withScreen(result: unknown, ev: CallEvidence, note?: string): unknown {
  const base: Record<string, unknown> = result && typeof result === "object" && !Array.isArray(result) ? { ...(result as Record<string, unknown>) } : { result };
  delete base.screenNote;
  delete base.changedWhere;
  delete base.changedShare;
  const screenNote = note ?? (ev.changed ? undefined : ev.proved ? PROVED_NOTE : ev.hidden ? hiddenNote(ev.hidden) : ev.conclusive ? unchangedNote(ev.limitMs) : undefined);
  return { ...base, screen: ev.changed ? SCREEN_CHANGED : SCREEN_UNCHANGED, ...(ev.changed && ev.where ? { changedWhere: WHERE_WORDS[ev.where] } : {}), ...(ev.changed && ev.share !== undefined ? { changedShare: shareWords(ev.share) } : {}), ...(screenNote ? { screenNote } : {}) };
}

/** What the session hears from a tool's wrapped host (`InputGate.wrap`). */
type WrapHooks = {
  /** Input the tool sent (before it goes out), for the evidence: where the pointer went, whether keys went by pid. */
  input?: (input: DeskInput) => void;
  /** A snapshot the tool read (the app its refs belong to). */
  snapshot?: (s: AxSnapshot) => void;
  /** An element action on this ref. */
  acting?: (ref: string) => void;
  /** The tool sent input, acted on an element or opened an app: the screen may still be changing. */
  acted?: () => void;
  /** `openApp` answered. */
  opened?: (o: OpenedApp) => void;
  /** The host named the app of a pid (frontmostApp, windowAt). */
  named?: (pid: number, app: string) => void;
  /** Input with a target went to this pid. */
  targeted?: (pid: number) => void;
  /** A rung of the click ladder delivered input (docs/livedesk.md#the-click-ladder): which, what, how long. */
  rung?: (r: { rung: ClickRung; kind: string; ms?: number; keys: boolean }) => void;
};

/**
 * The person's own input pauses foreground actions (docs/livedesk.md#interrupts-and-safety): the next tool
 * does not start (the queue holds it) and the running one is held at its next input. What it sends while
 * held is kept in order and goes out on resume; an `axAct` waits. Dropped (on an interrupt or the end),
 * only the releases go out, so no key or button stays down.
 *
 * Background work (docs/livedesk.md#two-pointers) is not held by the person's input: input with a
 * `target` and `axAct` pass a hold `by: "input"`. A pause the person asked for (`by: "manual"`) holds them too.
 */
class InputGate {
  private held = false;
  private by: "input" | "manual" = "input";
  private buffer: { host: DeskHost; input: DeskInput }[] = [];
  private waiters: { go: () => void; stop: () => void }[] = [];

  hold(by: "input" | "manual"): void {
    this.held = true;
    this.by = by;
  }

  /** Whether background work (targeted input, an element action) waits now: only for a manual pause. */
  private holdsBackground(): boolean {
    return this.held && this.by === "manual";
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
    if (!this.holdsBackground()) return Promise.resolve();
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
   *
   * Every DeskHost member is passed on (they are all required: leaving one out is a type error, and
   * session.test.ts checks the list).
   */
  wrap(host: DeskHost, signal: AbortSignal, hooks: WrapHooks = {}): DeskHost {
    const keys = new Set<string>();
    let buttons = 0;
    const acted = () => hooks.acted?.();
    const cancelled = () => (signal.reason instanceof Error ? signal.reason : new Error("cancelled"));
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
      get inputWhy() {
        return host.inputWhy;
      },
      get ax() {
        return host.ax;
      },
      get targetedInput() {
        return host.targetedInput;
      },
      onFrame: (cb) => host.onFrame(cb),
      onUserInput: (cb) => host.onUserInput(cb),
      screenshot: (maxWidth) => host.screenshot(maxWidth),
      windowShot: (window, maxWidth) => host.windowShot(window, maxWidth),
      appWindows: (pid, o) => host.appWindows(pid, o),
      // The covered-window rung (docs/livedesk.md#windows-as-targets): accessibility alone, no event.
      axPressIn: async (pid, window, x, y, o) => {
        await this.wait(signal);
        if (signal.aborted) throw cancelled();
        acted();
        const t0 = performance.now();
        const p = await host.axPressIn(pid, window, x, y, o);
        hooks.rung?.({ rung: "accessibility (covered)", kind: o?.menu ? "right" : o?.count === 2 ? "double" : p.action, ms: Math.round(performance.now() - t0), keys: false });
        return p;
      },
      axScrollIn: async (pid, window, x, y, dx, dy) => {
        await this.wait(signal);
        if (signal.aborted) throw cancelled();
        acted();
        const t0 = performance.now();
        const r = await host.axScrollIn(pid, window, x, y, dx, dy);
        hooks.rung?.({ rung: "accessibility (covered)", kind: "scroll", ms: Math.round(performance.now() - t0), keys: false });
        return r;
      },
      axTypeIn: async (pid, window, text) => {
        await this.wait(signal);
        if (signal.aborted) throw cancelled();
        acted();
        const t0 = performance.now();
        const r = await host.axTypeIn(pid, window, text);
        hooks.rung?.({ rung: "accessibility (covered)", kind: "type", ms: Math.round(performance.now() - t0), keys: false });
        return r;
      },
      // Text into the focused field by the typing ladder (docs/livedesk.md#typing-text), read back.
      ...(host.typeText
        ? {
            typeText: async (pid: number, o: Parameters<NonNullable<DeskHost["typeText"]>>[1]) => {
              await this.wait(signal);
              if (signal.aborted) throw cancelled();
              acted();
              const r = await (host.typeText as NonNullable<DeskHost["typeText"]>)(pid, o);
              hooks.rung?.({ rung: o.road, kind: "type", ms: r.ms, keys: o.how !== "ax" });
              hooks.targeted?.(pid);
              return r;
            },
          }
        : {}),
      ...(host.readFocused ? { readFocused: (pid: number) => (host.readFocused as NonNullable<DeskHost["readFocused"]>)(pid) } : {}),
      ...(host.axEditableNear ? { axEditableNear: (pid: number, x: number, y: number) => (host.axEditableNear as NonNullable<DeskHost["axEditableNear"]>)(pid, x, y) } : {}),
      // The brief front (docs/livedesk.md#brief-front): a window brought forward for a moment, held by a manual pause only.
      frontBegin: async (pid, window, o) => {
        await this.wait(signal);
        if (signal.aborted) throw cancelled();
        acted();
        return host.frontBegin(pid, window, o);
      },
      // Putting things back is never held, nor stopped by an abort.
      frontEnd: async (token) => {
        const b = await host.frontEnd(token);
        hooks.rung?.({ rung: "brief front", kind: "front", ms: b.frontMs, keys: false });
        return b;
      },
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
        acted();
        hooks.input?.(input);
        const held = input.target ? this.holdsBackground() : this.held;
        if (held) this.buffer.push({ host, input });
        else host.send(input);
        if (input.target) hooks.targeted?.(input.target.pid);
      },
      frontmostApp: async () => {
        const f = await host.frontmostApp();
        if (f.pid !== undefined) hooks.named?.(f.pid, f.app);
        return f;
      },
      // Opening an app never activates it: background work, the gate's manual pause aside.
      openApp: async (name) => {
        await this.wait(signal);
        if (signal.aborted) throw cancelled();
        const o = await host.openApp(name);
        acted();
        hooks.opened?.(o);
        return o;
      },
      windowAt: async (x, y) => {
        const w = await host.windowAt(x, y);
        if (w) hooks.named?.(w.pid, w.app);
        return w;
      },
      axFocusedIn: (pid) => host.axFocusedIn(pid),
      // A click by accessibility goes to one app and moves no pointer: background work, as `axAct`.
      axPressAt: async (pid, x, y) => {
        await this.wait(signal);
        if (signal.aborted) throw cancelled();
        acted();
        const t0 = performance.now();
        const p = await host.axPressAt(pid, x, y);
        hooks.targeted?.(pid);
        if (p.action !== "locate") hooks.rung?.({ rung: "accessibility", kind: p.action, ms: Math.round(performance.now() - t0), keys: false });
        return p;
      },
      axFindNamed: (pid, x, y, name) => host.axFindNamed(pid, x, y, name),
      // The ladder's later rungs: the private one moves no pointer; the borrowed one does, for one click,
      // only while the person is not using it (the helper checks), and its events are marked as ours.
      inputBy: async (road, pid, input, window) => {
        await this.wait(signal);
        if (signal.aborted) throw cancelled();
        acted();
        const c = await host.inputBy(road, pid, input, window);
        hooks.rung?.({ rung: road, kind: input.kind === "click" && (input.button === "right" || input.count === 2) ? (input.button === "right" ? "right" : "double") : input.kind, ...(c.ms !== undefined ? { ms: c.ms } : {}), keys: input.kind === "keys" });
        hooks.targeted?.(pid);
        return c;
      },
      axSnapshot: async (o) => {
        const s = await host.axSnapshot(o);
        hooks.snapshot?.(s);
        return s;
      },
      axFocused: () => host.axFocused(),
      axAct: async (ref, action, value) => {
        await this.wait(signal);
        if (signal.aborted) throw cancelled();
        acted();
        hooks.acting?.(ref);
        return host.axAct(ref, action, value);
      },
      get deskActions() {
        return host.deskActions;
      },
      // A system-level action the person asked for takes neither their pointer nor their keyboard: held only by a manual pause.
      desk: async (action, o) => {
        await this.wait(signal);
        if (signal.aborted) throw cancelled();
        acted();
        return host.desk(action, o);
      },
      // The session owns the host: a tool closing it would end the session from under itself.
      close: () => {},
    };
  }
}
