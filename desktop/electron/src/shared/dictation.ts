/**
 * Voice in any app (docs/electron-desktop.md#voice-in-any-app), the decisions without Electron: Settings ›
 * Voice's values, how a transcript goes in, what the overlay says and for how long, where a spoken
 * note goes and with what, and the screenshot's size. The recording itself is core's
 * `LiveSession` (src/core/voice.ts). Pure; the tests check them.
 */
import { type Doc, KINDS, type Piece, pieces, type Said } from "../../../../src/web/spoken-edits.ts";
import { MAX_SECONDS, type VoiceLanguageSetting, voiceSetting } from "../core/voice.ts";
import { type HoldKeyId, holdKeyOf } from "./hold-key.ts";
import type { Platform } from "./platform.ts";

// ---------------------------------------------------------------- Settings › Voice

export type VoiceSettings = {
  /** Hold a key in any app to talk into the field in front (off by default). */
  dictation: boolean;
  dictationKey: HoldKeyId;
  /** Hold a second key to send a spoken note to an app of the Space. */
  notes: boolean;
  notesKey: HoldKeyId;
  /** The note's app per Space (connection id → target id), when the Space has several. */
  notesTargets: Record<string, string>;
  /** A screenshot of the display under the pointer goes with the note when its app takes pictures. */
  screenshot: boolean;
  language: VoiceLanguageSetting;
};

export const voiceDefaults = (platform: Platform): VoiceSettings => ({
  dictation: false,
  dictationKey: holdKeyOf(undefined, platform, "dictation"),
  notes: false,
  notesKey: holdKeyOf(undefined, platform, "notes"),
  notesTargets: {},
  screenshot: true,
  language: "",
});

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** The saved values (`features.voice` of desktop-settings.json): never throws, each field on its own. */
export function parseVoiceSettings(raw: unknown, platform: Platform): VoiceSettings {
  const o = isObj(raw) ? raw : {};
  const d = voiceDefaults(platform);
  const targets: Record<string, string> = {};
  if (isObj(o.notesTargets)) for (const [k, v] of Object.entries(o.notesTargets)) if (typeof v === "string" && v.length <= 256 && k.length <= 64) targets[k] = v;
  return {
    dictation: typeof o.dictation === "boolean" ? o.dictation : d.dictation,
    dictationKey: holdKeyOf(o.dictationKey, platform, "dictation"),
    notes: typeof o.notes === "boolean" ? o.notes : d.notes,
    notesKey: holdKeyOf(o.notesKey, platform, "notes"),
    notesTargets: targets,
    screenshot: typeof o.screenshot === "boolean" ? o.screenshot : d.screenshot,
    language: voiceSetting(o.language),
  };
}

export type VoicePatch = Partial<Omit<VoiceSettings, "notesTargets">> & { notesTarget?: { conn: string; target: string } };

/** The values with the patch applied, or null when the patch names another field or a value they refuse. */
export function applyVoicePatch(s: VoiceSettings, patch: unknown, platform: Platform): VoiceSettings | null {
  if (!isObj(patch)) return null;
  const keys = Object.keys(patch);
  const allowed = ["dictation", "dictationKey", "notes", "notesKey", "screenshot", "language", "notesTarget"];
  if (keys.length === 0 || keys.some((k) => !allowed.includes(k))) return null;
  const { notesTarget, ...rest } = patch as VoicePatch;
  let targets = s.notesTargets;
  if (notesTarget !== undefined) {
    if (!isObj(notesTarget) || typeof notesTarget.conn !== "string" || typeof notesTarget.target !== "string") return null;
    targets = { ...targets, [notesTarget.conn]: notesTarget.target };
  }
  const next = parseVoiceSettings({ ...s, ...rest, notesTargets: targets }, platform);
  for (const k of Object.keys(rest)) if (JSON.stringify(next[k as keyof VoiceSettings]) !== JSON.stringify((rest as Record<string, unknown>)[k])) return null;
  return next;
}

/** Both keys on and the same key: the note's key gives way (Settings says so). */
export const keysClash = (s: VoiceSettings) => s.dictation && s.notes && s.dictationKey === s.notesKey;

// ---------------------------------------------------------------- where the words go

/** fn's job (field), the second key's (note), or Settings' "Try it" (nothing is pasted). */
export type Destination = "field" | "note" | "try";

export type Delivery =
  /** A window of this client has the keyboard: the text goes into its focused field. */
  | "own"
  /** Another app is in front and keys can be sent to it: the paste keystroke. */
  | "paste"
  /** Neither (Wayland, no Accessibility, no key hook): the text stays on the clipboard. */
  | "clipboard";

export function delivery(o: { ownFocused: boolean; canPost: boolean }): Delivery {
  if (o.ownFocused) return "own";
  return o.canPost ? "paste" : "clipboard";
}

/** How long a pasted transcript holds the clipboard before what was there comes back. */
export const RESTORE_MS = 800;

/** The earlier clipboard comes back after a paste, unless something else was copied since; text left for the person stays. */
export const restores = (d: Delivery, stillOurs: boolean) => d === "paste" && stillOurs;

/** The paste keystroke's name for the notice. */
export const pasteKeys = (platform: Platform) => (platform === "darwin" ? "⌘V" : "Ctrl+V");

// ---------------------------------------------------------------- the overlay

export type OverlayPhase = "starting" | "listening" | "transcribing" | "review" | "sending" | "kept" | "note";

/** Corrections said while dictating, shown before the words go: struck words can be had back (docs/electron-desktop.md#spoken-corrections). */
export type Review = {
  doc: Doc;
  /** A model is still asked whether there are more. */
  checking: boolean;
  /** The pointer is on the card, or the key is down: the words wait. */
  held: boolean;
  /** Counts up each time the wait starts again. */
  round: number;
  /** How long it waits. */
  ms: number;
};
/** How long a corrected text shows before it goes: shorter when the corrections were on show while the person spoke. */
export const REVIEW_MS = 3000;
export const SEEN_MS = 1500;
/** How long a model may take to find more. */
export const CHECK_MS = 7000;
/** What the person does on the card. */
export type ReviewAct = { kind: "toggle"; mark: number } | { kind: "hold"; on: boolean } | { kind: "go" } | { kind: "asSaid" };
export function reviewAct(raw: unknown): ReviewAct | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (r.kind === "toggle") return Number.isInteger(r.mark) ? { kind: "toggle", mark: r.mark as number } : null;
  if (r.kind === "hold") return { kind: "hold", on: r.on === true };
  return r.kind === "go" || r.kind === "asSaid" ? { kind: r.kind } : null;
}
/** The corrections the Space's model named; what is not in their form is left out. */
export function saidOf(answer: unknown): Said[] {
  const edits = (answer as { edits?: unknown } | null)?.edits;
  if (!Array.isArray(edits)) return [];
  return edits.flatMap((e: unknown) => {
    const r = (e ?? {}) as Record<string, unknown>;
    const kind = KINDS.find((k) => k === r.kind);
    return kind && typeof r.old === "string" && typeof r.now === "string" && typeof r.said === "string" ? [{ kind, old: r.old, now: r.now, said: r.said }] : [];
  });
}

export type OverlayState = {
  dest: Destination;
  phase: OverlayPhase;
  /** The listening Space's name. */
  space?: string;
  /** A note's app, in the client's language. */
  app?: string;
  /** The live transcript (the note's words once kept). */
  text: string;
  /** It with the corrections said so far made, while the person speaks and until all the words are in. */
  live?: Doc;
  /** When the microphone opened (ms since the epoch). */
  startedAt?: number;
  /** How long the recording may be. */
  maxSeconds?: number;
  /** The meter's history, 0…1, newest last. */
  levels: number[];
  /** What the app called what it kept ("Order #12"). */
  label?: string;
  /** A screenshot goes with the note. */
  shot?: boolean;
  /** A note's message (phase "note"); `clipboard` when the text waits there. */
  message?: string;
  clipboard?: boolean;
  /** The key cap in the footer; absent for `--dictate` and Try it. */
  keyCap?: string;
  /** Started by `--dictate`: running it again stops. */
  toggle?: boolean;
  /** Phase "review". */
  review?: Review;
};

/** The overlay as drawn: every word already in the client's language. */
export type OverlayView = {
  tone: "field" | "note" | "warn" | "ok";
  badge: string;
  detail?: string;
  /** The Screenshot mark beside the badge. */
  mark?: string;
  space?: string;
  startedAt?: number;
  maxSeconds?: number;
  levels: number[];
  /** The words, or the placeholder when `placeholder`. */
  words: string;
  placeholder: boolean;
  dim: boolean;
  keyCap?: string;
  footer?: string;
  /** The meter becomes a running line. */
  progress: boolean;
  /** The words as they come, with the corrections drawn into them. */
  live?: Piece[];
  /** The corrections, drawn into the words, with what can be done about them. */
  review?: { pieces: Piece[]; off: { mark: number; label: string; old: string; now: string }[]; undo: string; go: string; asSaid?: string; checking: boolean; held: boolean; round: number; ms: number };
};

export type OverlayWords = {
  badgeField: string;
  badgeFieldDetail: string;
  badgeNote: (app: string) => string;
  badgeNoteUnknown: string;
  badgeTry: string;
  badgeTryDetail: string;
  shotMark: string;
  speakNow: string;
  letGoInsert: string;
  letGoSend: (app: string) => string;
  letGoSendUnknown: string;
  tryFooter: string;
  toggleFooter: string;
  transcribing: string;
  checking: string;
  reviewHint: string;
  reviewUndo: string;
  reviewRedo: (old: string, now: string) => string;
  reviewAsSaid: string;
  insertNow: string;
  sendNow: string;
  sending: (app: string) => string;
  sendingUnknown: string;
  kept: (app: string, label: string | undefined, shot: boolean) => string;
};

/** The timer warns of the recording's end in its last ten seconds. */
export const timerWarns = (elapsed: number, max = MAX_SECONDS) => elapsed >= max - 10;
export function elapsedLabel(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${s % 60 < 10 ? "0" : ""}${s % 60}`;
}

/** How much of the live transcript shows: within three lines (the clamp would cut the newest words); a CJK character counts twice. */
export const OVERLAY_UNITS = 150;

const wideChar = (c: string | undefined) => {
  if (!c) return false;
  const v = c.codePointAt(0)!;
  return (v >= 0x2e80 && v <= 0x9fff) || (v >= 0xf900 && v <= 0xfaff) || (v >= 0xff00 && v <= 0xffef);
};

/** The end of `text` within `units`: what is being said, cut at a word when one ends near the cut. */
export function tailUnits(text: string, units = OVERLAY_UNITS): string {
  const chars = [...text.trim()];
  let used = 0;
  let start = chars.length;
  while (start > 0) {
    const cost = wideChar(chars[start - 1]) ? 2 : 1;
    if (used + cost > units) break;
    used += cost;
    start--;
  }
  if (start === 0) return chars.join("");
  let kept = chars.slice(start);
  const space = kept.slice(0, Math.max(1, Math.floor(units / 6))).indexOf(" ");
  if (space >= 0) kept = kept.slice(space + 1);
  return `…${kept.join("")}`;
}

export function overlayView(s: OverlayState, w: OverlayWords): OverlayView {
  const note = s.dest === "note";
  const badge = s.dest === "field" ? w.badgeField : s.dest === "try" ? w.badgeTry : s.app ? w.badgeNote(s.app) : w.badgeNoteUnknown;
  const detail = s.dest === "field" ? w.badgeFieldDetail : s.dest === "try" ? w.badgeTryDetail : undefined;
  const live = s.phase === "starting" || s.phase === "listening";
  const base = {
    badge,
    ...(detail ? { detail } : {}),
    ...(note && s.shot && (live || s.phase === "transcribing" || s.phase === "sending") ? { mark: w.shotMark } : {}),
    ...(s.space ? { space: s.space } : {}),
    ...(s.startedAt !== undefined && s.phase !== "kept" && s.phase !== "note" && s.phase !== "review" ? { startedAt: s.startedAt, ...(s.maxSeconds !== undefined ? { maxSeconds: s.maxSeconds } : {}) } : {}),
    levels: s.levels,
  };
  if (s.phase === "note") return { ...base, tone: "warn", words: s.message ?? "", placeholder: false, dim: false, progress: false };
  if (s.phase === "kept") return { ...base, tone: "ok", badge: w.kept(s.app ?? "", s.label, !!s.shot), words: tailUnits(s.text), placeholder: false, dim: false, progress: false };
  if (s.phase === "review" && s.review) {
    const { doc, checking, held, round, ms } = s.review;
    const on = doc.marks.some((m) => m.on);
    return {
      ...base,
      tone: note ? "note" : "field",
      words: doc.text,
      placeholder: false,
      dim: false,
      progress: false,
      footer: checking ? w.checking : on ? w.reviewHint : "",
      review: {
        pieces: pieces(doc),
        off: doc.marks.flatMap((m, mark) => (m.on ? [] : [{ mark, old: m.old.trim(), now: m.now.trim() || (m.now ? "↵" : ""), label: w.reviewRedo(m.old.trim(), m.now.trim() || (m.now ? "↵" : "")) }])),
        undo: w.reviewUndo,
        go: note ? w.sendNow : w.insertNow,
        ...(on ? { asSaid: w.reviewAsSaid } : {}),
        checking,
        held,
        round,
        ms,
      },
    };
  }
  const words = tailUnits(s.text);
  const footer = live
    ? s.toggle
      ? w.toggleFooter
      : s.dest === "try"
        ? w.tryFooter
        : s.dest === "field"
          ? w.letGoInsert
          : s.app
            ? w.letGoSend(s.app)
            : w.letGoSendUnknown
    : s.phase === "transcribing"
      ? w.transcribing
      : s.app
        ? w.sending(s.app)
        : w.sendingUnknown;
  return {
    ...base,
    tone: note ? "note" : "field",
    words: words || w.speakNow,
    placeholder: !words,
    ...(s.live?.text ? { live: pieces(s.live) } : {}),
    dim: !live,
    ...(live && s.keyCap && !s.toggle ? { keyCap: s.keyCap } : {}),
    footer,
    progress: !live,
  };
}

/** How long a result stays (ms): a kept note 2.5 s, a note 4 s, 6 s when the text waits on the clipboard. */
export function shows(s: Pick<OverlayState, "phase" | "clipboard">): number | null {
  if (s.phase === "kept") return 2500;
  if (s.phase === "note") return s.clipboard ? 6000 : 4000;
  return null;
}

/** The levels the meter keeps (it draws each on both sides of its middle), and how often they move (at most 20 times a second). */
export const METER_BARS = 48;
export const LEVEL_MS = 50;

/** A buffer's RMS (0…1 of full scale) as the meter's 0…1: −50 dB is silence, −10 dB full. */
export function meterLevel(rms: number): number {
  const db = 20 * Math.log10(Math.max(rms, 0.00001));
  return Math.min(1, Math.max(0, (db + 50) / 40));
}

/** A louder sample is taken almost at once, a quieter one eased toward. */
export const smooth = (previous: number, sample: number) => previous + (sample - previous) * (sample > previous ? 0.7 : 0.25);

/** The meter's history: the newest level last, the oldest dropped. */
export function pushLevel(levels: readonly number[], level: number, count = METER_BARS): number[] {
  const all = [...levels, Math.min(1, Math.max(0, level))].slice(-count);
  return [...Array<number>(Math.max(0, count - all.length)).fill(0), ...all];
}

// ---------------------------------------------------------------- spoken notes (GET /api/capture, docs/events.md#capture)

export type CaptureTarget = { id: string; title: string; i18n?: Record<string, { title?: string }>; kinds?: string[]; peer?: string };

/** `GET /api/capture`'s `textTargets`: the places that take words. A Space older than the text kind has none. */
export function textTargets(body: unknown): CaptureTarget[] {
  const list = isObj(body) && Array.isArray(body.textTargets) ? body.textTargets : [];
  const out: CaptureTarget[] = [];
  for (const t of list) {
    if (!isObj(t) || typeof t.id !== "string" || !t.id || t.id.length > 256) continue;
    out.push({
      id: t.id,
      title: typeof t.title === "string" && t.title ? t.title : t.id,
      ...(isObj(t.i18n) ? { i18n: t.i18n as Record<string, { title?: string }> } : {}),
      ...(Array.isArray(t.kinds) ? { kinds: t.kinds.filter((k): k is string => typeof k === "string") } : {}),
      ...(typeof t.peer === "string" ? { peer: t.peer } : {}),
    });
  }
  return out;
}

/** A target's name in the client's language. */
export const targetTitle = (t: CaptureTarget, lang: string) => t.i18n?.[lang]?.title || t.title;

/** Every Space's own target: an order for its Director (docs/orders.md#the-capture-target), the spoken note's default. */
export const ORDERS_TARGET = "space/order";

/** The note's app: the one chosen for this Space while it still takes words, else Orders when the Space has it, else the first. */
export const captureTarget = (targets: readonly CaptureTarget[], chosen: string | undefined) => targets.find((t) => t.id === chosen) ?? targets.find((t) => t.id === ORDERS_TARGET) ?? targets[0];

/** A target that takes pictures as well as words. */
export const takesImage = (t: CaptureTarget) => !!t.kinds?.includes("image");

export const capturePath = (kind: "text" | "image", target: string) => `/api/capture/${kind}?to=${encodeURIComponent(target)}`;

/** The note as the text route takes it; `id` stays the same on a retry. */
export const captureBody = (text: string, id: string) => ({ text, via: "voice", id });

/** The target kept it: a 2xx answer that does not say `ok: false`. */
export const kept = (answer: unknown) => !(isObj(answer) && answer.ok === false);

export const answerLabel = (answer: unknown) => (isObj(answer) && typeof answer.label === "string" && answer.label.trim() ? answer.label.trim() : undefined);

export type Route = "image" | "text";

/** One request with the picture when the target takes both and a picture is in hand; else the words alone. */
export const route = (t: CaptureTarget, shot: boolean): Route => (shot && takesImage(t) ? "image" : "text");

/**
 * What follows a failed try: the image route refused the picture (400, 404, 413) → the words once
 * through the text route with the same id; a network error → the same route once more; else
 * nothing (the note goes to the clipboard).
 */
export function nextRoute(failure: { network: boolean; status: number }, r: Route, retried: boolean): Route | null {
  if (r === "image" && [400, 404, 413].includes(failure.status)) return "text";
  if (!retried && failure.network) return r;
  return null;
}

/** The overlay's note after sending failed: the words are on the clipboard instead. */
export const failReason = (reason: string) => reason.trim().replace(/[.。]+$/, "");

// ---------------------------------------------------------------- the screenshot with a note

/** The largest JPEG sent: well under the 4 MiB cap on the whole call. */
export const SHOT_BUDGET = 3 * 1024 * 1024;
/** How long a send waits for a picture still being taken; past that the words go alone. */
export const SHOT_WAIT_MS = 1500;
/** Tried in order until one fits the budget: quality first, then size. */
export const SHOT_STEPS: { longSide: number; quality: number }[] = [
  { longSide: 2560, quality: 80 },
  { longSide: 2560, quality: 65 },
  { longSide: 2048, quality: 60 },
  { longSide: 1600, quality: 55 },
  { longSide: 1280, quality: 50 },
];

/** `width` × `height` scaled down so the longest side is at most `longSide`; never up. */
export function shotSize(width: number, height: number, longSide: number): { width: number; height: number } {
  const long = Math.max(width, height);
  if (long <= longSide || long <= 0) return { width: Math.max(width, 1), height: Math.max(height, 1) };
  const k = longSide / long;
  return { width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)) };
}

/** The first encoding within the budget; null when none fits (the note then goes without it). */
export function firstFitting<T extends { length: number }>(encode: (step: { longSide: number; quality: number }) => T | null, steps = SHOT_STEPS): T | null {
  for (const s of steps) {
    const data = encode(s);
    if (data && data.length > 0 && data.length <= SHOT_BUDGET) return data;
  }
  return null;
}

/** This press takes a screenshot: a note, with the setting on and (macOS) Screen Recording granted. */
export const takesShot = (dest: Destination, enabled: boolean, granted: boolean) => dest === "note" && enabled && granted;

// ---------------------------------------------------------------- whether a Space can transcribe

/** `GET /api/voice` answers, kept a minute per Space; a request that failed is not kept, and a failed recording forgets it. */
export class VoiceProbes {
  private readonly answers = new Map<string, { at: number; transcribe: boolean }>();
  constructor(private readonly ttlMs = 60_000) {}
  get(conn: string, now: number): boolean | undefined {
    const a = this.answers.get(conn);
    return a && now - a.at < this.ttlMs ? a.transcribe : undefined;
  }
  set(conn: string, transcribe: boolean, now: number): void {
    this.answers.set(conn, { at: now, transcribe });
  }
  forget(conn: string): void {
    this.answers.delete(conn);
  }
}
