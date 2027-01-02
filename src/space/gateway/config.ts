import { join } from "node:path";
import { GATEWAY_AUTH, GATEWAY_KINDS, GATEWAY_MODEL_PATTERN, GATEWAY_NAME_PATTERN, GATEWAY_TIERS, TEXT_APIS, type GatewayAuth, type GatewayConfig, type GatewayKind, type GatewayProvider, type GatewayTier, type GatewayTiers, type RealtimeProtocol, type TextApi } from "./types.ts";
import { isFields, optionalTrimmed as optionalString } from "../decode.ts";

/**
 * The built-in model gateway's configuration: `<workspace>/gateway.yaml` (docs/model-gateway.md#configuration).
 *
 *   providers:
 *     deepseek:
 *       preset: deepseek                  # optional: the bases of a vendor checked against its docs
 *       messages: https://…               # base that speaks Anthropic Messages ({messages}/v1/messages)
 *       openai: https://api.openai.com/v1 # OpenAI-style base (audio, images)
 *       auth: bearer                      # optional: x-api-key or bearer on the messages base
 *       apiKeyEnv: DEEPSEEK_API_KEY       # never the key itself
 *       models: [deepseek-chat]           # optional: listed in /v1/models
 *       textApi: chat                     # optional: messages, chat or responses, for all or { model: api }
 *   groups:
 *     fast: [deepseek/deepseek-chat, glm/glm-4.5-air]   # tried in order
 *   tiers:                                # optional: what answers each ai-space tier through it
 *     advanced: glm/glm-4.6               # mixed vendors are fine; a group works too
 *     intermediate: deepseek/deepseek-chat
 *
 *   A realtime socket (Live Desk) is a third kind of base: `realtime: wss://…`, or `preset: gemini`,
 *   with models of kind realtime (docs/model-gateway.md#realtime).
 *
 * A file of its own, not a key of runtimes.yaml or providers.yaml: both parsers refuse an unknown
 * key, so an older ai-space would lose its runtimes or its speech on a rollback. No file: no
 * built-in gateway, and nothing changes. A provider whose key variable is empty stays listed, off,
 * with a warning, as a speech provider does.
 */

export const GATEWAY_FILE = "gateway.yaml";

/**
 * Bases of vendors checked against their own documentation on 2026-11-23 (docs/model-gateway.md#presets
 * lists the pages). Only the bases: the key always comes from `apiKeyEnv`. A vendor not here is
 * written out with its URL.
 */
export const GATEWAY_PRESETS: Record<string, Pick<GatewayProvider, "messages" | "openai" | "realtime" | "auth">> = {
  anthropic: { messages: "https://api.anthropic.com", auth: "x-api-key" },
  deepseek: { messages: "https://api.deepseek.com/anthropic", auth: "bearer" },
  zai: { messages: "https://api.z.ai/api/anthropic", auth: "bearer" },
  zhipu: { messages: "https://open.bigmodel.cn/api/anthropic", auth: "bearer" },
  kimi: { messages: "https://api.moonshot.ai/anthropic", auth: "bearer" },
  minimax: { messages: "https://api.minimax.io/anthropic", auth: "bearer" },
  dashscope: { messages: "https://dashscope.aliyuncs.com/apps/anthropic", auth: "bearer" },
  openai: { openai: "https://api.openai.com/v1", auth: "bearer" },
  groq: { openai: "https://api.groq.com/openai/v1", auth: "bearer" },
  // Volcengine Ark has one base per way of paying, and a key works on its own base only: pay-as-you-go,
  // the Coding Plan and the Agent Plan (checked 2026-11-24). The plans are for AI tools such as Claude Code.
  ark: { messages: "https://ark.cn-beijing.volces.com/api/compatible", auth: "bearer" },
  "ark-coding": { messages: "https://ark.cn-beijing.volces.com/api/coding", auth: "bearer" },
  "ark-plan": { messages: "https://ark.cn-beijing.volces.com/api/plan", auth: "bearer" },
  // OpenRouter: Messages at /api/v1/messages, and an OpenAI-style base with audio (checked 2026-11-24).
  openrouter: { messages: "https://openrouter.ai/api", openai: "https://openrouter.ai/api/v1", auth: "bearer" },
  // Google's Gemini API: the Live API's socket (checked 2026-12-15 on aistudio.google.com/docs/live-api/get-started-websocket)
  // and its OpenAI-compatible base, for chat completions with images and tools (checked 2026-12-16 on
  // aistudio.google.com/docs/openai; Live Desk's Operator). The key travels as a bearer there, and on the socket
  // as the realtime protocol says (REALTIME_AUTH).
  gemini: {
    realtime: "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
    openai: "https://generativelanguage.googleapis.com/v1beta/openai",
    auth: "bearer",
  },
};

/**
 * Which protocol a provider's realtime socket speaks, and how the key travels on it. Only Gemini
 * Live is built, so a custom `realtime:` base is taken as Gemini Live too. Google's page shows the
 * key as `?key=`; its own SDKs send the `x-goog-api-key` header, which keeps the key out of the URL
 * (and so out of any log line that names the address).
 */
export const REALTIME_AUTH: Record<RealtimeProtocol, { header: string }> = { gemini: { header: "x-goog-api-key" } };

export function realtimeProtocolOf(_p: Pick<GatewayProvider, "preset">): RealtimeProtocol {
  return "gemini";
}

/**
 * The vendors with a China and an international site: one account works on one site only, so a key
 * from platform.minimaxi.com is refused at api.minimax.io and the other way round. The preset's own
 * base is one of the two; Settings switches to the other by writing it as the provider's base
 * override. Each base answered an unauthenticated Messages call with 401 or 403 on 2026-11-24.
 */
export type GatewaySite = "intl" | "cn";
export const GATEWAY_SITES: Record<string, Record<GatewaySite, Pick<GatewayProvider, "messages" | "openai">>> = {
  minimax: { intl: { messages: "https://api.minimax.io/anthropic" }, cn: { messages: "https://api.minimaxi.com/anthropic" } },
  kimi: { intl: { messages: "https://api.moonshot.ai/anthropic" }, cn: { messages: "https://api.moonshot.cn/anthropic" } },
  dashscope: { intl: { messages: "https://dashscope-intl.aliyuncs.com/apps/anthropic" }, cn: { messages: "https://dashscope.aliyuncs.com/apps/anthropic" } },
};

export type LoadedGateway = { config: GatewayConfig; warnings: string[] };

/**
 * `runtimes`: the names of runtimes.yaml's runtimes. A provider named like one is refused: an app's
 * `name/model` goes to that runtime (docs/model.md#models), so the provider could never be named.
 */
export function parseGatewayYaml(text: string, env: Record<string, string | undefined> = process.env, opts: { runtimes?: readonly string[] } = {}): LoadedGateway {
  let doc: unknown;
  try {
    doc = Bun.YAML.parse(text);
  } catch (e) {
    throw new Error(`${GATEWAY_FILE}: invalid YAML: ${(e as Error).message}`);
  }
  if (!isFields(doc)) throw new Error(`${GATEWAY_FILE}: must be a mapping`);
  for (const key of Object.keys(doc)) if (key !== "providers" && key !== "groups" && key !== "tiers") throw new Error(`${GATEWAY_FILE}: unknown key "${key}"`);
  // No provider yet (the last one removed in Settings): the gateway is on and answers nothing.
  if (doc.providers === undefined || doc.providers === null) doc.providers = {};
  if (!isFields(doc.providers)) throw new Error(`${GATEWAY_FILE}: providers must be a mapping`);

  const warnings: string[] = [];
  const off: Record<string, string> = {};
  const providers: GatewayProvider[] = [];
  for (const [name, raw] of Object.entries(doc.providers)) {
    const p = parseProvider(name, raw, env);
    if (opts.runtimes?.includes(name)) throw new Error(runtimeClash(name));
    providers.push(p);
    if (p.disabled) off[name] = "turned off";
    else if (p.apiKeyEnv && !p.apiKey) {
      off[name] = `${p.apiKeyEnv} is not set`;
      warnings.push(`model gateway provider ${name} is off: ${p.apiKeyEnv} is not set`);
    }
  }
  const groups = parseGroups(doc.groups, providers);
  const tiers = parseTiers(doc.tiers, providers, groups, warnings);
  return { config: { providers, groups, tiers, off }, warnings };
}

function parseProvider(name: string, raw: unknown, env: Record<string, string | undefined>): GatewayProvider {
  const ctx = `${GATEWAY_FILE}: provider ${name}`;
  if (!GATEWAY_NAME_PATTERN.test(name)) throw new Error(`${GATEWAY_FILE}: invalid provider name "${name}" (lowercase letters, digits and -)`);
  if (!isFields(raw)) throw new Error(`${ctx} must be a mapping`);
  for (const key of Object.keys(raw)) if (!["preset", "messages", "openai", "realtime", "auth", "apiKeyEnv", "models", "disabled", "kinds", "textApi"].includes(key)) throw new Error(`${ctx} has unknown key "${key}"`);
  const presetName = optionalString(raw.preset, `${ctx}: preset`);
  const preset = presetName === undefined ? undefined : GATEWAY_PRESETS[presetName];
  if (presetName !== undefined && !preset) throw new Error(`${ctx}: preset must be one of ${Object.keys(GATEWAY_PRESETS).join(", ")}`);
  const messages = baseUrl(raw.messages, `${ctx}: messages`) ?? preset?.messages;
  const openai = baseUrl(raw.openai, `${ctx}: openai`) ?? preset?.openai;
  const realtime = socketUrl(raw.realtime, `${ctx}: realtime`) ?? preset?.realtime;
  if (!messages && !openai && !realtime) throw new Error(`${ctx} needs a messages, an openai or a realtime base (or a preset)`);
  const auth = optionalString(raw.auth, `${ctx}: auth`) ?? preset?.auth ?? "bearer";
  if (!(GATEWAY_AUTH as readonly string[]).includes(auth)) throw new Error(`${ctx}: auth must be x-api-key or bearer`);
  const apiKeyEnv = optionalString(raw.apiKeyEnv, `${ctx}: apiKeyEnv`);
  if (apiKeyEnv !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) throw new Error(`${ctx}: apiKeyEnv must name an environment variable, never hold the key`);
  const apiKey = apiKeyEnv ? env[apiKeyEnv]?.trim() || undefined : undefined;
  let models: string[] = [];
  if (raw.models !== undefined && raw.models !== null) {
    if (!Array.isArray(raw.models) || !raw.models.every((m) => typeof m === "string" && GATEWAY_MODEL_PATTERN.test(m.trim()))) throw new Error(`${ctx}: models must be a list of model names`);
    models = [...new Set((raw.models as string[]).map((m) => m.trim()))];
  }
  if (raw.disabled !== undefined && raw.disabled !== null && typeof raw.disabled !== "boolean") throw new Error(`${ctx}: disabled must be true or false`);
  const kinds = parseKinds(raw.kinds, models, ctx);
  const textApi = parseTextApi(raw.textApi, { messages, openai }, ctx);
  return {
    name, auth: auth as GatewayAuth, models,
    ...(raw.disabled === true ? { disabled: true } : {}),
    ...(kinds ? { kinds } : {}), ...(textApi ? { textApi } : {}),
    ...(messages ? { messages } : {}), ...(openai ? { openai } : {}), ...(realtime ? { realtime } : {}),
    ...(apiKeyEnv ? { apiKeyEnv } : {}), ...(apiKey ? { apiKey } : {}), ...(presetName ? { preset: presetName } : {}),
  };
}

/**
 * `kinds:` maps a listed model to what it is for (`asr`, `tts`, `image`, or `text` to overrule a
 * vendor's rule). A model left out is text. Each key must be one of the provider's `models:`.
 */
function parseKinds(raw: unknown, models: string[], ctx: string): Record<string, GatewayKind> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isFields(raw)) throw new Error(`${ctx}: kinds must map a model to ${GATEWAY_KINDS.join(", ")}`);
  const out: Record<string, GatewayKind> = {};
  for (const [model, kind] of Object.entries(raw)) {
    if (!models.includes(model)) throw new Error(`${ctx}: kinds names ${model}, which is not in its models`);
    if (typeof kind !== "string" || !(GATEWAY_KINDS as readonly string[]).includes(kind)) throw new Error(`${ctx}: kinds.${model} must be one of ${GATEWAY_KINDS.join(", ")}`);
    out[model] = kind as GatewayKind;
  }
  return Object.keys(out).length ? out : undefined;
}

/** `textApi:` names the API of all the provider's text models, or maps single ones to theirs; each needs the base it goes to. */
function parseTextApi(raw: unknown, bases: Pick<GatewayProvider, "messages" | "openai">, ctx: string): GatewayProvider["textApi"] {
  if (raw === undefined || raw === null) return undefined;
  const one = (v: unknown, at: string): TextApi => {
    const api = TEXT_APIS.find((a) => a === v);
    if (!api) throw new Error(`${ctx}: ${at} must be one of ${TEXT_APIS.join(", ")}`);
    const base = api === "messages" ? "messages" : "openai";
    if (!bases[base]) throw new Error(`${ctx}: ${at} is ${api}, which needs the ${base} base`);
    return api;
  };
  if (!isFields(raw)) return one(raw, "textApi");
  const out = Object.fromEntries(Object.entries(raw).map(([model, v]) => [model, one(v, `textApi.${model}`)]));
  return Object.keys(out).length ? out : undefined;
}

function parseGroups(raw: unknown, providers: GatewayProvider[]): Record<string, string[]> {
  if (raw === undefined || raw === null) return {};
  if (!isFields(raw)) throw new Error(`${GATEWAY_FILE}: groups must map a name to a list of provider/model`);
  const out: Record<string, string[]> = {};
  for (const [name, list] of Object.entries(raw)) {
    const ctx = `${GATEWAY_FILE}: group ${name}`;
    if (!GATEWAY_NAME_PATTERN.test(name)) throw new Error(`${GATEWAY_FILE}: invalid group name "${name}" (lowercase letters, digits and -)`);
    if (providers.some((p) => p.name === name)) throw new Error(`${ctx}: a group may not be named like a provider`);
    if (!Array.isArray(list) || list.length === 0) throw new Error(`${ctx} must be a non-empty list of provider/model`);
    const members: string[] = [];
    for (const entry of list) {
      if (typeof entry !== "string") throw new Error(`${ctx}: every member is a provider/model string`);
      const id = entry.trim();
      const split = splitModelId(id);
      if (!split) throw new Error(`${ctx}: ${id} must be provider/model`);
      if (!providers.some((p) => p.name === split.provider)) throw new Error(`${ctx}: ${id} names provider ${split.provider}, which is not in this file`);
      if (members.includes(id)) throw new Error(`${ctx} lists ${id} twice`);
      members.push(id);
    }
    out[name] = members;
  }
  return out;
}

/**
 * An old `tiers.image` (the picture tier, before a picture call named its model): it still loads,
 * is kept in the file and shown on the page with this warning, and nothing reads it.
 */
export const IMAGE_TIER_IGNORED = `${GATEWAY_FILE}: tiers.image is ignored: the gateway has no picture tier; an app's picture call names its picture model (provider/model)`;

/**
 * `tiers:`: the model or group behind each ai-space tier (basic, junior, intermediate, advanced)
 * and behind `image` (ignored, above). Each should name a group of this file or `provider/model` with a provider of
 * this file that has the base the tier needs: `messages` for text, `openai` for pictures (a group:
 * at least one member that has it). One that does not (a provider removed since) stays, with a
 * warning: its calls fail with the gateway's reason, and the rest of the gateway still answers.
 */
function parseTiers(raw: unknown, providers: GatewayProvider[], groups: Record<string, string[]>, warnings: string[]): GatewayTiers {
  if (raw === undefined || raw === null) return {};
  if (!isFields(raw)) throw new Error(`${GATEWAY_FILE}: tiers must map ${GATEWAY_TIERS.join(", ")} to a model or a group`);
  const out: GatewayTiers = {};
  for (const [tier, value] of Object.entries(raw)) {
    if (!(GATEWAY_TIERS as readonly string[]).includes(tier)) throw new Error(`${GATEWAY_FILE}: tiers has unknown key "${tier}" (${GATEWAY_TIERS.join(", ")})`);
    if (value === null || value === undefined || value === "") continue;
    if (typeof value !== "string" || !GATEWAY_MODEL_PATTERN.test(value.trim())) throw new Error(`${GATEWAY_FILE}: tiers.${tier} must be a model or a group`);
    if (tier === "image") warnings.push(IMAGE_TIER_IGNORED);
    else {
      const why = tierProblem(tier as GatewayTier, value.trim(), providers, groups);
      if (why) warnings.push(`${GATEWAY_FILE}: tiers.${tier}: ${why}`);
    }
    out[tier as GatewayTier] = value.trim();
  }
  return out;
}

/** Why `id` cannot answer `tier` through this file's providers, or undefined when it can. */
export function tierProblem(tier: GatewayTier, id: string, providers: GatewayProvider[], groups: Record<string, string[]>): string | undefined {
  const base = tier === "image" ? "openai" : "messages";
  const members = groups[id];
  const ids = members ?? [id];
  if (!members) {
    const split = splitModelId(id);
    if (!split) return `${id} is neither a group of this file nor provider/model`;
    if (!providers.some((p) => p.name === split.provider)) return `${id} names provider ${split.provider}, which is not in this file`;
  }
  const can = ids.some((m) => providers.find((p) => p.name === splitModelId(m)?.provider)?.[base]);
  if (!can) return `${id} has no provider with a ${base} base (${tier === "image" ? "pictures" : "text"} go there)`;
  return undefined;
}

/** `provider/model` → its parts; undefined when it is not that shape. */
export function splitModelId(id: string): { provider: string; model: string } | undefined {
  const slash = id.indexOf("/");
  if (slash < 0) return undefined;
  const provider = id.slice(0, slash);
  const model = id.slice(slash + 1);
  if (!GATEWAY_NAME_PATTERN.test(provider) || !GATEWAY_MODEL_PATTERN.test(model)) return undefined;
  return { provider, model };
}

/** The file when present; undefined when the space has none (no built-in gateway). Throws on an invalid file. */
export async function loadGateway(workspaceHome: string, env: Record<string, string | undefined> = process.env, opts: { runtimes?: readonly string[] } = {}): Promise<LoadedGateway | undefined> {
  const file = Bun.file(join(workspaceHome, GATEWAY_FILE));
  if (!(await file.exists())) return undefined;
  return parseGatewayYaml(await file.text(), env, opts);
}

/** Why a provider may not have this name: a runtime of runtimes.yaml has it. */
export function runtimeClash(name: string): string {
  return `${GATEWAY_FILE}: provider ${name} is named like the runtime ${name} in runtimes.yaml; an app's ${name}/<model> goes to that runtime, so rename the provider (lowercase letters, digits and -)`;
}

/**
 * gateway.yaml with its `tiers:` set to `tiers` (none set removes the block). The text is edited,
 * not re-serialized, so the operator's comments and order elsewhere stay; the block is written
 * where it was, or at the end; a tier that keeps its value keeps its comment. The result must parse with exactly these tiers and every provider
 * and group as before, or nothing is written.
 */
export function setGatewayTiersText(current: string, tiers: GatewayTiers, env: Record<string, string | undefined> = process.env): string {
  const lines = current.split("\n");
  const content = (l: string) => l.trim() !== "" && !l.trim().startsWith("#");
  const indent = (l: string) => /^(\s*)/.exec(l)![1]!.length;
  const at = lines.findIndex((l) => /^tiers:/.test(l));
  if (at >= 0 && !/^tiers:\s*(#.*)?$/.test(lines[at]!)) throw new Error(`${GATEWAY_FILE} writes tiers: on one line; set the tiers by hand`);
  // The indent of the file's own nested keys, so the new lines match it.
  const nested = lines.find((l) => content(l) && indent(l) > 0);
  const pad = " ".repeat(nested ? indent(nested) : 2);
  const set = GATEWAY_TIERS.filter((t) => tiers[t]);
  let last = at;
  if (at >= 0) {
    for (let i = at + 1; i < lines.length; i++) {
      const l = lines[i]!;
      if (!content(l)) continue;
      if (indent(l) === 0) break;
      last = i;
    }
  }
  // A tier that keeps its value keeps its line's comment.
  const kept = new Map<string, string>();
  for (const l of at >= 0 ? lines.slice(at + 1, last + 1) : []) {
    const m = /^\s+([a-z]+):\s*(["']?)([^"'#\s]*)\2\s*(#.*)?$/.exec(l);
    if (m?.[4] && tiers[m[1] as GatewayTier] === m[3]) kept.set(m[1]!, m[4]);
  }
  const line = (t: GatewayTier) => `${pad}${t}: ${JSON.stringify(tiers[t])}${kept.has(t) ? `   ${kept.get(t)}` : ""}`;
  const block = set.length ? [lines[at]?.startsWith("tiers:") ? lines[at]! : "tiers:", ...set.map(line)] : [];
  if (at >= 0) {
    lines.splice(at, last - at + 1, ...block);
  } else if (block.length) {
    while (lines.length && lines[lines.length - 1] === "") lines.pop();
    lines.push(...block, "");
  }
  const next = lines.join("\n");
  const before = parseGatewayYaml(current, env).config;
  const after = parseGatewayYaml(next, env).config;
  const same = (c: GatewayConfig) => JSON.stringify({ ...c, tiers: undefined });
  const want = JSON.stringify(Object.fromEntries(set.map((t) => [t, tiers[t]])));
  if (same(before) !== same(after) || JSON.stringify(after.tiers) !== want) throw new Error(`could not set the tiers in ${GATEWAY_FILE} safely; set them by hand`);
  return next;
}

/** A base URL: http(s), a host, a path or none, no query, fragment or credentials; trailing slashes dropped. */
function baseUrl(v: unknown, ctx: string): string | undefined {
  const s = optionalString(v, ctx);
  if (s === undefined) return undefined;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new Error(`${ctx} must be an http(s) URL`);
  }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname || u.search || u.hash || u.username || u.password) throw new Error(`${ctx} must be an http(s) URL without a query, fragment or credentials`);
  return s.replace(/\/+$/, "");
}

/**
 * A realtime socket's address: ws(s), a host, a path, no query, fragment or credentials (the key is
 * added by the protocol, never written here). `ws:` is for a local stand-in.
 */
function socketUrl(v: unknown, ctx: string): string | undefined {
  const s = optionalString(v, ctx);
  if (s === undefined) return undefined;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new Error(`${ctx} must be a wss URL`);
  }
  if ((u.protocol !== "wss:" && u.protocol !== "ws:") || !u.hostname || u.search || u.hash || u.username || u.password) throw new Error(`${ctx} must be a wss URL without a query, fragment or credentials`);
  return s.replace(/\/+$/, "");
}
