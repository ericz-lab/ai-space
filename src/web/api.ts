import type { SessionHit } from "../space/agents/search.ts";
import type { GatewaySite } from "../space/gateway/config.ts";
import type { GatewayKind } from "../space/gateway/types.ts";
import type { InboxSummary } from "../space/notify/inbox.ts";
import type { ModelSource } from "../space/panel/view.ts";
import type { GatewayChoices } from "../space/runtimes/gateway-models.ts";
import type { ChatFeatures } from "../space/runtimes/types.ts";
import type { EventTrigger, RunStatus, Schedule } from "../space/scheduler/types.ts";
import type { Kind as UsageKind, UsageRow } from "../space/usage/types.ts";
import { recordDeviceAppOpen } from "./device-usage.ts";
import type { I18n } from "./i18n.ts";
import { failureOf, fetchWhole } from "./live-stream.ts";

/**
 * Types of the panel API as the browser sees them, plus tiny fetch helpers. A type the Server already
 * defines with the shape the route sends comes from it as a type-only import: erased from the bundle.
 */

export type { GatewayKind, GatewaySite, InboxSummary, SessionHit, UsageKind, UsageRow };

export type AgentInfo = {
  id: string;
  /** Set when the agent lives on a peer machine; chat goes through /api/peers/<peer>/. */
  peer?: string;
  app: string;
  name: string;
  title: string;
  description?: string;
  /** Translations of title and description by language tag; see i18n.ts. */
  i18n?: I18n;
  avatar: string;
  /** The owning app's icon, shown in the corner of the tile. */
  appIcon: string;
  /** The runtime a new chat starts on. */
  runtime: string;
  /** The model a new chat runs on when none is picked; absent from an older peer's. */
  defaultModel?: string;
  /** The model it starts on instead while the default certainly cannot answer; the page names it in the request. */
  standIn?: string;
  /** Runtime/tier values the chat may pick; absent on an older peer's app agents. `unavailable`: shown greyed. */
  modelOptions?: ModelChoice[];
  /** The model gateway's own models the chat may pick besides, on the machine the agent is on (docs/model-gateway.md#in-a-conversation). */
  gateway?: GatewayChoices;
  /** What each runtime's chat can do on the machine the agent is on, by runtime name; absent from an older peer's. */
  chat?: Record<string, ChatFeatures>;
  /** An agent of an app on that machine, run on this one: listed only when asked for (agents/away.ts). */
  away?: { app: string; peer: string };
  /** Set on a peer's agent while that machine does not answer. */
  stale?: boolean;
};

/** A runtime/tier choice as every picker gets it; `unavailable` says why it is shown but cannot be picked (docs/model-machines.md#inventory). */
export type ModelChoice = { value: string; runtime: string; tier: "basic" | "junior" | "intermediate" | "advanced"; model: string; from?: ModelSource; unavailable?: "signed-out" | "offline" };
/** A model of the built-in model gateway an app's override may name, with no runtime (docs/model.md#models): text for run, image for pictures. */
export type GatewayModelChoice = { value: string; gateway: "text" | "image"; model: string };

/** One agent CLI on one machine (`GET /api/model/inventory`). */
export type CliInfo = { cli: string; kind: string; installed?: boolean; signedIn?: boolean; version?: string; path?: string; detail?: string; checkedAt?: string; configured: boolean; runtimes: string[]; misplaced?: string[]; pending?: string[] };
export type MachineInventory = { machine: string; via: "local" | "ssh" | "peer"; reachable?: boolean; stale?: boolean; old?: boolean; clis: CliInfo[] };
/** The built-in model gateway's tiers: the four text tiers and `image` for pictures (docs/model-gateway.md#tiers). */
export type GatewayTiers = Partial<Record<"basic" | "junior" | "intermediate" | "advanced" | "image", string>>;
/** A runtime through the built-in model gateway and its own tier pins as runtimes.yaml has them; `loaded` false until a restart. */
export type GatewayRuntime = { runtime: string; kind: "claude-code" | "anthropic-api" | "space-harness"; models: GatewayTiers; loaded: boolean };
/** A provider's key as the page sees it: where it is set and its last four characters, never the key. */
export type GatewayKey = { state: "workspace" | "environment" | "none"; last4?: string; page: boolean; variable?: string };
/** One provider of gateway.yaml as Settings → Model gateway shows it (`GET /api/model/gateway`). */
export type GatewayProviderInfo = {
  name: string;
  /** Picture models the vendor documents that this provider does not list yet (only when it can draw). */
  imageOffer?: string[];
  preset?: string;
  label?: string;
  messages?: string;
  openai?: string;
  auth: "x-api-key" | "bearer";
  key: GatewayKey;
  disabled: boolean;
  off?: string;
  resting?: { until: string; kind: string };
  /** The provider answered 401 to its key: when, and at which of its addresses. */
  refused?: string;
  refusedAt?: ("messages" | "openai")[];
  models: string[];
  /** Each model's price in USD per million tokens and where it came from; null: unpriced (docs/model-gateway.md#prices). */
  prices?: Record<string, GatewayPrice | null>;
  /** What each listed model is for, and the ones whose kind the file states (the rest: a vendor's rule, or text). */
  kinds: Record<string, GatewayKind>;
  kindSet: string[];
  /** Per kind, true or why it cannot (no openai base, an endpoint shape the gateway does not forward). */
  serves: Record<Exclude<GatewayKind, "realtime">, true | string>;
  /** What names it: groups with its members (`emptied`: those left with none), tiers on it. */
  usedBy: { groups: string[]; tiers: string[]; emptied: string[] };
};
export type GatewayPrice = { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; tiers?: { over: number }[]; perImage?: number; perMinute?: number; perMillionChars?: number; source: string; checkedAt?: string; currency?: string; printed?: Omit<GatewayPrice, "source" | "checkedAt" | "currency" | "printed" | "needsRate">; needsRate?: boolean };
/** Model Watch's prices as Settings shows them (docs/model-gateway.md#prices). */
export type GatewayWatchStatus = {
  /** When the prices shipped with ai-space were synced from Model Watch. */
  syncedAt?: string;
  rate?: { usdPerCny: number; from: string };
  rateError?: string;
  needsRate: boolean;
  sources: { id: string; name: string; site: string; label?: string; checkedAt?: string; currency: string; skipped: Record<string, number> }[];
};
/** `sites`: a vendor with a China and an international site, the bases of each (one account works on one only). */
export type GatewayPreset = { name: string; label: string; messages?: string; openai?: string; auth: "x-api-key" | "bearer"; hasList: boolean; defaults: string[]; sites?: Record<GatewaySite, { messages?: string; openai?: string }>; openaiOffer?: { intl?: string; cn?: string; note: string; source: string } };
/** The built-in model gateway's section (docs/model-gateway.md#settings). */
export type GatewayInfo = {
  file: string;
  exists: boolean;
  /** Why the built-in gateway cannot exist on this space. */
  unavailable?: string;
  /** Why the page cannot edit the file; it is then shown as `text`. */
  readOnly?: string;
  text?: string;
  problem?: string;
  answers: boolean;
  providers: GatewayProviderInfo[];
  groups: Record<string, string[]>;
  tiers: GatewayTiers;
  models: string[];
  imageModels: string[];
  textModels: string[];
  asrModels: string[];
  ttsModels: string[];
  presets: GatewayPreset[];
  /** Where prices come from: the owner's file, and when models.dev's catalogue was last fetched. */
  pricing?: { file: string; catalogFetchedAt?: string; fileError?: string; modelWatch?: GatewayWatchStatus };
  runtimes: GatewayRuntime[];
  offer: { claude: boolean };
};
export type GatewayTest = { base: "messages" | "openai"; ok: boolean; ms: number; status?: number; error?: string; detail?: string };
export type GatewayModelList = { source: "vendor" | "defaults"; models: string[]; defaults: string[]; kinds?: Record<string, GatewayKind>; error?: string; note?: string };
export type SpeechChains = { asr: string[]; tts: string[]; live: string[] };
/** One place in an ASR or TTS order: a provider of the speech configuration by name, or a gateway provider with its model. */
export type SpeechChainItem = { provider: string } | { gateway: string; model: string; voice?: string };
export type SpeechOrder = { asr: SpeechChainItem[]; tts: SpeechChainItem[]; live: SpeechChainItem[] };
/** One gateway provider as the Speech and Image groups offer it (`GET /api/model/gateway/speech`). */
export type GatewayMediaProvider = { name: string; label: string; off?: string; serves: { asr: true | string; tts: true | string; live: true | string; image: true | string }; liveModels: string[]; asrModels: string[]; ttsModels: string[]; imageModels: string[]; voices: Record<string, string[]>; voicesOpen?: boolean };
/** A speech provider that is not the gateway's: written in providers.yaml by hand, or the built-in one when it is here. */
export type SpeechCustomProvider = { name: string; kind: string; serves: { asr: boolean; tts: boolean; live: boolean }; machine?: string; located?: boolean; off?: string; testable: boolean };
export type GatewaySpeechInfo = {
  file: string;
  exists: boolean;
  readOnly?: string;
  problem?: string;
  source: string;
  custom: SpeechCustomProvider[];
  order: SpeechOrder;
  providers: GatewayMediaProvider[];
  restart?: boolean;
};

export type AppInfo = {
  /** The layout key: the name, or `<peer>/<name>` for an app on a peer. */
  id: string;
  name: string;
  /** Set for a package another Space shares over a connection: opened here, managed only on that Space. */
  connection?: string;
  peer?: string;
  /** The peer this entry comes from is not answering; the entry is its last known state. */
  stale?: boolean;
  title: string;
  description?: string;
  i18n?: I18n;
  icon: string;
  url?: string;
  /** The app's direct site and its Space's id, for a browser on that machine (direct.ts, docs/router.md#the-direct-origin). */
  direct?: { url: string; space: string; open?: string };
  /** A package's site on its Space's mesh origin and that Space's id, for a browser on the mesh (direct.ts, docs/router.md#the-mesh-origin). */
  mesh?: { url: string; space: string };
  /** The owning Space's id, for a package shared over a connection. */
  spaceId?: string;
  repo?: string;
  status: "active" | "paused" | "archived";
  manifestOnly: boolean;
  hidden: boolean;
  service?: { port: number; health: "ok" | "down" | "unknown" };
  agents: AgentInfo[];
  widgets: { id: string; name: string; title: string; i18n?: I18n; kind: string; size: string; link: string }[];
};

export type ServiceInfo = {
  app: string;
  peer?: string;
  title: string;
  i18n?: I18n;
  icon: string;
  port: number;
  health: "ok" | "down" | "unknown";
  status: "active" | "paused" | "archived";
  hidden: boolean;
  /** Who runs the process (docs/supervision.md). */
  supervisor?: "space" | "operator";
  /** Under the space: the last sync's outcome for the unit. */
  supervision?: { action: string; error?: string; health?: string };
};

export type { BlockAction, CardAction, WidgetBlock, WidgetViewDef } from "../space/panel/blocks.ts";
import type { CardAction, WidgetBlock, WidgetViewDef } from "../space/panel/blocks.ts";
import type { NotifyAction, ReplyTarget, TargetView } from "../space/notify/reply.ts";
export type WidgetItem = { text: string; url: string; time: string };
export type WidgetInfo = {
  id: string;
  peer?: string;
  stale?: boolean;
  app: string;
  name: string;
  title: string;
  i18n?: I18n;
  icon: string;
  link: string;
  kind: "items" | "embed";
  size: string;
  /** A made widget: the conversation it was made in (docs/dashboards.md#made-widgets). */
  conversation?: string;
  /** The stepless layout's frame the operator gave the card (src/web/widgets/widget-layout.ts); absent = drawn from `size`. */
  frame?: { w: number; h: number };
} & ({ ok: true; items: WidgetItem[]; blocks?: WidgetBlock[]; views?: WidgetViewDef[]; actions?: CardAction[]; asOf?: string; staleAfterMs?: number } | { ok: false; error: string });

/** One cell of the model status table (docs/model-machines.md#status): a runtime on a machine ("" = this one). */
export type MachineCell = {
  machine: string;
  runtime: string;
  kind: string;
  reachable?: boolean;
  installed?: boolean;
  signedIn?: boolean;
  detail?: string;
  /** The last status probe ran out of time; the other fields are the earlier answers. */
  probeTimedOut?: boolean;
  /** The last status probe could not reach the network. */
  probeOffline?: boolean;
  checkedAt?: string;
  limitedUntil?: string;
  /** Why it rests (docs/model-machines.md#status); absent on an older Space's cell. */
  restKind?: "credit" | "quota" | "rate" | "transport";
  /** The rest's end came from the runtime's own words. */
  restSaid?: boolean;
  lastError?: string;
  lastErrorKind?: "credit" | "quota" | "rate" | "auth" | "transport" | "other";
  lastOkAt?: string;
  /** The last credit, quota or rate limit met here, kept after the next success; `until` is the end of the rest it caused. */
  lastLimit?: { kind: "credit" | "quota" | "rate"; at: string; until: string; said?: boolean };
  used: boolean;
  problem?: "unreachable" | "not installed" | "not signed in" | "limited";
};

/** One speech provider as `GET /api/speech` reports it (docs/speech.md#status). */
export type SpeechCell = {
  provider: string;
  kind: string;
  capabilities: string[];
  selfHosted: boolean;
  /** "" = this machine, a peer's name, or an API's host. */
  where: string;
  /** Why the configuration keeps it off (a key variable not set, a kind not built yet). */
  off?: string;
  located: boolean;
  reachable?: boolean;
  signedIn?: boolean;
  detail?: string;
  limitedUntil?: string;
  restKind?: MachineCell["restKind"];
  restSaid?: boolean;
  lastError?: string;
  lastErrorKind?: MachineCell["lastErrorKind"];
  lastOkAt?: string;
  /** Where the configuration uses it: `asr`, `tts fallback`, … */
  roles: string[];
  used: boolean;
  problem?: "off" | "unreachable" | "not signed in" | "limited";
};

/** `GET /api/speech`: the providers, the choices, and the last 24 hours. */
export type SpeechStatus = {
  configured: boolean;
  source: string;
  configError?: string;
  warnings: string[];
  default: Partial<Record<"asr" | "tts" | "live", string>>;
  fallback: Partial<Record<"asr" | "tts" | "live", string[]>>;
  /** The person's terms dictation is biased with (`terms:` in providers.yaml); absent from an older Space. */
  terms?: string[];
  providers: SpeechCell[];
  usage24h: { calls: number; errors: number; audioSeconds: number; chars: number; costUsd: number };
};

/**
 * A recorded chat session (GET /api/agents/:app/:agent/sessions): `parent`, the session it was forked
 * from; `forkable`, whether its runtime can fork it (docs/sessions.md#fork).
 */
export type ChatSession = { sid: string; title: string; ts: number; runtime?: string | null; model?: string | null; parent?: string | null; forkable?: boolean };
/** A chat turn running, or run, in the background on the server (src/space/agents/runs.ts). */
export type ChatRun = {
  id: string;
  agent: string;
  sessionId: string | null;
  sid: string | null;
  message: string;
  runtime: string;
  model: string | null;
  status: "running" | "done" | "error" | "stopped" | "timeout" | "interrupted";
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
  lastSeq: number;
  /** `background`: the agent started the turn by itself to answer a background job; `delegation`: a delegation's result started it (absent from older Spaces). */
  trigger?: "user" | "background" | "delegation";
};

/** The longest a Space takes to answer a read: one it forwards to a peer it gives up itself after 65 s. */
const READ_MS = 70_000;

/** A read; it fails when it is not answered (`answerMs`) or its answer stops coming, so that one lost to a poor network does not hold up what waits for it. */
export async function getJson<T>(path: string, answerMs = READ_MS): Promise<T> {
  const r = await fetchWhole(path, { answerMs });
  const j = (await r.clone().json().catch(() => null)) as (T & { ok: boolean }) | null;
  if (!j?.ok) throw await failureOf(r);
  return j;
}

/**
 * A panel route on this Space, or the same route forwarded to the peer `peer` names (docs/peers.md):
 * `peerApi(undefined, "/tasks")` is `/api/tasks`, `peerApi("hub", "/tasks")` `/api/peers/hub/tasks`.
 */
export const peerApi = (peer: string | null | undefined, path = "") => `${peer ? `/api/peers/${encodeURIComponent(peer)}` : "/api"}${path}`;

/** One peer's answer to a route: what `pick` took from it, why it failed, or `old` when its core has no such route. */
export type PeerAnswer<T> = ({ peer: string } & T) | { peer: string; old: true } | { peer: string; error: string };

/**
 * A route read on one peer through the hub (`peerApi(peer, path)`), its body handed to `pick` as
 * sent (unchecked: `pick` reads it). A peer whose core does not know the route is `old` rather
 * than failed: a 404 that is not the hub's own "unknown peer", over a connection a 403 that says so,
 * or, from an older core, its page where JSON was asked for.
 */
export async function loadPeer<T extends object>(peer: string, path: string, pick: (body: Record<string, unknown>) => T): Promise<PeerAnswer<T>> {
  try {
    const r = await fetchWhole(peerApi(peer, path), { answerMs: READ_MS });
    if (r.status === 404) {
      const body: unknown = await r.clone().json().catch(() => ({}));
      const error = body && typeof body === "object" && "error" in body && typeof body.error === "string" ? body.error : "";
      if (!/^unknown peer/.test(error)) return { peer, old: true };
    }
    // An older core answers a path it does not know with its page, not JSON.
    if (r.ok && !r.headers.get("content-type")?.includes("json")) return { peer, old: true };
    const d: unknown = await r.json().catch(() => null);
    const body: Record<string, unknown> = d && typeof d === "object" ? { ...d } : {};
    if (r.status === 403 && typeof body.error === "string" && body.error.includes("is not available over a connection")) return { peer, old: true };
    if (!body.ok) return { peer, error: (typeof body.error === "string" && body.error) || `HTTP ${r.status}` };
    return { peer, ...pick(body) };
  } catch (e) {
    return { peer, error: String((e as Error).message || e) };
  }
}

export async function sendJson<T>(method: string, path: string, body?: unknown): Promise<T> {
  return answerJson<T>(await fetch(path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }));
}

/** What the Space answered to a write; a refusal is thrown in its own words. */
export async function answerJson<T>(r: Response): Promise<T> {
  // A proxy's or a tunnel's own answer is a page, not JSON.
  const j = (await r.json().catch(() => null)) as (T & { ok: boolean; error?: string; code?: string; reason?: string }) | null;
  if (!j) throw new Error(`HTTP ${r.status}`);
  if (!j.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), j.code ? { code: j.code } : {}, j.reason ? { reason: j.reason } : {});
  return j;
}

// ---------------------------------------------------------------- usage (docs/usage.md)

/**
 * Records that a tile or a library card was opened. A beacon: it never holds up or delays the
 * open, survives the page going to a new tab, and a failure is ignored.
 */
export const recordOpen = (kind: UsageKind, key: string, source: "panel" | "library") => {
  try {
    if (kind === "app") recordDeviceAppOpen(key);
    const body = JSON.stringify({ kind, key, source });
    if (!navigator.sendBeacon?.("/api/panel/usage/open", new Blob([body], { type: "text/plain" }))) void fetch("/api/panel/usage/open", { method: "POST", body, keepalive: true }).catch(() => {});
  } catch {
    /* usage is best effort */
  }
};

/** An icon is either an emoji or something an <img> can load. */
export const isImgIcon = (s: string | undefined) => /^(https?:)?\/\//.test(s || "") || (s || "").startsWith("/");

export const repoUrl = (r: string) => {
  const m = r.match(/^git@([^:]+):(.+?)(\.git)?$/);
  return m ? `https://${m[1]}/${m[2]}` : r;
};

// ---------------------------------------------------------------- scheduler

/** One task as `GET /api/tasks` shows it: effective values plus state, timestamps as ISO strings. */
export type TaskInfo = {
  id: string;
  app: string;
  name: string;
  description?: string;
  source: "manifest" | "api";
  orphaned: boolean;
  enabled: boolean;
  schedule: Schedule;
  target: { kind: "http" | "command" | "agent" };
  timeoutMs: number;
  triggers: EventTrigger[];
  overrides: { enabled?: boolean; schedule?: Schedule; model?: string };
  model?: string;
  modelSelectable?: boolean;
  base?: { model?: string };
  state: {
    nextRunAt?: string;
    runningAt?: string;
    lastRunAt?: string;
    lastStatus?: RunStatus;
    lastError?: string;
    lastDurationMs?: number;
    consecutiveErrors: number;
    /** Events waiting for the next run, and when it is due. */
    pending?: { events: number; dueAt?: string };
  };
};


export type DeliveryInfo = {
  id: number;
  eventId: number;
  event: string;
  app: string;
  kind: "http" | "stream";
  method?: string;
  path?: string;
  status: "pending" | "sent" | "ok" | "dead" | "skipped";
  attempts: number;
  nextAt?: string;
  lastError?: string;
  lastStatus?: number;
  createdAt: string;
};
export type InboxItem = {
  thread: string;
  app: string;
  level: "info" | "success" | "warn" | "alert" | "report";
  title?: string;
  text: string;
  url?: string;
  key?: string;
  notificationId: string;
  count: number;
  firstAt: string;
  lastAt: string;
  action: boolean;
  unread: boolean;
  done: boolean;
  /** Where a reply from the thread goes, and the sender's buttons (docs/notify.md#replying-from-the-inbox). */
  reply?: ReplyTarget;
  actions?: NotifyAction[];
};
/** A thread opened: its target now (null when none or gone), whether it takes a reply, and what was done from it. */
export type InboxThreadView = {
  item: InboxItem;
  target: TargetView | null;
  targetError?: string;
  canReply: boolean;
  replies: InboxReplyView[];
};
export type InboxReplyView = { id: number; kind: "text" | "action" | "answer"; text: string; ok: boolean; result: string; how?: "order" | "steer" | "turn" | "event" | "answer"; order?: number; url?: string; at: string };
export type EventInfo = { id: number; name: string; app: string; at: string; data: Record<string, unknown>; peer?: string; hook?: string };
export type CapabilityApp = {
  app: string;
  peer?: string;
  provides: { name: string; description?: string; method: string; path: string; timeoutMs: number; callers?: string[] }[];
  publishes: { name: string; description?: string }[];
  consumes: { event: string; kind: "task" | "http" | "stream"; task?: string; method?: string; path?: string }[];
  stats?: { capability: string; calls: number; failures: number; meanMs: number }[];
};

export type BackupInfo = {
  app: string;
  count: number;
  lastAt?: number;
  lastStatus?: "ok" | "error";
  lastError?: string;
  lastOkAt?: number;
  lastOkKey?: string;
  lastOkBytes?: number;
  lastVerifiedAt?: number;
  lastVerifyOk?: boolean;
  lastVerifyError?: string;
  stale: boolean;
  /** No backup task will run again (the app left, or opted out); the snapshots are history. */
  retired: boolean;
  taskId?: string;
  nextRunAt?: number;
  enabled?: boolean;
};
