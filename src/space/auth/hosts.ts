import type { Policy } from "./gate.ts";
import { bearer, isOwner } from "./caller.ts";

/**
 * Which `Host` names the Space API answers (docs/auth.md#host-names).
 *
 * The same-origin check (src/space/auth/caller.ts) compares `Origin` with `Host`, and with no
 * `SPACE_API_TOKEN` a request without a token is the operator. A page on another site whose
 * name its owner points at 127.0.0.1 (DNS rebinding) passes both: its `Origin` and `Host` are
 * its own name. So a request for a name this space does not know is refused unless it carries
 * a credential this space issued. Known names:
 *
 * - an IP address, `localhost` and `*.localhost` (a rebinding page always sends its own name);
 * - the panel's hostname (`SPACE_PANEL_HOST`), the router's domain and its subdomains (`SPACE_DOMAIN`);
 * - each entry of `SPACE_ALLOWED_HOSTS` (comma or space separated; `*.example.com` covers subdomains).
 *
 * Never a name under the direct domain (`SPACE_DIRECT_DOMAIN`, docs/router.md#the-direct-origin), even when one of the
 * above covers it: those sites have no access layer in front, and only the `public` `/_space/*` routes belong there. The same
 * holds for a name under the mesh domain (`SPACE_MESH_DOMAIN`, docs/router.md#the-mesh-origin), for the same reason.
 *
 * Routes whose policy is `public` or `self` are not checked: they need no secret, or check their own
 * (the delegation and worktree routes, which take a request without a token as the owner, through `unknownHost`).
 */

/** `refused`: domains whose names, and their own, are never this Space's (the direct and mesh domains). */
export type HostRules = { exact: Set<string>; suffixes: string[]; refused?: string[] };

/** The rules from the panel host, the router's domain and `SPACE_ALLOWED_HOSTS`; `direct` and `mesh`, the direct and mesh domains, are refused. */
export function hostRules(opts: { panelHost?: string; domain?: string; allowed?: string; direct?: string; mesh?: string }): HostRules {
  const exact = new Set<string>();
  const suffixes: string[] = [];
  const norm = (s: string) => s.trim().toLowerCase().replace(/\.$/, "");
  if (opts.panelHost) exact.add(norm(opts.panelHost));
  if (opts.domain) {
    exact.add(norm(opts.domain));
    suffixes.push(`.${norm(opts.domain)}`);
  }
  for (const raw of (opts.allowed ?? "").split(/[\s,]+/)) {
    const entry = norm(raw);
    if (!entry) continue;
    if (entry.startsWith("*.")) suffixes.push(entry.slice(1));
    else exact.add(entry);
  }
  const refused = [opts.direct, opts.mesh].filter((d): d is string => !!d).map(norm);
  return { exact, suffixes, ...(refused.length ? { refused } : {}) };
}

/** The name in a `Host` header, without the port, lowercased; IPv6 keeps its brackets. */
export function hostName(header: string): string {
  const h = header.trim().toLowerCase();
  if (h.startsWith("[")) return h.slice(0, h.indexOf("]") + 1);
  return h.replace(/:\d*$/, "").replace(/\.$/, "");
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/** True for a known name; a request with no `Host` (not a browser) passes. */
export function hostAllowed(header: string | null, rules: HostRules): boolean {
  if (!header) return true;
  const name = hostName(header);
  if (!name) return true;
  if (rules.refused?.some((d) => name === d || name.endsWith(`.${d}`))) return false;
  if (IPV4.test(name) || name.startsWith("[")) return true;
  if (name === "localhost" || name.endsWith(".localhost")) return true;
  return rules.exact.has(name) || rules.suffixes.some((s) => name.endsWith(s));
}

export type HostGuardOptions = {
  rules: HostRules;
  /** True when the request carries a credential this space issued (operator, hub, app, device, consumer). */
  hasCredential: (req: Request) => Promise<boolean>;
  log?: (line: string) => void;
};

/** The answer to a request for a name this space does not know. */
function hostRefusal(name: string): Response {
  return new Response(JSON.stringify({ ok: false, error: `host "${name}" is not one of this space's names (SPACE_ALLOWED_HOSTS)` }), { status: 421, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

/**
 * For a `self` route that takes a request without a token as the owner: the 421 `guardHosts` gives when such a
 * request comes for a name this space does not know (a rebinding page), else undefined. A request already let in as the
 * owner (a paired device at the remote entry, docs/remote.md) proved itself.
 */
export function unknownHost(req: Request, rules: HostRules): Response | undefined {
  const host = req.headers.get("host");
  return bearer(req) || isOwner(req) || hostAllowed(host, rules) ? undefined : hostRefusal(hostName(host ?? ""));
}

type AnyHandler = (req: any, server: any) => unknown;

/** Wraps every handler whose policy is not `public` or `self` with the host check; static routes pass through. */
export function guardHosts<T extends Record<string, unknown>>(routes: T, policies: Map<string, Policy>, opts: HostGuardOptions): T {
  const logged = new Set<string>();
  const refuse = (name: string) => {
    if (!logged.has(name)) {
      logged.add(name);
      opts.log?.(`[auth] refused a request for host "${name}" without a credential; add it to SPACE_ALLOWED_HOSTS if it is this space's name`);
    }
    return hostRefusal(name);
  };
  const guard = (h: AnyHandler): AnyHandler => async (req: Request, server: unknown) => {
    const host = req.headers.get("host");
    if (hostAllowed(host, opts.rules) || (await opts.hasCredential(req))) return h(req, server);
    return refuse(hostName(host ?? ""));
  };
  const out: Record<string, unknown> = {};
  for (const [path, value] of Object.entries(routes)) {
    const policy = policies.get(path) ?? "owner";
    if (policy === "public" || policy === "self") out[path] = value;
    else if (typeof value === "function") out[path] = guard(value as AnyHandler);
    else if (value && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).every((k) => /^[A-Z]+$/.test(k))) {
      out[path] = Object.fromEntries(Object.entries(value).map(([m, h]) => [m, typeof h === "function" ? guard(h as AnyHandler) : h]));
    } else out[path] = value;
  }
  return out as T;
}

type PeerAddress = { requestIP?: (req: Request) => { address: string } | null } | undefined;

/** A loopback peer address: 127.0.0.0/8, ::1 or an IPv4-mapped 127 address. */
export const LOOPBACK_IP = /^(?:127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/;

/** What the log says at boot of a Server that other machines reach and that asks nobody to sign in; undefined when it is not one. */
export function openBind(host: string, auth: "external" | "builtin"): string | undefined {
  const h = host.replace(/^\[|\]$/g, "");
  if (auth === "builtin" || h === "localhost" || LOOPBACK_IP.test(h)) return undefined;
  return `SPACE_HOST=${host} with SPACE_AUTH=external: ai-space listens beyond this machine and asks nobody to sign in, so whoever reaches the port can use the panel, its agents and their shell. Set SPACE_AUTH=builtin (docs/auth.md#turning-it-on), or keep SPACE_HOST=127.0.0.1 with a tunnel and its access layer in front`;
}

const FORWARDED = ["x-forwarded-for", "forwarded", "cf-connecting-ip", "x-real-ip"];

/**
 * A request straight from this machine: a loopback peer and no proxy's forwarding headers (a tunnel
 * or the router in front always adds them). No server (an in-process call) is never one.
 */
export function fromLoopback(req: Request, server: PeerAddress): boolean {
  if (FORWARDED.some((h) => req.headers.has(h))) return false;
  const ip = server?.requestIP?.(req)?.address;
  return ip !== undefined && LOOPBACK_IP.test(ip);
}

/**
 * A panel request from a viewer at this machine (docs/router.md#a-viewer-on-this-machine), who is
 * given an app's loopback address: `fromLoopback`, not a peer's `/api/peer/*` call, whose answer
 * is shown on another machine, and `client`, a person's client by its credential (auth.ts
 * `personsClient`): an app's own call hands the url on to its users, wherever they are.
 * `SPACE_LOCAL_OPEN=off` (`on` false) turns it off for everyone.
 */
export function localViewer(req: Request, server: unknown, opts: { on?: boolean; client: (req: Request) => boolean }): boolean {
  return opts.on !== false && !new URL(req.url).pathname.startsWith("/api/peer/") && fromLoopback(req, server as PeerAddress) && opts.client(req);
}
