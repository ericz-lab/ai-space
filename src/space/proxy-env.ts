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
 * stay. Which spelling wins differs per tool, so one that is missing takes the other's list first. `also`: hosts the
 * process is given the address of, which are its own network too.
 */
export function bypassLoopback<T extends Env>(env: T, also: string[] = []): T {
  if (!PROXIES.some((k) => env[k]?.trim())) return env;
  const own = (k: string) => (env[k]?.trim() && env[k] !== LOOPBACK_ONLY ? env[k] : undefined);
  const lists = NO_PROXY_KEYS.map((k, i) => own(k) ?? own(NO_PROXY_KEYS[1 - i]!) ?? "");
  NO_PROXY_KEYS.forEach((k, i) => {
    const entries = lists[i]!.split(/[\s,]+/).filter(Boolean);
    // `*` alone already means every host, and only alone.
    if (entries.includes("*")) (env as Env)[k] = lists[i];
    else (env as Env)[k] = [...entries, ...[...new Set([...HOSTS, ...also])].filter((h) => !entries.includes(h))].join(",");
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
 * A host of this machine or of a private network, by the name as written, without resolving it: IPv4 loopback 127/8,
 * RFC 1918 (10/8, 172.16/12, 192.168/16) and link-local 169.254/16; IPv6 loopback ::1, link-local fe80::/10 and
 * unique-local fc00::/7; the names `localhost`, `*.localhost`, `*.local` (mDNS) and `*.home.arpa` (RFC 8375). Not
 * 100.64/10 (carrier-grade NAT is shared with strangers), not a bare single-label name (it resolves through whatever
 * search domain the network hands out). Speech over plain http goes to these only (docs/speech.md#speech-server).
 */
export function isLocalHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (h.endsWith(".local") || h.endsWith(".home.arpa")) return true;
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  if (h.includes(":")) {
    const first = parseInt(h.split(":")[0] || "0", 16);
    return isLoopback(h) || (first & 0xffc0) === 0xfe80 || (first & 0xfe00) === 0xfc00;
  }
  return isLoopback(h);
}

export const isLoopback = (h: string) => h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127(?:\.\d{1,3}){3}$/.test(h);

/**
 * Whether ai-space goes to `url` without a proxy whatever the environment names: a service configured at a private
 * address is on the person's own network, where a proxy that leads out does not. `SPACE_PROXY_PRIVATE=1` says that this
 * proxy does lead there; loopback stays direct even then.
 */
export function goesDirect(url: string, env: Env = process.env): boolean {
  const host = (URL.parse(url)?.hostname ?? "").replace(/^\[|\]$/g, "").toLowerCase();
  return isLoopback(host) || (env.SPACE_PROXY_PRIVATE?.trim() !== "1" && isLocalHost(host));
}

/** `fetch` for an address the person configured (a model provider, a speech server, another machine): `goesDirect`, else as the environment says. */
export const fetchConfigured: typeof fetch = Object.assign(
  (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return fetch(input, goesDirect(url) ? { ...init, proxy: false } : init);
  },
  { preconnect: fetch.preconnect },
);

/**
 * A client WebSocket that takes the way out `fetchConfigured` takes: Bun's reads no proxy from the environment by
 * itself. An encrypted address goes through `HTTPS_PROXY` (`CONNECT`) unless `NO_PROXY` lists its host or it
 * `goesDirect`; a plain `ws:` one, which is on this machine or a private network, never does. Throws as `new WebSocket` does.
 */
export function openSocket(url: string, opts: { headers?: Record<string, string>; protocols?: string[] } = {}, env: Env = process.env): WebSocket {
  const u = URL.parse(url);
  const proxy = u?.protocol === "wss:" && !goesDirect(url, env) ? proxyFor(u.hostname, Number(u.port) || 443, env) : undefined;
  return new WebSocket(url, { ...opts, ...(proxy ? { proxy: proxy.href } : {}) } as unknown as string[]);
}
