import { isFields } from "../decode.ts";
import { bypassLoopback, fetchConfigured, goesDirect } from "../proxy-env.ts";
import { MODEL_TIERS, type ModelTier, type TierModels } from "./types.ts";

/**
 * What a runtime needs to answer through a model gateway (docs/model-gateway.md): the environment
 * and `--settings` of a Claude Code process, for the built-in gateway (`gateway: space`) and for any
 * other one named by its address (`gateway: http://…`), and whether a gateway at an address answers.
 * ai-space does not look for other gateways, install them or change their settings.
 */

/** The key ai-space presents to a gateway named by its address: it says who calls. Not a secret. */
export const GATEWAY_CALLER_KEY = "ai-space";

/** A model id a gateway may list: `provider/model`, or a group's name. */
const GATEWAY_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;

/** The model ids of the gateway at `url`, from its `GET /v1/models`, or why there is no list. Costs no tokens. */
export async function gatewayModels(url: string, deps: { fetch?: typeof fetch; timeoutMs?: number } = {}): Promise<{ models: string[] } | { error: string }> {
  try {
    const res = await (deps.fetch ?? fetchConfigured)(`${url}/v1/models`, { headers: { authorization: `Bearer ${GATEWAY_CALLER_KEY}` }, signal: AbortSignal.timeout(deps.timeoutMs ?? 3000) });
    if (!res.ok) return { error: `${url}/v1/models answered ${res.status}` };
    const body: unknown = await res.json().catch(() => null);
    if (!isFields(body) || !Array.isArray(body.data)) return { error: `${url}/v1/models is not a model list` };
    const ids = body.data.map((m: unknown) => (isFields(m) ? m.id : undefined)).filter((id): id is string => typeof id === "string" && GATEWAY_MODEL_PATTERN.test(id));
    return { models: [...new Set(ids)] };
  } catch (e) {
    return { error: (e as Error).name === "TimeoutError" ? `no answer from ${url}` : `nothing answers at ${url}` };
  }
}

/**
 * Claude Code's names for its own model aliases, by ai-space tier: with them set, `--model haiku`
 * and the CLI's background calls (titles, summaries, subagents) also go to the pinned model.
 */
const TIER_ALIAS_ENV: Record<ModelTier, string> = {
  basic: "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  junior: "ANTHROPIC_DEFAULT_SONNET_MODEL",
  intermediate: "ANTHROPIC_DEFAULT_OPUS_MODEL",
  advanced: "ANTHROPIC_DEFAULT_FABLE_MODEL",
};

/**
 * The environment of a Claude Code process that answers through a model gateway: its address as the
 * API address, `token` (`GATEWAY_CALLER_KEY`, or the one the built-in gateway hands each process),
 * and each pinned tier as the model behind the CLI's alias for it. Only that process sees this; the
 * user's `~/.claude` is not touched, and an Anthropic key from the workspace `.env` is left out, so
 * it never goes to the gateway. With `fill`, a tier left unpinned takes the nearest pinned one (a lower one first),
 * since the built-in gateway knows no Claude alias: the CLI's background calls (titles, summaries,
 * subagents on `haiku`) must name a model it can route. `extra` is added as is.
 */
export function gatewayClaudeEnv(url: string, token: string, models: TierModels | undefined, base: Record<string, string | undefined> = process.env, opts: { fill?: boolean; extra?: Record<string, string> } = {}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...base };
  delete env.ANTHROPIC_API_KEY;
  env.ANTHROPIC_BASE_URL = url;
  env.ANTHROPIC_AUTH_TOKEN = token;
  const pins = opts.fill ? filledTiers(models) : models;
  for (const tier of MODEL_TIERS) {
    const pin = pins?.[tier];
    if (pin) env[TIER_ALIAS_ENV[tier]] = pin;
  }
  if (pins?.basic) env.ANTHROPIC_SMALL_FAST_MODEL = pins.basic;
  Object.assign(env, opts.extra);
  // An app's own `.env` may name a proxy that the Space's environment does not. A gateway on a private network is
  // reached as the Space itself reaches it (its health check above), so the process gets that one host too.
  const host = URL.parse(url)?.hostname.replace(/^\[|\]$/g, "");
  return bypassLoopback(env, host && goesDirect(url, env) ? [host] : []);
}

/**
 * A runtime's tiers through the built-in model gateway: its own `models:` pin, else the tier the
 * gateway defines (`tiers:` in gateway.yaml).
 */
export function overGatewayTiers(pins: TierModels | undefined, gateway: Partial<Record<string, string>> | undefined): TierModels {
  const out: TierModels = {};
  for (const tier of MODEL_TIERS) {
    const pick = pins?.[tier] || gateway?.[tier];
    if (pick) out[tier] = pick;
  }
  return out;
}

/** Every tier with a model: its own pin, else the nearest lower pin, else the nearest higher one. */
export function filledTiers(models: TierModels | undefined): TierModels {
  const out: TierModels = {};
  MODEL_TIERS.forEach((tier, i) => {
    const below = MODEL_TIERS.slice(0, i + 1).reverse().find((t) => models?.[t]);
    const above = MODEL_TIERS.slice(i + 1).find((t) => models?.[t]);
    const pick = below ?? above;
    if (pick) out[tier] = models![pick];
  });
  return out;
}

/**
 * The same gateway and pins as a `--settings` JSON for the CLI. Claude Code lets an `env` block in
 * the user's `~/.claude/settings.json` win over the process environment, and `--settings` win over
 * that file, so the pins go both ways: a tier ai-space pins answers with that model whatever the
 * user's file says, and a tier left unpinned is the CLI's own (its alias, or what that file maps
 * the alias to).
 */
export function gatewayClaudeSettings(url: string, token: string, models: TierModels | undefined, opts: { fill?: boolean; extra?: Record<string, string> } = {}): string {
  const env = gatewayClaudeEnv(url, token, models, {}, opts);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  return JSON.stringify({ env: out });
}

/** Is `url` a gateway address runtimes.yaml may name: http(s), a host, no path beyond `/`. */
export function validGatewayUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return (u.protocol === "http:" || u.protocol === "https:") && Boolean(u.hostname) && (u.pathname === "/" || u.pathname === "") && !u.search && !u.hash && !u.username && !u.password;
  } catch {
    return false;
  }
}
