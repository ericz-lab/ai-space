import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { DirectConfig, MeshConfig, RouterConfig } from "./types.ts";

/**
 * `SPACE_ROUTER*` and `SPACE_DOMAIN` from the environment. A bad value turns
 * the router off with a warning instead of stopping the boot: `setup` runs
 * through the same loader and must still be able to fix the file.
 */

export const DEFAULT_ROUTER_PORT = 8080;
export const DEFAULT_DIRECT_PORT = 8443;
export const DEFAULT_MESH_PORT = 8443;

const LABEL = "[a-z0-9]([a-z0-9-]*[a-z0-9])?";
const DOMAIN_RE = new RegExp(`^${LABEL}(\\.${LABEL})+$`);

export function isHostname(s: string): boolean {
  return DOMAIN_RE.test(s);
}

/** The panel's public address, `https://<SPACE_PANEL_HOST>`, for links in what ai-space sends; empty without a panel host. */
export function panelOrigin(config: Pick<RouterConfig, "panelHost">): string {
  return config.panelHost ? `https://${config.panelHost}` : "";
}

export function loadRouterConfig(env: Record<string, string | undefined>): { config: RouterConfig; warnings: string[] } {
  const warnings: string[] = [];
  let backend = (env.SPACE_ROUTER?.trim().toLowerCase() || "none") as RouterConfig["backend"];
  if (backend !== "none" && backend !== "caddy") {
    warnings.push(`SPACE_ROUTER=${env.SPACE_ROUTER} is not none or caddy; the router is off`);
    backend = "none";
  }
  let domain = env.SPACE_DOMAIN?.trim().toLowerCase().replace(/\.$/, "") ?? "";
  if (domain && !isHostname(domain)) {
    warnings.push(`SPACE_DOMAIN=${env.SPACE_DOMAIN} is not a domain name (letters, digits, dashes, dots; no scheme); ignored`);
    domain = "";
  }
  if (backend === "caddy" && !domain) {
    warnings.push("SPACE_ROUTER=caddy needs SPACE_DOMAIN (the wildcard's domain); the router is off");
    backend = "none";
  }
  const rawPort = env.SPACE_ROUTER_PORT?.trim();
  let port = rawPort ? Number(rawPort) : DEFAULT_ROUTER_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    warnings.push(`SPACE_ROUTER_PORT=${rawPort} is not a port; using ${DEFAULT_ROUTER_PORT}`);
    port = DEFAULT_ROUTER_PORT;
  }
  let panelHost = env.SPACE_PANEL_HOST?.trim().toLowerCase().replace(/\.$/, "") ?? "";
  if (panelHost && !isHostname(panelHost)) {
    warnings.push(`SPACE_PANEL_HOST=${env.SPACE_PANEL_HOST} is not a hostname; ignored`);
    panelHost = "";
  }
  const rawFallback = env.SPACE_ROUTER_FALLBACK?.trim() ?? "";
  let fallback = "";
  if (rawFallback) {
    const m = /^(?:(?:127\.0\.0\.1|localhost):)?(\d{1,5})$/.exec(rawFallback);
    const p = m ? Number(m[1]) : 0;
    if (p >= 1 && p <= 65535) fallback = `127.0.0.1:${p}`;
    else warnings.push(`SPACE_ROUTER_FALLBACK=${rawFallback} is not a loopback port (9071 or 127.0.0.1:9071); unknown hostnames keep the 404`);
  }
  const direct = loadDirect(env, { on: backend === "caddy", domain, port }, warnings);
  const mesh = loadMesh(env, { on: backend === "caddy", domain, port, direct: direct?.domain }, warnings);
  return { config: { backend, domain, port, panelHost, caddyBin: env.SPACE_ROUTER_CADDY?.trim() || "caddy", fallback, ...(direct ? { direct } : {}), ...(mesh ? { mesh } : {}) }, warnings };
}

/**
 * `SPACE_DIRECT_*` (docs/router.md#the-direct-origin): on only with the router, a domain, and a certificate and
 * key that exist. Anything missing turns it off with a warning; the router itself is unaffected.
 */
function loadDirect(env: Record<string, string | undefined>, router: { on: boolean; domain: string; port: number }, warnings: string[]): DirectConfig | undefined {
  const raw = env.SPACE_DIRECT_DOMAIN?.trim() ?? "";
  if (!raw) return undefined;
  const off = (why: string) => { warnings.push(`${why}; the direct origin is off`); return undefined; };
  const domain = raw.toLowerCase().replace(/\.$/, "");
  if (!isHostname(domain)) return off(`SPACE_DIRECT_DOMAIN=${raw} is not a domain name`);
  if (!router.on) return off("SPACE_DIRECT_DOMAIN needs SPACE_ROUTER=caddy");
  if (domain === router.domain) return off("SPACE_DIRECT_DOMAIN must differ from SPACE_DOMAIN");
  const rawPort = env.SPACE_DIRECT_PORT?.trim();
  const port = rawPort ? Number(rawPort) : DEFAULT_DIRECT_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === router.port) return off(`SPACE_DIRECT_PORT=${rawPort} is not a port other than SPACE_ROUTER_PORT`);
  const cert = certFile(env, "SPACE_DIRECT_CERT");
  if (typeof cert === "string") return off(cert);
  const key = certFile(env, "SPACE_DIRECT_KEY");
  if (typeof key === "string") return off(key);
  const origins: string[] = [];
  for (const o of (env.SPACE_DIRECT_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    let u: URL | undefined;
    try { u = new URL(o); } catch { /* reported below */ }
    if (u && u.protocol === "https:" && !u.username && !u.password && (u.pathname === "/" || u.pathname === "") && !u.search && !u.hash) origins.push(u.origin);
    else warnings.push(`SPACE_DIRECT_ORIGINS: ${o} is not an https origin; ignored`);
  }
  return { domain, port, cert: cert.path, key: key.path, origins };
}

/** A certificate or key setting: an absolute path that exists, or what is wrong with it. */
function certFile(env: Record<string, string | undefined>, name: string): { path: string } | string {
  const v = env[name]?.trim() ?? "";
  // A space, a quote or a brace in the Caddyfile breaks the reload for every app.
  if (!v || !isAbsolute(v) || !/^[^\s"'{}]+$/.test(v)) return `${name} must be the absolute path of a file`;
  if (!existsSync(v)) return `${name}=${v} does not exist`;
  return { path: v };
}

/**
 * `SPACE_MESH_DOMAIN`, `SPACE_MESH_PORT`, `SPACE_MESH_CERT`, `SPACE_MESH_KEY` (docs/router.md#the-mesh-origin): on only with
 * the router, a domain of its own (not `SPACE_DOMAIN`, not `SPACE_DIRECT_DOMAIN`), and a certificate and key that exist. The
 * port may be the direct origin's (the sites bind other addresses), never the router's. Anything missing turns it off with a
 * warning; nothing else is affected.
 */
function loadMesh(env: Record<string, string | undefined>, router: { on: boolean; domain: string; port: number; direct?: string }, warnings: string[]): MeshConfig | undefined {
  const raw = env.SPACE_MESH_DOMAIN?.trim() ?? "";
  if (!raw) return undefined;
  const off = (why: string) => { warnings.push(`${why}; the mesh origin is off`); return undefined; };
  const domain = raw.toLowerCase().replace(/\.$/, "");
  if (!isHostname(domain)) return off(`SPACE_MESH_DOMAIN=${raw} is not a domain name`);
  if (!router.on) return off("SPACE_MESH_DOMAIN needs SPACE_ROUTER=caddy");
  if (domain === router.domain) return off("SPACE_MESH_DOMAIN must differ from SPACE_DOMAIN");
  if (domain === router.direct) return off("SPACE_MESH_DOMAIN must differ from SPACE_DIRECT_DOMAIN");
  const rawPort = env.SPACE_MESH_PORT?.trim();
  const port = rawPort ? Number(rawPort) : DEFAULT_MESH_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === router.port) return off(`SPACE_MESH_PORT=${rawPort} is not a port other than SPACE_ROUTER_PORT`);
  const cert = certFile(env, "SPACE_MESH_CERT");
  if (typeof cert === "string") return off(cert);
  const key = certFile(env, "SPACE_MESH_KEY");
  if (typeof key === "string") return off(key);
  return { domain, port, cert: cert.path, key: key.path };
}
