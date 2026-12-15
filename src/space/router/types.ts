/**
 * The router (docs/router.md): one wildcard rule on the tunnel sends every
 * hostname to a reverse proxy on loopback, and ai-space writes that proxy's
 * configuration from the registry. These are the shapes the module shares.
 */

export type RouterBackend = "none" | "caddy";

export type RouterConfig = {
  /** `SPACE_ROUTER`: `none` renders nothing (the default); `caddy` keeps `run/Caddyfile` in step with the registry. */
  backend: RouterBackend;
  /** `SPACE_DOMAIN`: the wildcard's domain; a path `url` in a manifest resolves under it. Empty = unset. */
  domain: string;
  /** `SPACE_ROUTER_PORT`: the loopback port the proxy binds; the wildcard tunnel rule's target. */
  port: number;
  /** `SPACE_PANEL_HOST`: route this hostname to the panel too. Empty = the panel keeps its own tunnel rule. */
  panelHost: string;
  /** `SPACE_ROUTER_CADDY`: the caddy binary. */
  caddyBin: string;
  /**
   * `SPACE_ROUTER_FALLBACK`: `127.0.0.1:<port>` that answers hostnames no app claims, instead of
   * the 404. Empty = the 404. Set by the operator, never by a manifest: it receives every unknown name.
   */
  fallback: string;
  /** The direct origin (docs/router.md#the-direct-origin); unset = off. */
  direct?: DirectConfig;
  /** The mesh origin (docs/router.md#the-mesh-origin); unset = off. */
  mesh?: MeshConfig;
};

/**
 * `SPACE_DIRECT_*`: a second, https site per wildcard app on `<label>.<domain>:<port>`, bound to
 * loopback, for a browser at this very machine. The operator points `*.<domain>` at 127.0.0.1 and
 * provides a certificate for it; nothing else reaches it.
 */
export type DirectConfig = {
  /** `SPACE_DIRECT_DOMAIN`: the names' domain, e.g. `lan.example.com`. */
  domain: string;
  /** `SPACE_DIRECT_PORT`: the loopback port the https sites bind (8443). */
  port: number;
  /** `SPACE_DIRECT_CERT`, `SPACE_DIRECT_KEY`: absolute paths of the full chain and its key, for `*.<domain>`. */
  cert: string;
  key: string;
  /** `SPACE_DIRECT_ORIGINS`: more panel origins (besides the connections' hubs and `SPACE_PANEL_HOST`) allowed to probe. */
  origins: string[];
};

/**
 * `SPACE_MESH_*`: one https site, `*.<domain>:<port>`, bound to this machine's own mesh (tailnet) address, that sends every
 * name under it to the package gateway. The operator points `*.<domain>` at that address and provides a certificate for it;
 * only nodes of the mesh reach it.
 */
export type MeshConfig = {
  /** `SPACE_MESH_DOMAIN`: this machine's own domain on the mesh, e.g. `box.mesh.example.com`. */
  domain: string;
  /** `SPACE_MESH_PORT`: the port the site binds on the mesh address (8443). */
  port: number;
  /** `SPACE_MESH_CERT`, `SPACE_MESH_KEY`: absolute paths of the full chain and its key, for `*.<domain>`. */
  cert: string;
  key: string;
};

/**
 * `wildcard`: one label under the domain, reachable through the wildcard rule.
 * `explicit`: any other hostname; it needs its own tunnel rule to arrive here.
 * `conflict`: another app (earlier by name) already has this hostname; not rendered.
 */
export type RouteStatus = "wildcard" | "explicit" | "conflict";

export type Route = {
  /** App name, or `space` for the panel. */
  app: string;
  /** Lowercased hostname of the app's resolved `url`. */
  host: string;
  /** `127.0.0.1:<port>`. */
  target: string;
  status: RouteStatus;
  /** `https://<label>.<direct domain>:<port>`: the app's direct site, for a `wildcard` app route while the direct origin is on. */
  direct?: string;
};

export type SyncResult = {
  /** ISO time of the attempt. */
  at: string;
  ok: boolean;
  /** True when the file on disk was rewritten. */
  changed: boolean;
  error?: string;
};

export type RouterStatus = {
  router: RouterBackend;
  domain: string;
  port: number;
  /** `127.0.0.1:<port>` for hostnames no app claims; empty when they get the 404. */
  fallback: string;
  /** The direct origin's domain and port, when it is on. */
  direct?: { domain: string; port: number };
  /** The mesh origin's domain and port, when it is configured; `address` while its site is rendered on that mesh address. */
  mesh?: { domain: string; port: number; address?: string };
  /** Where the configuration is written. */
  file: string;
  routes: Route[];
  lastSync?: SyncResult;
};
