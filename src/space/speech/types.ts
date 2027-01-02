import type { PriceBasis } from "../runtimes/types.ts";
import type { FailureKind } from "../model/failure.ts";

/**
 * The speech layer's data model (docs/speech.md): one Space contract, providers registered by kind in
 * `providers.yaml`, one adapter per kind that declares what it can do.
 */

/** What a provider can do. `clone` is declared by kinds that can, and has no Space route yet. */
export const SPEECH_CAPABILITIES = ["transcribe", "live", "speak", "clone"] as const;
export type SpeechCapability = (typeof SPEECH_CAPABILITIES)[number];

/** The capabilities a default and a fallback list are given for; `live` falls back to `asr`'s when not set. */
export const SPEECH_ROLES = ["asr", "tts", "live"] as const;
export type SpeechRole = (typeof SPEECH_ROLES)[number];
export const ROLE_CAPABILITY: Record<SpeechRole, SpeechCapability> = { asr: "transcribe", tts: "speak", live: "live" };

export const SPEECH_KINDS = ["voice-studio", "speech-server", "openai-compatible", "minimax", "gemini", "dashscope"] as const;
export type SpeechKind = (typeof SPEECH_KINDS)[number];

/** The capabilities of each kind, known without calling it, so the file can be checked when it loads. */
export const KIND_CAPABILITIES: Record<SpeechKind, readonly SpeechCapability[]> = {
  "voice-studio": ["transcribe", "live", "speak"],
  "speech-server": ["transcribe", "live", "speak"],
  "openai-compatible": ["transcribe", "speak"],
  minimax: ["transcribe", "speak"],
  gemini: ["live"],
  // Reserved: a file naming it loads, the provider is off (docs/speech.md#later).
  dashscope: [],
};

export const PROVIDER_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
export const TAG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** A voice as a provider names it: `zh-Xinran_woman`, `alloy`, `Chinese (Mandarin)_News_Anchor`. */
export const VOICE_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}._ ()-]{0,79}$/u;

export type Price = { transcribePerMinute?: number; speakPerMillionChars?: number };

export type VoiceStudioSpec = {
  name: string;
  kind: "voice-studio";
  /** The app that provides `transcribe` and `speak`; default `voice-studio`. */
  app: string;
  /** The peer it runs on; absent: this space when the app is here, else the one peer that provides it. */
  machine?: string;
};

/**
 * A speech server reached at its own addresses (docs/speech.md#speech-server): any server that speaks
 * the speech-server interface, the voice-studio app being the one that exists.
 */
export type SpeechServerSpec = {
  name: string;
  kind: "speech-server";
  /** In order of preference: the first that proves it is the server is used. */
  addresses: SpeechServerAddress[];
  /** The variable that holds the server's token. */
  apiKeyEnv: string;
  /** The token read from `apiKeyEnv` at load; never written anywhere. */
  token?: string;
};

export type SpeechServerAddress = {
  /** The base URL without a trailing slash: `http://192.168.3.48:8920`, `https://voice.example.com/studio`. */
  url: string;
  /** `host[:port]`, what status and the ledger show. */
  host: string;
  /** The host is loopback, private-range, link-local or a `.local` / `.home.arpa` name: plain http is allowed, the probe is short. */
  local: boolean;
  /** The variable that holds an access layer's headers for this address (`CF-Access-Client-Id: …; CF-Access-Client-Secret: …`); https only. */
  headersEnv?: string;
  /** Those headers, read at load. */
  headers?: Record<string, string>;
  /** Why this address is never tried (its `headersEnv` is empty or unreadable). */
  off?: string;
};

export type OpenAiSpec = {
  name: string;
  kind: "openai-compatible";
  /** Base URL, without a trailing slash; `/audio/transcriptions` and `/audio/speech` are under it. */
  url: string;
  apiKeyEnv?: string;
  /** The key read from `apiKeyEnv` at load; never written anywhere. */
  apiKey?: string;
  asrModel: string;
  ttsModel: string;
  voice?: string;
  voices?: string[];
  selfHosted: boolean;
  responseFormat?: "json" | "verbose_json";
  price?: Price;
  /**
   * Through the built-in model gateway (`space`, docs/model-gateway.md#speech)
   * and the provider behind it; the models are then `<provider>/<model>`, and the address and the
   * key are the gateway's, so a key is configured once, in gateway.yaml.
   */
  gateway?: { via: "space"; provider: string };
};

/**
 * MiniMax's own speech API (docs/speech.md#kinds): `/v1/t2a_v2` and `/v1/speech_to_text` under its
 * host. Through the built-in model gateway's provider (`gateway: space`, `provider:`) the key and the
 * host are that provider's, read when a call is made; the call itself does not pass through the gateway.
 */
export type MinimaxSpec = {
  name: string;
  kind: "minimax";
  /** The API's origin (`https://api.minimaxi.com`, `https://api.minimax.io`); "" through a gateway provider. */
  url: string;
  apiKeyEnv?: string;
  /** The key read from `apiKeyEnv` at load; never written anywhere. */
  apiKey?: string;
  asrModel: string;
  ttsModel: string;
  voice?: string;
  voices?: string[];
  price?: Price;
  gateway?: { via: "space"; provider: string };
};

/**
 * Google's Live API transcription model (docs/speech.md#gemini): live only, its frames translated into the
 * Space's live protocol by `gemini.ts`. A cloud API, unpriced.
 */
export type GeminiSpec = {
  name: string;
  kind: "gemini";
  /** The variable that holds the key; default `GEMINI_API_KEY`. */
  apiKeyEnv: string;
  /** The key read from `apiKeyEnv` at load; never written anywhere. */
  apiKey?: string;
  /** The Live API model, without `models/`: default `gemini-transcribe-live-1`. */
  model: string;
  /** The Live API's socket (`wss://…BidiGenerateContent`); a test or a proxy may give another. "" through a gateway provider. */
  url: string;
  /** The built-in model gateway's provider whose key and socket it uses, read when a session starts; `apiKeyEnv` is then "". */
  gateway?: { via: "space"; provider: string };
};

export type DashscopeSpec = { name: string; kind: "dashscope"; apiKeyEnv?: string };

export type ProviderSpec = VoiceStudioSpec | SpeechServerSpec | OpenAiSpec | MinimaxSpec | GeminiSpec | DashscopeSpec;

export type SpeechConfig = {
  providers: ProviderSpec[];
  /** Per role, the provider a call goes to when it names none; a role without one has no provider. */
  default: Partial<Record<SpeechRole, string>>;
  /** Per role, the providers tried after the first choice, in order. */
  fallback: Partial<Record<SpeechRole, string[]>>;
  /** One voice name, each provider's own voice: `narrator: { gpu: en-Frank_man, openai: onyx }`. */
  voices: Record<string, Record<string, string>>;
  /** Providers kept in the file but off, with the reason (a missing key, a kind not built yet). */
  off: Record<string, string>;
  /** The person's own words a recognizer gets wrong (`terms:`), added to their dictation's context; absent: none. */
  terms?: string[];
};

/** The longest `context` a request or a live `start` carries: what voice-studio's Qwen3-ASR takes. */
export const MAX_CONTEXT_CHARS = 300;

/**
 * The context a person's dictation is sent with (docs/speech.md#terms): the Space's terms whole,
 * then the client's own context without the terms it repeats (case-insensitively), never longer than
 * `MAX_CONTEXT_CHARS`. When it does not fit, the client's part is cut at a separator (a comma, else a
 * space), never inside a word: a word cut in two would bias the recognizer towards a word nobody said.
 * "" when there is nothing, so the caller can leave the field out.
 */
export function speechContext(terms: readonly string[], context: string, max = MAX_CONTEXT_CHARS): string {
  // providers.yaml keeps the terms within the limit; should a caller pass more, they are cut the same way.
  const base = cut([...terms], max);
  const own = context.trim();
  const parts = own.split(/\s*[,，]\s*/).filter(Boolean);
  if (!base) return own.length <= max ? own : cut(parts, max);
  const known = new Set(terms.map((t) => t.toLowerCase()));
  const rest = parts.filter((p) => !known.has(p.toLowerCase()));
  // Nothing repeated: the client's text as it wrote it; else its other parts.
  const text = rest.length === parts.length ? own : rest.join(", ");
  if (!text) return base;
  const room = max - base.length - 2;
  if (text.length <= room) return `${base}, ${text}`;
  const tail = room > 0 ? cut(rest, room) : "";
  return tail ? `${base}, ${tail}` : base;
}

/** The leading parts that fit in `room` (joined by `, `), then as many whole words of the first one that does not fit. */
function cut(parts: string[], room: number): string {
  let out = "";
  for (const part of parts) {
    const next = out ? `${out}, ${part}` : part;
    if (next.length <= room) {
      out = next;
      continue;
    }
    let words = "";
    for (const word of part.split(/\s+/)) {
      const longer = words ? `${words} ${word}` : word;
      if ((out ? out.length + 2 : 0) + longer.length > room) break;
      words = longer;
    }
    return words ? (out ? `${out}, ${words}` : words) : out;
  }
  return out;
}

/** A CJK character, or a CJK or full-width mark: no space belongs next to one inside a Chinese or Japanese line. */
const CJK = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\u3000-\\u303f\\uff00-\\uffef";
const STRAY_SPACE = new RegExp(`(?<=[${CJK},.!?;:])\\s+(?=[${CJK}])|(?<=[${CJK}])\\s+(?=[${CJK},.!?;:])`, "gu");

/**
 * A transcript's text with its whitespace tidied: runs of it made one space, the ends trimmed, and none left
 * between two CJK characters (or a CJK character and a mark), where a recognizer's draft puts stray ones
 * ("然后 打开谷歌浏览器, 新建" → "然后打开谷歌浏览器,新建"). Spaces between Latin words, and between a Latin word
 * and a CJK one, stay. Joining a session's segments with spaces and tidying gives one line in either script.
 */
export function tidyTranscript(text: string): string {
  return text.replace(/\s+/g, " ").trim().replace(STRAY_SPACE, "");
}

/** Who is calling, for the ledger and the bus record: an app, or `space` for the operator and the panel. */
export type SpeechCaller = { app: string; tag: string };

/** The caller as a self-hosted speech server is told it (`source`, docs/speech.md#source): `space/voice-input`, `notes/dictation`. */
export const sourceOf = (caller: SpeechCaller): string => `${caller.app}/${caller.tag}`;

export type Segment = { start: number; end: number; text: string };

/**
 * A request's language as the providers take it (docs/speech.md#languages): the primary subtag,
 * lowercased, so `zh-Hans`, `zh-CN` and `en-US` reach every provider as `zh` and `en`. voice-studio
 * refuses a tag with a hyphen on its live socket and detects the language for one its model has no
 * name for, so a client sending its locale would otherwise get no hint or a refusal.
 */
export function languageHint(tag: string): string {
  return (tag.trim().split(/[-_]/)[0] ?? "").toLowerCase();
}

export type TranscribeInput = {
  file: Blob;
  filename: string;
  language: string;
  context: string;
  signal?: AbortSignal;
};

export type TranscribeResult = {
  text: string;
  language: string;
  segments: Segment[];
  /** The input's length as the provider reported it; undefined when it did not say. */
  audioSeconds?: number;
  /** Through the built-in model gateway: its cost at the gateway's prices and the answer to price again (docs/model-gateway.md#prices). */
  priced?: GatewayPriced;
};

/** A speech call priced by the built-in model gateway; `basis` when a gateway price may apply to it later. */
export type GatewayPriced = { costUsd?: number; basis?: PriceBasis };

export type SpeakInput = {
  text: string;
  /** The provider's own voice names; empty means its default. */
  voices: string[];
  signal?: AbortSignal;
};

export type SpeakResult = { audio: ArrayBuffer; contentType: string; priced?: GatewayPriced };

/** Where a live session's provider socket is, speaking the Space's live protocol (docs/speech.md#live-protocol). */
/** Where a live session's socket goes; `open`, when given, makes it (a peer's socket over a package connection) instead of `url` with `headers`. */
export type LiveTarget = {
  url: string;
  headers: Record<string, string>;
  machine: string;
  open?: () => WebSocket;
  /**
   * Called once when this target's socket never opened: the provider may know another address for the
   * same server (a speech server, docs/speech.md#speech-server) and answers it, or undefined when it has none.
   */
  reroute?: () => Promise<LiveTarget | undefined>;
};

/** What a provider's cell shows before any call: whether it can be reached at all. */
export type ProviderState = {
  /** This machine, a peer's name, or an API's host. */
  where: string;
  /** The peer it runs on, for the ledger; "" for this machine and for an API. */
  machine: string;
  /** False when it is nowhere at all (no app here, no peer listing it); true otherwise, even while it is down. */
  located: boolean;
  reachable?: boolean;
  signedIn?: boolean;
  detail?: string;
};

/** Limits a request is checked against before a provider is tried. */
export type ProviderLimits = { transcribeBytes?: number; speakChars?: number; speakVoices?: number };

export interface SpeechAdapter {
  readonly name: string;
  readonly kind: SpeechKind;
  readonly capabilities: ReadonlySet<SpeechCapability>;
  /** Runs on the operator's own machines: a local-only app may use it. */
  readonly selfHosted: boolean;
  readonly limits: ProviderLimits;
  /** The voice used when a request names none, when the kind has one to name. */
  readonly defaultVoice?: string;
  state(capability?: SpeechCapability): ProviderState;
  transcribe?(input: TranscribeInput, caller: SpeechCaller): Promise<TranscribeResult>;
  speak?(input: SpeakInput, caller: SpeechCaller): Promise<SpeakResult>;
  /** The voices it has; undefined when it cannot say (an API without a list). Throws when it cannot be asked. */
  voices?(signal?: AbortSignal): Promise<string[] | undefined>;
  /** Where to open a live session; throws (or rejects with) a ProviderError when it cannot be reached. */
  live?(): LiveTarget | Promise<LiveTarget>;
  /** USD for one call, from its figures; undefined without a price. */
  cost?(capability: SpeechCapability, figures: { audioSeconds?: number; chars?: number }): number | undefined;
}

/**
 * A provider failed: the message is what its HTTP status and body or the link said, written so the
 * model layer's reading of failures (`classifyFailure`) sorts it: `HTTP 503: …`, `unreachable: …`.
 */
export class ProviderError extends Error {
  /** `kind`: how the failure counts when the words alone would not say (nothing to reach is a link failure). */
  constructor(message: string, readonly status = 502, readonly kind?: FailureKind) {
    super(message);
  }
}

/** A request the Space refuses before or instead of a provider, with the HTTP status to answer. */
export class SpeechError extends Error {
  constructor(readonly status: number, message: string, readonly call?: SpeechCall, readonly code?: string) {
    super(message);
  }
}

export type CandidateTrace = { provider: string; skipped?: string; later?: string };
export type TryTrace = { provider: string; machine?: string; ok: boolean; ms: number; error?: string; kind?: FailureKind };
export type SpeechTrace = { candidates: CandidateTrace[]; tries: TryTrace[]; stop: "answered" | "not-switched" | "exhausted" | "aborted" };

export type SpeechCallInput = {
  app: string;
  tag: string;
  capability: Exclude<SpeechCapability, "clone">;
  provider: string;
  kind: string;
  machine?: string;
  status: "ok" | "error";
  error?: string;
  startedAt: number;
  durationMs: number;
  inputBytes?: number;
  audioSeconds?: number;
  chars?: number;
  voice?: string;
  language?: string;
  costUsd?: number;
  /** Through the built-in model gateway: the answer, so the cost follows a price change. */
  priceBasis?: PriceBasis;
  fallbackFrom?: string;
  tries?: number;
  trace?: SpeechTrace;
};

export type SpeechCall = SpeechCallInput & { id: number };

/** `unpriced`: calls through the built-in gateway with no price, left out of `costUsd` (not free). */
export type SpeechTotals = { calls: number; errors: number; audioSeconds: number; chars: number; costUsd: number; unpriced?: number; durationMs: number };
