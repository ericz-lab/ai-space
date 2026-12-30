/**
 * This machine is never reached through a proxy. With `HTTP_PROXY` set, Bun's fetch, the agent CLIs
 * and the apps send requests to 127.0.0.1 to the proxy too, unless `NO_PROXY` names it: the
 * built-in model gateway, the Space API and an app's health check then fail there, and the proxy sees
 * prompts and tokens. Every process of ai-space, and every environment it builds for a child, names
 * loopback in both spellings (docs/install.md#behind-a-proxy).
 */

type Env = Record<string, string | undefined>;

const PROXIES = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"];
export const NO_PROXY_KEYS = ["NO_PROXY", "no_proxy"] as const;
const HOSTS = ["127.0.0.1", "localhost", "::1"];
/** What an environment without a list of its own gets: a list read later (the workspace `.env`) replaces it. */
export const LOOPBACK_ONLY = HOSTS.join(",");

/**
 * Adds loopback to `NO_PROXY` and `no_proxy` of `env` when it names a proxy; the person's entries
 * stay. Which spelling wins differs per tool, so one that is missing takes the other's list first.
 */
export function bypassLoopback<T extends Env>(env: T): T {
  if (!PROXIES.some((k) => env[k]?.trim())) return env;
  const own = (k: string) => (env[k]?.trim() && env[k] !== LOOPBACK_ONLY ? env[k] : undefined);
  const lists = NO_PROXY_KEYS.map((k, i) => own(k) ?? own(NO_PROXY_KEYS[1 - i]!) ?? "");
  NO_PROXY_KEYS.forEach((k, i) => {
    const entries = lists[i]!.split(/[\s,]+/).filter(Boolean);
    // `*` alone already means every host, and only alone.
    if (entries.includes("*")) (env as Env)[k] = lists[i];
    else (env as Env)[k] = [...entries, ...HOSTS.filter((h) => !entries.includes(h))].join(",");
  });
  return env;
}

/**
 * The HTTP proxy `env` names for a TLS connection to the name `host`, as `fetch` would take it; undefined without one,
 * and when `NO_PROXY` lists the host or a domain it is in.
 */
export function proxyFor(host: string, port: number, env: Env): URL | undefined {
  const raw = env.https_proxy?.trim() || env.HTTPS_PROXY?.trim();
  if (!raw) return undefined;
  const name = host.toLowerCase();
  const direct = (env.no_proxy?.trim() || env.NO_PROXY || "").toLowerCase().split(/[\s,]+/).filter(Boolean).some((entry) => {
    if (entry === "*") return true;
    const [, domain = "", only] = /^(?:\*?\.)?(.*?)(?::(\d+))?$/.exec(entry) ?? [];
    return domain !== "" && (!only || Number(only) === port) && (name === domain || name.endsWith(`.${domain}`));
  });
  if (direct) return undefined;
  const url = URL.parse(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`);
  return url && (url.protocol === "http:" || url.protocol === "https:") ? url : undefined;
}

/**
 * A client WebSocket that takes the way out `fetch` takes: Bun's reads no proxy from the environment by itself. An
 * encrypted address goes through `HTTPS_PROXY` (`CONNECT`) unless `NO_PROXY` lists its host; a plain `ws:` one, which
 * is on this machine or a private network, and loopback under any name never do. Throws as `new WebSocket` does.
 */
export function openSocket(url: string, opts: { headers?: Record<string, string>; protocols?: string[] } = {}, env: Env = process.env): WebSocket {
  const u = URL.parse(url);
  const host = u?.hostname.replace(/^\[|\]$/g, "") ?? "";
  const loopback = host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127(?:\.\d+){3}$/.test(host);
  const proxy = u?.protocol === "wss:" && !loopback ? proxyFor(host, Number(u.port) || 443, env) : undefined;
  return new WebSocket(url, { ...opts, ...(proxy ? { proxy: proxy.href } : {}) } as unknown as string[]);
}
