import { isOn } from "../terminal/config.ts";
import { DEFAULT_END_SILENCE_MS } from "./gemini.ts";

/**
 * Live Desk configuration: `SPACE_LIVEDESK_*` in the workspace .env (docs/livedesk.md#configuration).
 *
 *   SPACE_LIVEDESK=0                 1 = on; off by default, a model that acts on the screen is opt-in
 *   SPACE_LIVEDESK_MODEL=            provider/model of a gateway model of kind realtime
 *   SPACE_LIVEDESK_IDLE=2m           a session with no speech either way and no action for this long ends; 0 = never
 *   SPACE_LIVEDESK_MAX=30m           no session runs longer (a realtime session costs by the minute)
 *   SPACE_LIVEDESK_DENY_APPS=        comma separated app names or bundle ids, added to the built-in list
 *   SPACE_LIVEDESK_VIEW_ONLY=0       1 = it watches and talks, never acts
 *   SPACE_LIVEDESK_FOREGROUND=0      1 = it may take the person's pointer and keyboard when the background cannot do a step
 *   SPACE_LIVEDESK_PRIVATE_INPUT=1   0 = a background click never takes the private macOS route (SkyLight's post to one app)
 *   SPACE_LIVEDESK_BORROW_POINTER=1  0 = a background click never borrows the idle pointer for one click
 *   SPACE_LIVEDESK_BRIEF_FRONT=1     0 = a window that is not in front is never brought forward briefly for keys, a page's scroll or a drag
 *   SPACE_LIVEDESK_OPERATOR_MODEL=   provider/model of a gateway chat model with vision and tools on an openai base: the Operator
 *   SPACE_LIVEDESK_OPERATOR=         0 = the voice model acts on the screen itself (single-model mode); default on when an Operator model is set
 *   SPACE_LIVEDESK_OPERATOR_EFFORT=  the Operator's reasoning_effort (minimal, low, medium, high); empty = the model's default
 *   SPACE_LIVEDESK_END_SILENCE_MS=1200  the pause in ms that ends the person's turn (the vendor's VAD); 0 = the vendor's default (about 800)
 *   SPACE_LIVEDESK_VOICE=auto        realtime, cascade, or auto: the realtime model when one resolves, else the cascade when its model is set
 *   SPACE_LIVEDESK_CASCADE_MODEL=    provider/model of a gateway chat model on an openai base: the cascade's (speech recognition, it, speech synthesis)
 *   SPACE_LIVEDESK_CASCADE_VISION=1  0 = the cascade sends no pictures (a text-only model)
 *   SPACE_LIVEDESK_CASCADE_SPEAK=1   0 = the cascade answers in captions only, no speech synthesis
 *   SPACE_LIVEDESK_CASCADE_EFFORT=   the cascade model's reasoning_effort, as the Operator's
 *   SPACE_LIVEDESK_CASCADE_LIVE=1    0 = the cascade transcribes each utterance whole, never through a live session (captions while speaking)
 *   SPACE_LIVEDESK_TRACE=0           1 = each session's trace to <data dir>/livedesk/trace/<session id>.jsonl, the newest 20 kept
 *   SPACE_LIVEDESK_FAKE=0            1 = a dry run: a scripted model and a desk that records only (fake_model.ts); turns Live Desk on
 *
 * Parsed the way desktop/config.ts parses its own: a bad value is replaced by the default with a warning,
 * and the Server keeps running.
 */

export type LivedeskConfig = {
  enabled: boolean;
  /** `provider/model` as the gateway names it; empty = the gateway's first realtime model, if any (model.ts decides). */
  model: string;
  /** 0 = never. */
  idleMs: number;
  maxMs: number;
  /** The built-in list, then the operator's own, without repeats. */
  denyApps: string[];
  viewOnly: boolean;
  /**
   * The person allowed the assistant to use the real pointer and keyboard (docs/livedesk.md#two-pointers):
   * on the model's explicit ask, or on a machine with no background input. Off: it acts only in the
   * background (accessibility actions, input sent to one app), never taking the person's pointer or focus.
   */
  foreground: boolean;
  /**
   * The click ladder's later rungs (docs/livedesk.md#two-pointers), each on unless set to 0: the private
   * route (SkyLight's post to one app's pid, a private macOS interface that an update may break) and
   * borrowing the person's pointer for one click while they are not using it.
   */
  privateInput: boolean;
  borrowPointer: boolean;
  /**
   * The brief front (docs/livedesk.md#brief-front), on unless set to 0: a target window that is not in front is
   * brought forward for the lines the covered road cannot do, and what was in front is put back. Off: those
   * lines are refused with the reason (a page's scroll is sent and QUEUED, as before).
   */
  briefFront: boolean;
  /** The dry run (docs/livedesk.md#trying-it-without-a-model): no model, no key, no screen touched. */
  fake: boolean;
  /**
   * The Operator (docs/livedesk.md#the-operator): `provider/model` of the vision model that acts on the screen
   * for the voice model, empty when none is set; `operator` false when SPACE_LIVEDESK_OPERATOR=0 keeps the old
   * single-model mode although one is set; `operatorEffort` its reasoning effort, empty for the model's default.
   */
  operatorModel: string;
  operator: boolean;
  operatorEffort: string;
  /** The pause that ends the person's turn, for the realtime model's voice activity detection (gemini.ts `LiveTuning`); 0 = the vendor's default. The cascade's endpointer uses it too (0 = 800 ms). */
  endSilenceMs: number;
  /** Which voice (docs/livedesk.md#cascade): `auto` the realtime model when one resolves, else the cascade when `cascadeModel` is set. */
  voice: VoiceMode;
  /** The cascade's chat model, `provider/model`; empty when none is set. */
  cascadeModel: string;
  /** The cascade sends pictures (off for a text-only model). */
  cascadeVision: boolean;
  /** The cascade speaks (off: captions only). */
  cascadeSpeak: boolean;
  cascadeEffort: string;
  /** The cascade hears through the speech layer's live sessions when a live provider can be used (off: whole-utterance transcription only). */
  cascadeLive: boolean;
};

export const VOICE_MODES = ["auto", "realtime", "cascade"] as const;
export type VoiceMode = (typeof VOICE_MODES)[number];

export type LivedeskLoad = { config: LivedeskConfig; warnings: string[] };

/**
 * Apps a model must never type into or act on (docs/livedesk.md#interrupts-and-safety): password managers,
 * Keychain Access, System Settings. Names as macOS and Linux show them, and their bundle ids.
 */
export const BUILTIN_DENY_APPS: readonly string[] = [
  "1Password",
  "1Password 7",
  "com.1password.1password",
  "com.agilebits.onepassword7",
  "Bitwarden",
  "com.bitwarden.desktop",
  "KeePassXC",
  "org.keepassxc.keepassxc",
  "Dashlane",
  "LastPass",
  "Enpass",
  "Passwords",
  "com.apple.Passwords",
  "Keychain Access",
  "com.apple.keychainaccess",
  "Seahorse",
  "org.gnome.seahorse.Application",
  "System Settings",
  "System Preferences",
  "com.apple.systempreferences",
  "com.apple.Settings",
];

/**
 * The Operator's step picture (docs/livedesk.md#the-operators-budget): asked of the helper this wide, then
 * re-encoded here at this JPEG quality (`Bun.Image`, about 4 ms) before it goes to the model. Measured on
 * 2026-12-16 (`bun run livedesk-bench`): the model bills every picture at the same 1,066 tokens whatever its
 * size, so the bytes only cost the upload, and from this Mac that was 2.4 s for the 243 KB request of a
 * 1280 px picture at the helper's 0.85 against 1.2 s at 1024 px and 70 (127 KB) and 0.7 s at 768 px and 60;
 * whole requests 3.0 to 4.4 s against 1.4 to 2.5 s. The clicks it chose on 11 and 12 px labels landed in
 * the same elements at 1024 as at 1280 (5 targets, 2 to 28 grid units off at 1280, 8 to 19 at 1024); 768
 * was as good on those but not taken, the margin for smaller text being thin.
 */
export const OPERATOR_SHOT_WIDTH = 1024;
export const OPERATOR_SHOT_QUALITY = 70;

export const DEFAULT_LIVEDESK_IDLE_MS = 2 * 60_000;
export const DEFAULT_LIVEDESK_MAX_MS = 30 * 60_000;
/** Shorter than this would end a session while the person is still reading the screen. */
const MIN_IDLE_MS = 10_000;
const MIN_MAX_MS = 60_000;
/** A longer session is one nobody remembered to stop. */
const MAX_MAX_MS = 4 * 3_600_000;
/** `provider/model`, as the gateway names its models. */
const MODEL_PATTERN = /^[A-Za-z0-9][\w.-]*\/[\w.:@-]+$/;

/** Shorter cuts the person's words into pieces (the capabilities page: 100 to 200 ms "splits utterances"); longer makes every answer wait. */
const MIN_END_SILENCE_MS = 200;
const MAX_END_SILENCE_MS = 5000;

/** OpenAI's `reasoning_effort` values (Gemini maps them to its thinking levels; not every model takes every one). */
const EFFORTS = ["none", "minimal", "low", "medium", "high"];

/** `90s`, `2m`, `1h`, or plain seconds; undefined when it is none of them. */
export function parseDuration(raw: string): number | undefined {
  const m = raw.trim().match(/^(\d+(?:\.\d+)?)\s*(s|m|h)?$/);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Math.round(m[2] === "m" ? n * 60_000 : m[2] === "h" ? n * 3_600_000 : n * 1000);
}

/** A switch that is on unless set off. */
const isOff = (raw: string | undefined) => /^(0|false|no|off)$/i.test((raw ?? "").trim());

export function loadLivedeskConfig(env: Record<string, string | undefined> = process.env): LivedeskLoad {
  const warnings: string[] = [];

  let model = env.SPACE_LIVEDESK_MODEL?.trim() ?? "";
  if (model && !MODEL_PATTERN.test(model)) {
    warnings.push(`SPACE_LIVEDESK_MODEL "${model}" is not provider/model; using the gateway's realtime model`);
    model = "";
  }

  let idleMs = DEFAULT_LIVEDESK_IDLE_MS;
  const rawIdle = env.SPACE_LIVEDESK_IDLE?.trim();
  if (rawIdle) {
    const ms = parseDuration(rawIdle);
    if (ms === 0) idleMs = 0;
    else if (ms !== undefined && ms >= MIN_IDLE_MS) idleMs = ms;
    else warnings.push(`SPACE_LIVEDESK_IDLE "${rawIdle}" is not a duration of at least 10s (90s, 2m, 0); using 2m`);
  }

  let maxMs = DEFAULT_LIVEDESK_MAX_MS;
  const rawMax = env.SPACE_LIVEDESK_MAX?.trim();
  if (rawMax) {
    const ms = parseDuration(rawMax);
    if (ms !== undefined && ms >= MIN_MAX_MS && ms <= MAX_MAX_MS) maxMs = ms;
    else warnings.push(`SPACE_LIVEDESK_MAX "${rawMax}" is not a duration from 1m to 4h; using 30m`);
  }

  const fake = isOn(env.SPACE_LIVEDESK_FAKE);

  let operatorModel = env.SPACE_LIVEDESK_OPERATOR_MODEL?.trim() ?? "";
  if (operatorModel && !MODEL_PATTERN.test(operatorModel)) {
    warnings.push(`SPACE_LIVEDESK_OPERATOR_MODEL "${operatorModel}" is not provider/model; no Operator`);
    operatorModel = "";
  }
  let operatorEffort = env.SPACE_LIVEDESK_OPERATOR_EFFORT?.trim().toLowerCase() ?? "";
  if (operatorEffort && !EFFORTS.includes(operatorEffort)) {
    warnings.push(`SPACE_LIVEDESK_OPERATOR_EFFORT "${operatorEffort}" is not one of ${EFFORTS.join(", ")}; using the model's default`);
    operatorEffort = "";
  }

  let voice: VoiceMode = "auto";
  const rawVoice = env.SPACE_LIVEDESK_VOICE?.trim().toLowerCase() ?? "";
  if (rawVoice) {
    const mode = VOICE_MODES.find((m) => m === rawVoice);
    if (mode) voice = mode;
    else warnings.push(`SPACE_LIVEDESK_VOICE "${rawVoice}" is not one of ${VOICE_MODES.join(", ")}; using auto`);
  }
  let cascadeModel = env.SPACE_LIVEDESK_CASCADE_MODEL?.trim() ?? "";
  if (cascadeModel && !MODEL_PATTERN.test(cascadeModel)) {
    warnings.push(`SPACE_LIVEDESK_CASCADE_MODEL "${cascadeModel}" is not provider/model; no cascade`);
    cascadeModel = "";
  }
  let cascadeEffort = env.SPACE_LIVEDESK_CASCADE_EFFORT?.trim().toLowerCase() ?? "";
  if (cascadeEffort && !EFFORTS.includes(cascadeEffort)) {
    warnings.push(`SPACE_LIVEDESK_CASCADE_EFFORT "${cascadeEffort}" is not one of ${EFFORTS.join(", ")}; using the model's default`);
    cascadeEffort = "";
  }

  let endSilenceMs = DEFAULT_END_SILENCE_MS;
  const rawSilence = env.SPACE_LIVEDESK_END_SILENCE_MS?.trim();
  if (rawSilence) {
    const n = Number(rawSilence);
    if (Number.isInteger(n) && (n === 0 || (n >= MIN_END_SILENCE_MS && n <= MAX_END_SILENCE_MS))) endSilenceMs = n;
    else warnings.push(`SPACE_LIVEDESK_END_SILENCE_MS "${rawSilence}" is not 0 or whole milliseconds from ${MIN_END_SILENCE_MS} to ${MAX_END_SILENCE_MS}; using ${DEFAULT_END_SILENCE_MS}`);
  }

  // The operator's list only adds: the built-in one cannot be emptied from the .env.
  const own = (env.SPACE_LIVEDESK_DENY_APPS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const seen = new Set<string>();
  const denyApps = [...BUILTIN_DENY_APPS, ...own].filter((a) => {
    const k = a.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  return {
    // The dry run is a way to see Live Desk at all: it needs no second switch.
    config: { enabled: isOn(env.SPACE_LIVEDESK) || fake, model, idleMs, maxMs, denyApps, viewOnly: isOn(env.SPACE_LIVEDESK_VIEW_ONLY), foreground: isOn(env.SPACE_LIVEDESK_FOREGROUND), privateInput: !isOff(env.SPACE_LIVEDESK_PRIVATE_INPUT), borrowPointer: !isOff(env.SPACE_LIVEDESK_BORROW_POINTER), briefFront: !isOff(env.SPACE_LIVEDESK_BRIEF_FRONT), fake, operatorModel, operator: !isOff(env.SPACE_LIVEDESK_OPERATOR), operatorEffort, endSilenceMs, voice, cascadeModel, cascadeVision: !isOff(env.SPACE_LIVEDESK_CASCADE_VISION), cascadeSpeak: !isOff(env.SPACE_LIVEDESK_CASCADE_SPEAK), cascadeEffort, cascadeLive: !isOff(env.SPACE_LIVEDESK_CASCADE_LIVE) },
    warnings,
  };
}
