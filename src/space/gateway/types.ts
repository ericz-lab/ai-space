import type { PriceBasis, Usage } from "../runtimes/types.ts";
import type { Price } from "../prices/price.ts";

/**
 * The built-in model gateway (docs/model-gateway.md): it sits between an AI runtime (Claude Code)
 * or a direct call (the `anthropic-api` runtime, the speech service) and the model providers. It
 * holds the providers' keys, picks the provider for a model or a group, fails over before the
 * first byte, and records what answered. It forwards a request in the protocol it arrived in and
 * rewrites only the `model` field and the auth header: no translation between protocols.
 *
 * Not the package gateway (`src/space/packages/gateway.ts`) and not the Space Router.
 */

/** The two kinds of base a provider can have, which decide what the gateway forwards to it. */
export const GATEWAY_BASES = ["messages", "openai"] as const;
export type GatewayBase = (typeof GATEWAY_BASES)[number];

/**
 * The APIs a conversation can go through (docs/model-gateway.md#in-a-conversation): Anthropic Messages on the
 * `messages` base, OpenAI's Chat Completions or Responses on the `openai` one. Only ai-space's own harness
 * speaks the last two; the gateway translates nothing.
 */
export const TEXT_APIS = ["messages", "chat", "responses"] as const;
export type TextApi = (typeof TEXT_APIS)[number];

/** How the key travels on the `messages` base; the `openai` base always uses a bearer. */
export const GATEWAY_AUTH = ["x-api-key", "bearer"] as const;
export type GatewayAuth = (typeof GATEWAY_AUTH)[number];

/** A provider's or group's name in `gateway.yaml` and in a model id (`deepseek/deepseek-chat`, `fast`). */
export const GATEWAY_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * What a provider's model is for (docs/model-gateway.md#kinds): text (Messages, the tiers),
 * speech to text (`asr`), text to speech (`tts`), pictures (`image`) or a realtime voice session
 * on a standing socket (`realtime`, Live Desk). Stored per provider in `kinds:`; a model without an
 * entry is text, unless a documented rule of its vendor says otherwise.
 */
export const GATEWAY_KINDS = ["text", "asr", "tts", "image", "realtime"] as const;
export type GatewayKind = (typeof GATEWAY_KINDS)[number];

/** The model part of `provider/model`: what the provider calls it, passed on as is. */
export const GATEWAY_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;

export type GatewayProvider = {
  name: string;
  /** Base that speaks Anthropic Messages: `{messages}/v1/messages`. */
  messages?: string;
  /** OpenAI-style base: `{openai}/audio/speech`, `{openai}/images/generations`, … */
  openai?: string;
  /**
   * The vendor's realtime socket (`wss://…`), for models of kind `realtime`
   * (docs/model-gateway.md#realtime). Never forwarded: a caller inside the Server opens it itself
   * with what `ModelGateway.realtime` hands it, so the key does not leave the Server.
   */
  realtime?: string;
  /** The API its text models answer, or that of single ones, where `textApiOf` (kinds.ts) would say another. Set by hand in gateway.yaml. */
  textApi?: TextApi | Record<string, TextApi>;
  /** How the key travels on the `messages` base. */
  auth: GatewayAuth;
  apiKeyEnv?: string;
  /** Read from `apiKeyEnv` at load; never written anywhere, never logged. */
  apiKey?: string;
  /** Models to list in `/v1/models`; any `provider/<model>` is forwarded whether listed or not. */
  models: string[];
  /** The preset its bases came from, when one did. */
  preset?: string;
  /** Kept in the file, turned off (`disabled: true`, the switch in Settings → Model gateway). */
  disabled?: boolean;
  /** What a model is for when it is not text (`kinds:` in gateway.yaml, set in Settings → Model gateway). */
  kinds?: Record<string, GatewayKind>;
};

/** The tiers a gateway defines: the four ai-space tiers for text, and `image`, which older files name and is read with a warning and ignored. */
export const GATEWAY_TIERS = ["basic", "junior", "intermediate", "advanced", "image"] as const;
export type GatewayTier = (typeof GATEWAY_TIERS)[number];
export type GatewayTiers = Partial<Record<GatewayTier, string>>;

export type GatewayConfig = {
  providers: GatewayProvider[];
  /** A group's members, tried in order: `provider/model` each. */
  groups: Record<string, string[]>;
  /**
   * Which model or group answers each ai-space tier through this gateway (`tiers:` in
   * gateway.yaml), for every runtime with `gateway: space`; a runtime's own `models:` pin wins.
   */
  tiers: GatewayTiers;
  /** Providers kept in the file but off, with the reason (a key variable that is empty). */
  off: Record<string, string>;
};

/** What the gateway kept about one run token: which provider and model answered, what was tried, the tokens. */
export type GatewayTrace = {
  run: string;
  /** Requests forwarded under this token. */
  requests: number;
  /** The last `provider/model` that answered. */
  served?: string;
  /** Every `provider/model` tried, in order of first try. */
  tried: string[];
  /** Summed over the answers that reported usage. */
  usage?: Usage;
  /** USD for `usage`, at each answering model's price; absent when any answer had none (`unpriced`). */
  costUsd?: number;
  /** The `provider/model`s that answered without a price: the run's cost is then unknown, not lower. */
  unpriced?: string[];
  /** Each priced answer, for the ledger to cost the run again when a price changes (absent past 5000 answers). */
  priceBasis?: PriceBasis;
  /** The last failure, when the last request failed. */
  error?: string;
  updatedAt: number;
};

/** The wire protocols of a realtime socket the Server can speak (one adapter each, src/space/livedesk/). */
export const REALTIME_PROTOCOLS = ["gemini"] as const;
export type RealtimeProtocol = (typeof REALTIME_PROTOCOLS)[number];

/**
 * What a caller inside the Server needs to open a vendor's realtime socket for one model
 * (docs/model-gateway.md#realtime): the address, the headers that carry the key, and which
 * protocol it speaks. Held in memory for the one connection; never sent to a client or logged.
 */
export type RealtimeTarget = {
  /** `provider/model` as the gateway names it. */
  id: string;
  provider: string;
  /** What the vendor calls the model, sent in the protocol's own setup. */
  model: string;
  protocol: RealtimeProtocol;
  url: string;
  headers: Record<string, string>;
};

/** A token issued for one run: `run` is what the trace is kept under. */
export type GatewayGrant = { run: string; token: string };

/**
 * What a runtime or the speech service needs of the built-in model gateway: where it listens, a
 * token for one run, and the trace of that run afterwards. Undefined `base()`: the gateway is off
 * (no `gateway.yaml`, or the space does not listen on loopback).
 */
export type GatewayLink = {
  /** `http://127.0.0.1:<port>/api/model-gateway`; `/v1/messages` and the rest are under it. */
  base(): string | undefined;
  issue(): GatewayGrant;
  trace(run: string): GatewayTrace | undefined;
  /**
   * The price of `provider/model` now (docs/model-gateway.md#prices): undefined when it has none,
   * null when there is no such provider any more (an old row is then left as it was).
   */
  price(served: string): Price | undefined | null;
  /** A provider by name, for the speech shorthand and the image operation. */
  provider(name: string): GatewayProvider | undefined;
  /** Whether some provider that is on has a base of this kind. */
  has(base: GatewayBase): boolean;
  /** Why the gateway cannot answer, or undefined when it can (the status table). */
  problem(): string | undefined;
  /** The gateway's tier table as it is now (Settings may change it while ai-space runs). */
  tiers(): GatewayTiers;
  /**
   * What a gateway model id is for (docs/model.md#models): `provider/model` with a provider of
   * gateway.yaml gives that model's kind, a group gives its members' kinds; anything else
   * (a runtime's model, an unknown provider, no gateway.yaml) gives undefined.
   */
  kindsOf(id: string): GatewayKind[] | undefined;
  /** The ids an app may name: text models and groups for answers, picture models and groups for pictures. */
  choices(): { text: string[]; image: string[] };
  /**
   * The text models of the providers that are on, for a conversation (docs/model-gateway.md#in-a-conversation); no groups.
   * `only`: it is not asked in Messages (`textApiOf`), which is all Claude Code speaks. Empty while the gateway cannot answer.
   */
  chatModels(): { id: string; vendor: string; only?: "space-harness"; refused?: true }[];
  /** The API that `provider/model` or a group is asked through by a caller that speaks all of them; undefined when none of it answers text. */
  textApi(id: string): TextApi | undefined;
};
