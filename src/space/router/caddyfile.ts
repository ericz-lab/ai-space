import { PANEL_ROUTE } from "./table.ts";
import type { Route } from "./types.ts";

/**
 * The routing table as a Caddyfile. Pure and deterministic, so the file is
 * rewritten only when a route changed. Tabs, as `caddy fmt` writes them.
 *
 * TLS is the edge's job: every site is `http://` on the loopback port, so
 * Caddy never touches 80 or 443 and needs no root on any OS. The admin
 * endpoint is a unix socket in the workspace, which is how `caddy reload`
 * reaches it on Linux and macOS alike. `X-Space-User` hands the app the
 * login the access layer verified; an app should trust it only behind the
 * edge. The hostless site answers whatever arrives through the wildcard
 * and belongs to no app: a 404, or the operator's fallback target (a host
 * of many names, such as one serving a page per subdomain).
 *
 * On every app's hostname, `/_space/*` goes to ai-space itself (the usage
 * heartbeat, docs/usage.md) with `X-Space-App` set to the app: the page
 * calls its own origin, and the app name is the router's word, not the
 * page's. `X-Space-Router` carries ai-space's per-boot key with it, so a
 * client that reaches ai-space's port directly cannot name an app. The
 * panel's own site drops any `X-Space-App` a client sends.
 *
 * With the direct origin on (docs/router.md#the-direct-origin), each `wildcard` app route also gets
 * an https site on its direct name, bound to loopback with the operator's certificate: the same
 * handlers, but no access layer is in front, so no `X-Space-User`, and a client's is dropped. The
 * wildcard site of the direct domain answers its other names: the package gateway, or a 404. Its `/_space/direct`
 * goes to ai-space with the router's key and `X-Space-Road: direct` and no `X-Space-App`, as the mesh site's probe does.
 *
 * With the mesh origin on (docs/router.md#the-mesh-origin) and an address to bind, one more https site, `*.<mesh domain>`,
 * is bound to this machine's mesh address with the operator's certificate and sends every name to the package gateway, `Host`
 * kept. No access layer is in front: a client's `X-Space-User` and `X-Space-App` are dropped. Its `/_space/mesh` goes to
 * ai-space with the router's key and `X-Space-Road: mesh` and no `X-Space-App`, which no other site sends together: that is
 * how the probe knows it came through this site (direct.ts). The router renders it only for an address this machine has.
 */

export type CaddyfileOptions = {
  /** The loopback port every site listens on. */
  port: number;
  /** The admin unix socket. */
  socket: string;
  /** Directory of the per-app access logs. */
  logDir: string;
  /** ai-space's own port, the target of every app's `/_space/*`. */
  spacePort: number;
  /** `127.0.0.1:<port>` for hostnames no app claims; unset or empty = the 404. */
  fallback?: string;
  /** ai-space's per-boot key, sent as `X-Space-Router` with every app's `/_space/*`; without it ai-space ignores `X-Space-App`. */
  routerKey?: string;
  /** The direct origin: its port, certificate and key, and the package gateway (`127.0.0.1:<port>`) for its other names. */
  direct?: { domain: string; port: number; cert: string; key: string; gateway?: string };
  /** The mesh origin: its port, certificate and key, the mesh address to bind and the package gateway (`127.0.0.1:<port>`); rendered only with both. */
  mesh?: { domain: string; port: number; cert: string; key: string; address?: string; gateway?: string };
};

/** The header the mesh site sets on `/_space/mesh`, and the direct domain's wildcard site on `/_space/direct` (direct.ts `createDirectProbeRoutes`). */
export const ROAD_HEADER = "X-Space-Road";

export const CADDYFILE_HEADER = "# Written by ai-space from its registry; edits are overwritten. See docs/router.md.";

export function renderCaddyfile(routes: Route[], opts: CaddyfileOptions): string {
  const lines: string[] = [
    CADDYFILE_HEADER,
    "{",
    `\tadmin unix/${opts.socket}`,
    "\tauto_https off",
    "\tdefault_bind 127.0.0.1",
    "}",
    "",
  ];
  const active = routes.filter((r) => r.status !== "conflict").sort((a, b) => a.host.localeCompare(b.host));
  const log = (app: string) => ["\tlog {", `\t\toutput file ${opts.logDir}/${app}.log {`, "\t\t\troll_size 10MiB", "\t\t\troll_keep 3", "\t\t}", "\t}"];
  // An app's handlers. `direct`: no access layer in front, so no login to hand on, and a client's `X-Space-User` is dropped.
  const appSite = (r: Route, direct: boolean) => [
    "\thandle /_space/* {",
    `\t\treverse_proxy 127.0.0.1:${opts.spacePort} {`,
    `\t\t\theader_up X-Space-App ${r.app}`,
    ...(opts.routerKey ? [`\t\t\theader_up X-Space-Router ${opts.routerKey}`] : []),
    ...(direct ? ["\t\t\theader_up -X-Space-User"] : []),
    "\t\t}",
    "\t}",
    "\thandle {",
    `\t\treverse_proxy ${r.target} {`,
    direct ? "\t\t\theader_up -X-Space-User" : "\t\t\theader_up X-Space-User {header.Cf-Access-Authenticated-User-Email}",
    "\t\t}",
    "\t}",
  ];
  for (const r of active) {
    const site =
      r.app === PANEL_ROUTE
        ? [`\treverse_proxy ${r.target} {`, "\t\theader_up X-Space-User {header.Cf-Access-Authenticated-User-Email}", "\t\theader_up -X-Space-App", "\t}"]
        : appSite(r, false);
    lines.push(`# ${r.app}`, `http://${r.host}:${opts.port} {`, ...site, ...log(r.app), "}", "");
  }
  const d = opts.direct;
  if (d) {
    const tls = ["\tbind 127.0.0.1", `\ttls ${d.cert} ${d.key}`];
    for (const r of active) {
      if (!r.direct) continue;
      lines.push(`# ${r.app} (direct)`, `${r.direct} {`, ...tls, ...appSite(r, true), ...log(r.app), "}", "");
    }
    const other = d.gateway
      ? [`\treverse_proxy ${d.gateway} {`, "\t\theader_up -X-Space-User", "\t\theader_up -X-Space-App", "\t}"]
      : ['\trespond "no such app" 404'];
    // The probe on the domain's other names, as the mesh site has it: for a Space whose packages are known elsewhere only
    // through a connection, a package's direct name is the one place to ask (direct.ts `createDirectProbeRoutes`).
    const probe = opts.routerKey
      ? ["\thandle /_space/direct {", `\t\treverse_proxy 127.0.0.1:${opts.spacePort} {`, `\t\t\theader_up X-Space-Router ${opts.routerKey}`, `\t\t\theader_up ${ROAD_HEADER} direct`, "\t\t\theader_up -X-Space-User", "\t\t\theader_up -X-Space-App", "\t\t}", "\t}", "\thandle {", ...other.map((l) => `\t${l}`), "\t}"]
      : other;
    lines.push(`https://*.${d.domain}:${d.port} {`, ...tls, ...probe, "}", "");
  }
  const m = opts.mesh;
  if (m?.address && m.gateway) {
    const drop = ["\t\t\theader_up -X-Space-User", "\t\t\theader_up -X-Space-App"];
    const probe = opts.routerKey
      ? ["\thandle /_space/mesh {", `\t\treverse_proxy 127.0.0.1:${opts.spacePort} {`, `\t\t\theader_up X-Space-Router ${opts.routerKey}`, `\t\t\theader_up ${ROAD_HEADER} mesh`, ...drop, "\t\t}", "\t}"]
      : [];
    lines.push(
      "# the mesh origin",
      `https://*.${m.domain}:${m.port} {`,
      `\tbind ${m.address}`,
      `\ttls ${m.cert} ${m.key}`,
      ...probe,
      "\thandle {",
      `\t\treverse_proxy ${m.gateway} {`,
      ...drop,
      "\t\t}",
      "\t}",
      "}",
      "",
    );
  }
  const catchAll = opts.fallback
    ? [`\treverse_proxy ${opts.fallback} {`, "\t\theader_up X-Space-User {header.Cf-Access-Authenticated-User-Email}", "\t\theader_up -X-Space-App", "\t}"]
    : ['\trespond "no such app" 404'];
  lines.push(`http://:${opts.port} {`, ...catchAll, "}", "");
  return lines.join("\n");
}
