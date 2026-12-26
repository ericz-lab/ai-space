import { join } from "node:path";
import { parseHeaders } from "../peers/config.ts";
import {
  KIND_CAPABILITIES,
  MAX_CONTEXT_CHARS,
  PROVIDER_NAME_PATTERN,
  ROLE_CAPABILITY,
  SPEECH_KINDS,
  SPEECH_ROLES,
  VOICE_PATTERN,
  type GeminiSpec,
  type MinimaxSpec,
  type OpenAiSpec,
  type Price,
  type ProviderSpec,
  type SpeechConfig,
  type SpeechKind,
  type SpeechRole,
  type SpeechServerAddress,
  type SpeechServerSpec,
} from "./types.ts";
import { isFields, optionalTrimmed as optionalString } from "../decode.ts";
import { GEMINI_DEFAULT_MODEL, GEMINI_KEY_ENV, GEMINI_LIVE_URL } from "./gemini.ts";

/**
 * Which speech providers a space has (docs/speech.md#configuration): the `speech:` section of
 * `<workspace>/providers.yaml`, or, without it, the one `voice-studio` provider every space had before.
 *
 *   speech:
 *     default: { asr: gpu, tts: gpu }   # live: defaults to asr's
 *     providers:
 *       gpu: { kind: voice-studio, machine: gpu-box }
 *       openai: { kind: openai-compatible, url: https://api.openai.com/v1, apiKeyEnv: OPENAI_API_KEY }
 *     fallback: { asr: [openai] }
 *     voices: { narrator: { gpu: en-Frank_man, openai: onyx } }
 *     terms: [skill, ai-space, Claude Code]   # the person's words a recognizer gets wrong
 *
 * A file of its own, not a section of runtimes.yaml: an older ai-space refuses an unknown key there
 * and would lose its runtimes on a rollback. Keys stay in the environment: `apiKeyEnv` names the
 * variable; a provider whose variable is empty stays listed, off, with a warning.
 */

export const PROVIDERS_FILE = "providers.yaml";
export const OPENAI_URL = "https://api.openai.com/v1";
/** MiniMax's two sites: a key from one is refused at the other (docs/speech.md#kinds). */
export const MINIMAX_SITES = { cn: "https://api.minimaxi.com", intl: "https://api.minimax.io" } as const;
export const MINIMAX_DEFAULT_MODELS = { asr: "asr-1.0", tts: "speech-2.8-turbo" } as const;

export type LoadedSpeech = { config: SpeechConfig; source: "file" | "builtin"; warnings: string[] };

/** The space without a file: `voice-studio` here, else on its one peer, for all three roles. */
export function builtinSpeech(): SpeechConfig {
  return {
    providers: [{ name: "voice-studio", kind: "voice-studio", app: "voice-studio" }],
    default: { asr: "voice-studio", tts: "voice-studio", live: "voice-studio" },
    fallback: {},
    voices: {},
    off: {},
  };
}

export function parseProvidersYaml(text: string, env: Record<string, string | undefined> = process.env): { config: SpeechConfig; warnings: string[]; source: "file" | "builtin" } {
  let doc: unknown;
  try {
    doc = Bun.YAML.parse(text);
  } catch (e) {
    throw new Error(`${PROVIDERS_FILE}: invalid YAML: ${(e as Error).message}`);
  }
  if (doc === null || doc === undefined) return { config: builtinSpeech(), warnings: [], source: "builtin" };
  if (!isFields(doc)) throw new Error(`${PROVIDERS_FILE}: must be a mapping`);
  for (const key of Object.keys(doc)) if (key !== "speech") throw new Error(`${PROVIDERS_FILE}: unknown key "${key}"`);
  if (doc.speech === undefined || doc.speech === null) return { config: builtinSpeech(), warnings: [], source: "builtin" };
  const { config, warnings } = parseSpeech(doc.speech, env);
  return { config, warnings, source: "file" };
}

export function parseSpeech(raw: unknown, env: Record<string, string | undefined> = process.env): { config: SpeechConfig; warnings: string[] } {
  const ctx = `${PROVIDERS_FILE}: speech`;
  if (!isFields(raw)) throw new Error(`${ctx} must be a mapping`);
  for (const key of Object.keys(raw)) if (!["default", "providers", "fallback", "voices", "terms"].includes(key)) throw new Error(`${ctx} has unknown key "${key}"`);
  if (!isFields(raw.providers) || Object.keys(raw.providers).length === 0) throw new Error(`${ctx}.providers must be a non-empty mapping`);

  const warnings: string[] = [];
  const off: Record<string, string> = {};
  const providers: ProviderSpec[] = [];
  for (const [name, p] of Object.entries(raw.providers)) {
    if (!PROVIDER_NAME_PATTERN.test(name)) throw new Error(`${ctx}: invalid provider name "${name}"`);
    if (!isFields(p)) throw new Error(`${ctx}: provider ${name} must be a mapping`);
    const kind = p.kind;
    if (typeof kind !== "string" || !(SPEECH_KINDS as readonly string[]).includes(kind)) throw new Error(`${ctx}: provider ${name}: kind must be one of ${SPEECH_KINDS.join(", ")}`);
    const spec = parseProvider(name, kind as SpeechKind, p, env);
    providers.push(spec.spec);
    if (spec.off) {
      off[name] = spec.off;
      warnings.push(`speech provider ${name} is off: ${spec.off}`);
    }
  }
  const byName = new Map(providers.map((p) => [p.name, p]));
  const can = (name: string, role: SpeechRole) => KIND_CAPABILITIES[byName.get(name)!.kind].includes(ROLE_CAPABILITY[role]);
  const known = (name: unknown, where: string): string => {
    if (typeof name !== "string" || !byName.has(name)) throw new Error(`${where}: ${String(name)} is not a provider in this file`);
    return name;
  };

  const def: SpeechConfig["default"] = {};
  if (raw.default !== undefined && raw.default !== null) {
    if (!isFields(raw.default)) throw new Error(`${ctx}.default must map asr, tts and live to providers`);
    for (const [role, name] of Object.entries(raw.default)) {
      if (!(SPEECH_ROLES as readonly string[]).includes(role)) throw new Error(`${ctx}.default has unknown key "${role}"`);
      const p = known(name, `${ctx}.default.${role}`);
      // A reserved kind has no capabilities yet: it may be named, and is off.
      if (byName.get(p)!.kind !== "dashscope" && !can(p, role as SpeechRole)) throw new Error(`${ctx}.default.${role}: ${p} (${byName.get(p)!.kind}) cannot ${ROLE_CAPABILITY[role as SpeechRole]}`);
      def[role as SpeechRole] = p;
    }
  } else if (providers.length === 1) {
    const only = providers[0]!;
    for (const role of SPEECH_ROLES) if (can(only.name, role)) def[role] = only.name;
  } else throw new Error(`${ctx}.default is required with more than one provider`);
  // Live follows asr when the asr provider can stream.
  if (!def.live && def.asr && (byName.get(def.asr)!.kind === "dashscope" || can(def.asr, "live"))) def.live = def.asr;

  const fallback: SpeechConfig["fallback"] = {};
  if (raw.fallback !== undefined && raw.fallback !== null) {
    if (!isFields(raw.fallback)) throw new Error(`${ctx}.fallback must map asr, tts and live to lists of providers`);
    for (const [role, list] of Object.entries(raw.fallback)) {
      const where = `${ctx}.fallback.${role}`;
      if (!(SPEECH_ROLES as readonly string[]).includes(role)) throw new Error(`${ctx}.fallback has unknown key "${role}"`);
      if (!Array.isArray(list) || list.length === 0) throw new Error(`${where} must be a non-empty list of providers`);
      const entries: string[] = [];
      for (const entry of list) {
        const p = known(entry, where);
        if (entries.includes(p)) throw new Error(`${where} lists ${p} twice`);
        if (byName.get(p)!.kind !== "dashscope" && !can(p, role as SpeechRole)) throw new Error(`${where}: ${p} (${byName.get(p)!.kind}) cannot ${ROLE_CAPABILITY[role as SpeechRole]}`);
        entries.push(p);
      }
      fallback[role as SpeechRole] = entries;
    }
  }
  if (!fallback.live && fallback.asr) {
    const live = fallback.asr.filter((p) => byName.get(p)!.kind !== "dashscope" && can(p, "live"));
    if (live.length) fallback.live = live;
  }

  const voices: SpeechConfig["voices"] = {};
  if (raw.voices !== undefined && raw.voices !== null) {
    if (!isFields(raw.voices)) throw new Error(`${ctx}.voices must map a voice name to each provider's own voice`);
    for (const [voice, map] of Object.entries(raw.voices)) {
      const where = `${ctx}.voices.${voice}`;
      if (!VOICE_PATTERN.test(voice) || voice.includes("/")) throw new Error(`${ctx}.voices: invalid voice name "${voice}"`);
      if (byName.has(voice)) throw new Error(`${where}: a voice may not be named like a provider`);
      if (!isFields(map) || Object.keys(map).length === 0) throw new Error(`${where} must map providers to their own voice names`);
      const out: Record<string, string> = {};
      for (const [p, own] of Object.entries(map)) {
        known(p, where);
        if (!KIND_CAPABILITIES[byName.get(p)!.kind].includes("speak") && byName.get(p)!.kind !== "dashscope") throw new Error(`${where}: ${p} (${byName.get(p)!.kind}) cannot speak`);
        if (typeof own !== "string" || !VOICE_PATTERN.test(own.trim())) throw new Error(`${where}.${p} must be a voice name`);
        out[p] = own.trim();
      }
      voices[voice] = out;
    }
  }
  const terms = parseTerms(raw.terms, `${ctx}.terms`);
  return { config: { providers, default: def, fallback, voices, off, ...(terms.length ? { terms } : {}) }, warnings };
}

/**
 * `terms:` (docs/speech.md#terms): the names and words the person says that a recognizer would
 * otherwise get wrong, sent as one `, `-joined text, so a term holds no comma or line break and the
 * whole stays within the recognizer's context limit. A term twice is refused, as a fallback entry is.
 */
function parseTerms(raw: unknown, where: string): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error(`${where} must be a list of words: terms: [skill, ai-space]`);
  const out: string[] = [];
  for (const entry of raw) {
    // A bare number or yes/no is read by YAML as something else; quoted it stays as written.
    if (typeof entry !== "string" || !entry.trim()) throw new Error(`${where}: ${JSON.stringify(entry)} must be a word or a name (quote it when YAML reads it as a number or a boolean)`);
    const term = entry.trim();
    if (/[,，\r\n]/.test(term)) throw new Error(`${where}: "${term}" holds a comma or a line break; give each term as its own entry`);
    if (out.some((t) => t.toLowerCase() === term.toLowerCase())) throw new Error(`${where} lists ${term} twice`);
    out.push(term);
  }
  const length = out.join(", ").length;
  if (length > MAX_CONTEXT_CHARS) throw new Error(`${where} is ${length} characters joined; at most ${MAX_CONTEXT_CHARS}: keep it to the words that actually go wrong`);
  return out;
}

function parseProvider(name: string, kind: SpeechKind, raw: Record<string, unknown>, env: Record<string, string | undefined>): { spec: ProviderSpec; off?: string } {
  const ctx = `${PROVIDERS_FILE}: speech provider ${name}`;
  const allowed: Record<SpeechKind, string[]> = {
    "voice-studio": ["kind", "app", "machine"],
    "speech-server": ["kind", "url", "urls", "apiKeyEnv"],
    "openai-compatible": ["kind", "url", "apiKeyEnv", "asrModel", "ttsModel", "voice", "voices", "selfHosted", "responseFormat", "price", "gateway", "provider"],
    minimax: ["kind", "url", "site", "apiKeyEnv", "asrModel", "ttsModel", "voice", "voices", "price", "gateway", "provider"],
    gemini: ["kind", "apiKeyEnv", "model", "url"],
    dashscope: ["kind", "apiKeyEnv", "url", "asrModel", "ttsModel", "voice", "voices", "price"],
  };
  for (const key of Object.keys(raw)) {
    if (allowed[kind].includes(key)) continue;
    // The two ways to reach a speech server: the app through this space or a peer, or a server at its own address.
    const hint = kind === "voice-studio" && allowed["speech-server"].includes(key) ? " (a speech server reached at its own address is kind: speech-server)"
      : kind === "speech-server" && allowed["voice-studio"].includes(key) ? " (the voice-studio app on this space or a peer is kind: voice-studio)"
      : "";
    throw new Error(`${ctx} has unknown key "${key}"${hint}`);
  }
  switch (kind) {
    case "speech-server":
      return parseSpeechServer(name, raw, ctx, env);
    case "voice-studio": {
      const app = optionalString(raw.app, `${ctx}: app`) ?? "voice-studio";
      if (!PROVIDER_NAME_PATTERN.test(app)) throw new Error(`${ctx}: app must be an app name`);
      const machine = optionalString(raw.machine, `${ctx}: machine`);
      if (machine !== undefined && !PROVIDER_NAME_PATTERN.test(machine)) throw new Error(`${ctx}: machine must be a peer name`);
      return { spec: { name, kind, app, ...(machine ? { machine } : {}) } };
    }
    case "openai-compatible": {
      const retired = raw.gateway === "magpie";
      const via = retired ? undefined : parseGatewayShorthand(raw, ctx);
      let url = (optionalString(raw.url, `${ctx}: url`) ?? OPENAI_URL).replace(/\/+$/, "");
      // The built-in gateway's address is known once ai-space listens (buildAdapters).
      if (via || retired) url = "";
      if (url && !/^https?:\/\/[^\s/]+/.test(url)) throw new Error(`${ctx}: url must be an http(s) URL`);
      const apiKeyEnv = optionalString(raw.apiKeyEnv, `${ctx}: apiKeyEnv`);
      if (apiKeyEnv !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) throw new Error(`${ctx}: apiKeyEnv must name an environment variable`);
      const apiKey = apiKeyEnv ? env[apiKeyEnv]?.trim() || undefined : undefined;
      const model = (key: string, fallback: string) => {
        const v = optionalString(raw[key], `${ctx}: ${key}`) ?? fallback;
        if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(v)) throw new Error(`${ctx}: ${key} must name a model`);
        // Through a gateway a model is the gateway's id for it: `<provider>/<model>`.
        return via ? `${via.provider}/${v}` : v;
      };
      const { voice, voices } = parseVoices(raw, ctx);
      if (raw.selfHosted !== undefined && typeof raw.selfHosted !== "boolean") throw new Error(`${ctx}: selfHosted must be true or false`);
      const responseFormat = optionalString(raw.responseFormat, `${ctx}: responseFormat`);
      if (responseFormat !== undefined && responseFormat !== "json" && responseFormat !== "verbose_json") throw new Error(`${ctx}: responseFormat must be json or verbose_json`);
      const price = parsePrice(raw.price, ctx);
      const spec: OpenAiSpec = {
        name, kind, url, asrModel: model("asrModel", "whisper-1"), ttsModel: model("ttsModel", "tts-1"),
        selfHosted: raw.selfHosted === true,
        ...(apiKeyEnv ? { apiKeyEnv } : {}), ...(apiKey ? { apiKey } : {}), ...(voice ? { voice } : {}), ...(voices ? { voices } : {}),
        ...(responseFormat ? { responseFormat: responseFormat as OpenAiSpec["responseFormat"] } : {}), ...(price ? { price } : {}),
        ...(via ? { gateway: via } : {}),
      };
      // A file from before still loads: this provider is off and says what to write, the others answer.
      if (retired) return { spec, off: "gateway: magpie is no longer looked up; write the gateway's address instead, such as url: http://127.0.0.1:3425/v1, with its models as <provider>/<model>" };
      return { spec, ...(apiKeyEnv && !apiKey ? { off: `${apiKeyEnv} is not set` } : {}) };
    }
    case "minimax":
      return parseMinimax(name, raw, ctx, env);
    case "gemini":
      return parseGemini(name, raw, ctx, env);
    case "dashscope": {
      const apiKeyEnv = optionalString(raw.apiKeyEnv, `${ctx}: apiKeyEnv`);
      return { spec: { name, kind, ...(apiKeyEnv ? { apiKeyEnv } : {}) }, off: "the dashscope kind is not built yet (docs/speech.md#later)" };
    }
  }
}

/**
 * `kind: speech-server` (docs/speech.md#speech-server): a server that speaks the speech-server interface
 * (the voice-studio app is one), at its own addresses, with its token in the environment.
 *
 *   gpu:
 *     kind: speech-server
 *     urls:
 *       - http://192.168.3.48:8920                            # home: the LAN address, preferred
 *       - { url: https://voice.example.com, headersEnv: VOICE_ACCESS }   # away: the tunnel, behind Cloudflare Access
 *     apiKeyEnv: VOICE_STUDIO_TOKEN
 *
 * `url:` is the one-address form. Each address is an http(s) base URL, optionally with a path prefix, no credentials, no
 * query; plain http only for a host `isLocalHost` accepts, since the token travels in a header.
 */
function parseSpeechServer(name: string, raw: Record<string, unknown>, ctx: string, env: Record<string, string | undefined>): { spec: SpeechServerSpec; off?: string } {
  if (raw.url !== undefined && raw.urls !== undefined) throw new Error(`${ctx}: give url (one address) or urls (a list), not both`);
  const list: unknown[] = raw.urls !== undefined ? (Array.isArray(raw.urls) ? raw.urls : [null]) : raw.url !== undefined ? [raw.url] : [];
  if (raw.urls !== undefined && (!Array.isArray(raw.urls) || raw.urls.length === 0)) throw new Error(`${ctx}: urls must be a non-empty list of addresses`);
  if (!list.length) throw new Error(`${ctx}: give the server's address: url (one) or urls (a list, the first preferred)`);
  const addresses = list.map((entry, i) => parseAddress(entry, `${ctx}: ${raw.urls !== undefined ? `urls[${i}]` : "url"}`, env));
  const seen = new Set<string>();
  for (const a of addresses) {
    if (seen.has(a.url)) throw new Error(`${ctx}: ${a.url} is listed twice`);
    seen.add(a.url);
  }
  const apiKeyEnv = optionalString(raw.apiKeyEnv, `${ctx}: apiKeyEnv`);
  if (!apiKeyEnv || !ENV_NAME.test(apiKeyEnv)) throw new Error(`${ctx}: apiKeyEnv must name the environment variable that holds the server's token`);
  const token = env[apiKeyEnv]?.trim() || undefined;
  const spec: SpeechServerSpec = { name, kind: "speech-server", addresses, apiKeyEnv, ...(token ? { token } : {}) };
  const off = !token ? `${apiKeyEnv} is not set`
    : addresses.every((a) => a.off) ? addresses.map((a) => `${a.host}: ${a.off}`).join("; ")
    : undefined;
  return { spec, ...(off ? { off } : {}) };
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Headers the adapter sets itself; an access layer's headers may not replace them. */
const OWN_HEADERS = new Set(["authorization", "host", "cookie", "content-type", "content-length", "transfer-encoding", "connection", "upgrade"]);

function parseAddress(entry: unknown, ctx: string, env: Record<string, string | undefined>): SpeechServerAddress {
  let raw: unknown = entry;
  let headersEnv: string | undefined;
  if (isFields(entry)) {
    for (const key of Object.keys(entry)) if (key !== "url" && key !== "headersEnv") throw new Error(`${ctx} has unknown key "${key}"`);
    raw = entry.url;
    headersEnv = optionalString(entry.headersEnv, `${ctx}: headersEnv`);
    if (headersEnv !== undefined && !ENV_NAME.test(headersEnv)) throw new Error(`${ctx}: headersEnv must name an environment variable`);
  }
  if (typeof raw !== "string" || !raw.trim()) throw new Error(`${ctx} must be an address (http://host:port) or { url, headersEnv }`);
  const text = raw.trim();
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    throw new Error(`${ctx}: ${text} is not a URL`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`${ctx}: ${text} must be http:// or https://`);
  if (u.username || u.password) throw new Error(`${ctx}: ${text} carries credentials; the token goes in apiKeyEnv`);
  if (u.search || u.hash || text.includes("?") || text.includes("#")) throw new Error(`${ctx}: ${text} must not carry a query or a fragment`);
  const local = isLocalHost(u.hostname);
  if (u.protocol === "http:" && !local) throw new Error(`${ctx}: ${text}: plain http only for a loopback, private-range, link-local, .local or .home.arpa host; use https://, the token travels in a header`);
  if (headersEnv && u.protocol !== "https:") throw new Error(`${ctx}: headersEnv (an access layer's credentials) is sent to https:// addresses only`);
  const url = `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
  let headers: Record<string, string> | undefined;
  let off: string | undefined;
  if (headersEnv) {
    const value = env[headersEnv]?.trim();
    if (!value) off = `${headersEnv} is not set`;
    else {
      try {
        headers = parseHeaders(value);
        const own = Object.keys(headers).find((h) => OWN_HEADERS.has(h.toLowerCase()) || h.toLowerCase().startsWith("sec-websocket-"));
        if (own) throw new Error(`${own} is set by the adapter itself`);
      } catch (e) {
        headers = undefined;
        off = `${headersEnv}: ${(e as Error).message}`;
      }
    }
  }
  return { url, host: u.host, local, ...(headersEnv ? { headersEnv } : {}), ...(headers ? { headers } : {}), ...(off ? { off } : {}) };
}

/**
 * Hosts plain http may go to (docs/speech.md#speech-server), by the name as written, without resolving it:
 * IPv4 loopback 127/8, RFC 1918 (10/8, 172.16/12, 192.168/16) and link-local 169.254/16; IPv6 loopback
 * ::1, link-local fe80::/10 and unique-local fc00::/7; the names `localhost`, `*.local` (mDNS) and
 * `*.home.arpa` (RFC 8375). Not 100.64/10 (carrier-grade NAT is shared with strangers), not a bare
 * single-label name (it resolves through whatever search domain the network hands out).
 */
export function isLocalHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".home.arpa")) return true;
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  if (h.includes(":")) {
    if (h === "::1") return true;
    const first = parseInt(h.split(":")[0] || "0", 16);
    return (first & 0xffc0) === 0xfe80 || (first & 0xfe00) === 0xfc00;
  }
  return false;
}

function parseVoices(raw: Record<string, unknown>, ctx: string): { voice?: string; voices?: string[] } {
  const voice = optionalString(raw.voice, `${ctx}: voice`);
  if (voice !== undefined && !VOICE_PATTERN.test(voice)) throw new Error(`${ctx}: voice must be a voice name`);
  let voices: string[] | undefined;
  if (raw.voices !== undefined) {
    if (!Array.isArray(raw.voices) || !raw.voices.every((v) => typeof v === "string" && VOICE_PATTERN.test(v.trim()))) throw new Error(`${ctx}: voices must be a list of voice names`);
    voices = (raw.voices as string[]).map((v) => v.trim());
    if (voice && !voices.includes(voice)) throw new Error(`${ctx}: voice ${voice} is not in its voices list`);
  }
  return { ...(voice ? { voice } : {}), ...(voices ? { voices } : {}) };
}

/**
 * `kind: minimax`: either `gateway: space` with `provider:` (the key and the host are that
 * gateway.yaml provider's), or a hand-written entry with `apiKeyEnv` and `site: cn | intl` or `url`.
 * Models are MiniMax's own ids, never `<provider>/<model>`: nothing goes through the gateway.
 */
function parseMinimax(name: string, raw: Record<string, unknown>, ctx: string, env: Record<string, string | undefined>): { spec: MinimaxSpec; off?: string } {
  const via = optionalString(raw.gateway, `${ctx}: gateway`);
  const provider = optionalString(raw.provider, `${ctx}: provider`);
  const model = (key: string, fallback: string) => {
    const v = optionalString(raw[key], `${ctx}: ${key}`) ?? fallback;
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(v)) throw new Error(`${ctx}: ${key} must name a model`);
    return v;
  };
  const { voice, voices } = parseVoices(raw, ctx);
  const price = parsePrice(raw.price, ctx);
  const common = {
    name, kind: "minimax" as const, asrModel: model("asrModel", MINIMAX_DEFAULT_MODELS.asr), ttsModel: model("ttsModel", MINIMAX_DEFAULT_MODELS.tts),
    ...(voice ? { voice } : {}), ...(voices ? { voices } : {}), ...(price ? { price } : {}),
  };
  if (via !== undefined || provider !== undefined) {
    if (via !== "space") throw new Error(`${ctx}: a minimax provider takes its key from the built-in model gateway only: gateway: space`);
    if (!provider || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(provider)) throw new Error(`${ctx}: gateway: space needs provider: the gateway's provider name`);
    if (raw.url !== undefined || raw.site !== undefined || raw.apiKeyEnv !== undefined) throw new Error(`${ctx}: through a gateway provider the host and the key are its own; drop url, site and apiKeyEnv`);
    return { spec: { ...common, url: "", gateway: { via: "space", provider } } };
  }
  const site = optionalString(raw.site, `${ctx}: site`);
  if (site !== undefined && site !== "cn" && site !== "intl") throw new Error(`${ctx}: site must be cn (api.minimaxi.com) or intl (api.minimax.io)`);
  const given = optionalString(raw.url, `${ctx}: url`);
  if (given !== undefined && site !== undefined) throw new Error(`${ctx}: give url or site, not both`);
  if (given === undefined && site === undefined) throw new Error(`${ctx}: name the site (site: cn or site: intl): a key from one is refused at the other`);
  const url = (given ?? MINIMAX_SITES[site as "cn" | "intl"]).replace(/\/+$/, "");
  if (!/^https?:\/\/[^\s/]+$/.test(url)) throw new Error(`${ctx}: url must be the API's origin (https://api.minimaxi.com), without a path`);
  const apiKeyEnv = optionalString(raw.apiKeyEnv, `${ctx}: apiKeyEnv`);
  if (!apiKeyEnv || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) throw new Error(`${ctx}: apiKeyEnv must name the environment variable that holds the key`);
  const apiKey = env[apiKeyEnv]?.trim() || undefined;
  return { spec: { ...common, url, apiKeyEnv, ...(apiKey ? { apiKey } : {}) }, ...(apiKey ? {} : { off: `${apiKeyEnv} is not set` }) };
}

/**
 * `kind: gemini` (docs/speech.md#gemini): live transcription through Google's Live API.
 *
 *   gemini:
 *     kind: gemini
 *     apiKeyEnv: GEMINI_API_KEY        # optional: default shown
 *     model: gemini-transcribe-live-1  # optional: default shown
 *     url: wss://…                     # optional: the Live API's socket, default Google's
 */
function parseGemini(name: string, raw: Record<string, unknown>, ctx: string, env: Record<string, string | undefined>): { spec: GeminiSpec; off?: string } {
  const apiKeyEnv = optionalString(raw.apiKeyEnv, `${ctx}: apiKeyEnv`) ?? GEMINI_KEY_ENV;
  if (!ENV_NAME.test(apiKeyEnv)) throw new Error(`${ctx}: apiKeyEnv must name an environment variable`);
  const model = (optionalString(raw.model, `${ctx}: model`) ?? GEMINI_DEFAULT_MODEL).replace(/^models\//, "");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(model)) throw new Error(`${ctx}: model must name a Live API model (gemini-transcribe-live-1)`);
  const url = optionalString(raw.url, `${ctx}: url`) ?? GEMINI_LIVE_URL;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`${ctx}: url ${url} is not a URL`);
  }
  // The key travels in a header: wss only, except to this machine or the LAN (a test server, a proxy).
  if (u.protocol !== "wss:" && !(u.protocol === "ws:" && isLocalHost(u.hostname))) throw new Error(`${ctx}: url must be a wss:// address (ws:// only for a loopback or private-range host)`);
  if (u.username || u.password) throw new Error(`${ctx}: url carries credentials; the key goes in apiKeyEnv`);
  const apiKey = env[apiKeyEnv]?.trim() || undefined;
  return { spec: { name, kind: "gemini", apiKeyEnv, model, url, ...(apiKey ? { apiKey } : {}) }, ...(apiKey ? {} : { off: `${apiKeyEnv} is not set` }) };
}

/**
 * `gateway: space` with `provider: <name>` on an openai-compatible provider: it then
 * speaks to the built-in model gateway's `/v1/audio/*` as that provider, with no url or key of its own.
 */
function parseGatewayShorthand(raw: Record<string, unknown>, ctx: string): OpenAiSpec["gateway"] {
  const via = optionalString(raw.gateway, `${ctx}: gateway`);
  const provider = optionalString(raw.provider, `${ctx}: provider`);
  if (via === undefined) {
    if (provider !== undefined) throw new Error(`${ctx}: provider names a model gateway's provider; add gateway: space`);
    return undefined;
  }
  if (via !== "space") throw new Error(`${ctx}: gateway must be space (for another gateway, give its url)`);
  if (!provider || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(provider)) throw new Error(`${ctx}: gateway: ${via} needs provider: the gateway's provider name`);
  if (raw.url !== undefined || raw.apiKeyEnv !== undefined) throw new Error(`${ctx}: through a model gateway the url and the key are the gateway's; drop url and apiKeyEnv`);
  if (raw.selfHosted !== undefined) throw new Error(`${ctx}: selfHosted does not apply through a model gateway`);
  return { via, provider };
}

/**
 * Speech providers that name a provider of the built-in model gateway it does not have, or one
 * without the base they need (`openai` for openai-compatible, either for minimax), or one that is off: turned off with the reason (a warning each), as a
 * provider whose key is missing is.
 */
export function checkGatewayProviders(config: SpeechConfig, has: (provider: string) => { off?: string; openai: boolean; messages?: boolean } | undefined, configured: boolean): string[] {
  const warnings: string[] = [];
  for (const p of config.providers) {
    if ((p.kind !== "openai-compatible" && p.kind !== "minimax") || p.gateway?.via !== "space" || config.off[p.name]) continue;
    const g = has(p.gateway.provider);
    // A minimax provider needs only a host to read: either base names it.
    const why = !configured ? "the built-in model gateway is off (no gateway.yaml)"
      : !g ? `${p.gateway.provider} is not a provider of gateway.yaml`
      : p.kind === "openai-compatible" && !g.openai ? `the model gateway's provider ${p.gateway.provider} has no openai base`
      : p.kind === "minimax" && !g.openai && !g.messages ? `the model gateway's provider ${p.gateway.provider} has no base to read the host from`
      : g.off ? `the model gateway's provider ${p.gateway.provider} is off (${g.off})`
      : undefined;
    if (why) {
      config.off[p.name] = why;
      warnings.push(`speech provider ${p.name} is off: ${why}`);
    }
  }
  return warnings;
}

function parsePrice(raw: unknown, ctx: string): Price | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isFields(raw)) throw new Error(`${ctx}: price must be a mapping`);
  const out: Price = {};
  for (const [key, v] of Object.entries(raw)) {
    if (key !== "transcribePerMinute" && key !== "speakPerMillionChars") throw new Error(`${ctx}: price has unknown key "${key}"`);
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new Error(`${ctx}: price.${key} must be a number of USD`);
    out[key] = v;
  }
  return out;
}

/** The file when it has a `speech:` section, else the built-in single provider. */
export async function loadSpeech(workspaceHome: string, env: Record<string, string | undefined> = process.env): Promise<LoadedSpeech> {
  const file = Bun.file(join(workspaceHome, PROVIDERS_FILE));
  if (!(await file.exists())) return { config: builtinSpeech(), source: "builtin", warnings: [] };
  const { config, warnings, source } = parseProvidersYaml(await file.text(), env);
  return { config, source, warnings };
}
