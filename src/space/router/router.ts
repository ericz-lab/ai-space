import { mkdir } from "node:fs/promises";
import type { Manifest } from "../manifest/manifest.ts";
import { CaddyBackend } from "./caddy.ts";
import { renderCaddyfile } from "./caddyfile.ts";
import { routeTable } from "./table.ts";
import type { Route, RouterConfig, RouterStatus, SyncResult } from "./types.ts";

/**
 * Keeps the proxy's configuration in step with the registry. `sync()` is
 * called after every change (boot, provision, removal) and is coalesced: a
 * boot that registers thirty apps writes and reloads once. A failed write or
 * reload is logged and kept for `/api/router`; it never reaches the caller,
 * so a broken router cannot stop an app from registering.
 *
 * With the backend `none` nothing is written; the table is still computed so
 * the API can show what would be routed.
 *
 * The mesh origin's site (docs/router.md#the-mesh-origin) follows the mesh address it is given (`setMeshAddress`, from
 * mesh.ts `MeshRoad`) through the same sync, so the Caddyfile keeps one writer. It is rendered only with an address and the
 * package gateway's port; `meshOrigin()` names it once a sync that wrote it succeeded.
 */

export type RouterOptions = {
  config: RouterConfig;
  /** The registry's manifests, read at each sync. */
  apps: () => Manifest[];
  /** The panel's port, for `SPACE_PANEL_HOST` and every app's `/_space/*`. */
  panelPort: number;
  /** `<workspace>/run/Caddyfile`. */
  file: string;
  /** `<workspace>/run/caddy.sock`. */
  socket: string;
  /** `<workspace>/logs/router`. */
  logDir: string;
  /** ai-space's per-boot key for `/_space/*` (caddyfile.ts). */
  routerKey?: string;
  /** The package gateway's port (`SPACE_PACKAGE_PORT`): the direct domain's other names go there (docs/router.md#the-direct-origin). */
  packagePort?: number;
  backend?: CaddyBackend;
  log?: (line: string) => void;
  /** How long to wait for more changes before writing; default 200 ms. */
  debounceMs?: number;
  /** Called after every write attempt, for what follows `meshOrigin()` (the package gateway). */
  onSync?: () => void;
};

export class Router {
  private readonly backend: CaddyBackend;
  private readonly debounceMs: number;
  private readonly log: (line: string) => void;
  private lastSync?: SyncResult;
  private pending?: { promise: Promise<SyncResult>; resolve: (r: SyncResult) => void };
  private timer?: ReturnType<typeof setTimeout>;
  private chain: Promise<unknown> = Promise.resolve();
  /** The mesh address the site should bind now (`setMeshAddress`). */
  private meshWanted?: string;
  /** The mesh address in the file the last successful sync wrote; undefined when that file has no mesh site. */
  private meshRendered?: string;
  /** A mesh address whose site Caddy refused: left out until the address changes, so the apps' routes still load. */
  private meshRefused?: string;

  constructor(private readonly opts: RouterOptions) {
    this.backend = opts.backend ?? new CaddyBackend({ bin: opts.config.caddyBin, file: opts.file, socket: opts.socket });
    this.debounceMs = opts.debounceMs ?? 200;
    this.log = opts.log ?? (() => {});
  }

  get enabled(): boolean {
    return this.opts.config.backend !== "none";
  }

  table(): Route[] {
    const { domain, panelHost, direct } = this.opts.config;
    return routeTable(this.opts.apps(), { domain, panelHost, panelPort: this.opts.panelPort, ...(direct ? { direct } : {}) });
  }

  status(): RouterStatus {
    const { backend, domain, port, fallback, direct, mesh } = this.opts.config;
    const meshStatus = mesh ? { mesh: { domain: mesh.domain, port: mesh.port, ...(this.meshRendered ? { address: this.meshRendered } : {}) } } : {};
    return { router: backend, domain, port, fallback, ...(direct ? { direct: { domain: direct.domain, port: direct.port } } : {}), ...meshStatus, file: this.opts.file, routes: this.table(), ...(this.lastSync ? { lastSync: this.lastSync } : {}) };
  }

  /**
   * The mesh origin's base, `https://<SPACE_MESH_DOMAIN>:<SPACE_MESH_PORT>`, while its site is in the file Caddy last loaded
   * without an error; undefined otherwise (off, no address, no package gateway, or the last sync failed).
   */
  meshOrigin(): string | undefined {
    const mesh = this.opts.config.mesh;
    return mesh && this.meshRendered && this.lastSync?.ok ? `https://${mesh.domain}:${mesh.port}` : undefined;
  }

  /** Follow a new mesh address (undefined: none): a sync when it changes the file, resolved once that sync ran. */
  setMeshAddress(address: string | undefined): Promise<SyncResult> | undefined {
    if (address === this.meshWanted) return undefined;
    this.meshWanted = address; this.meshRefused = undefined;
    return this.opts.config.mesh ? this.sync() : undefined;
  }

  /** The mesh site to render: with the mesh origin on, an address and the package gateway; else none. */
  private meshSite() {
    const { mesh } = this.opts.config;
    if (!mesh || !this.meshWanted || !this.opts.packagePort || this.meshWanted === this.meshRefused) return undefined;
    return { domain: mesh.domain, port: mesh.port, cert: mesh.cert, key: mesh.key, address: this.meshWanted, gateway: `127.0.0.1:${this.opts.packagePort}` };
  }

  /** Each app's direct site (`https://<label>.<direct domain>:<port>`), by app; empty when the router or the direct origin is off. */
  directOrigins(): Map<string, string> {
    if (!this.enabled || !this.opts.config.direct) return new Map();
    return new Map(this.table().flatMap((r) => (r.direct ? [[r.app, r.direct] as const] : [])));
  }

  /** Schedule a write; every call within the window shares one run. Never rejects. */
  sync(): Promise<SyncResult> {
    if (!this.pending) {
      let resolve!: (r: SyncResult) => void;
      const promise = new Promise<SyncResult>((r) => (resolve = r));
      this.pending = { promise, resolve };
    }
    const p = this.pending;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.pending = undefined;
      this.chain = this.chain.then(() => this.runAndTell()).then(p.resolve);
    }, this.debounceMs);
    return p.promise;
  }

  /**
   * Write now, without the window, and reload even when nothing changed (`caddy reload --force`): how a renewed
   * direct certificate is loaded, since its file's name, and so the Caddyfile, stays the same. Runs after any sync in flight.
   */
  syncNow(): Promise<SyncResult> {
    const p = this.chain.then(() => this.runAndTell(true));
    this.chain = p;
    return p;
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.pending?.resolve({ at: new Date().toISOString(), ok: true, changed: false });
    this.pending = undefined;
  }

  private async runAndTell(force = false): Promise<SyncResult> {
    const result = await this.run(force);
    try { this.opts.onSync?.(); } catch (e) { this.log(`after sync: ${(e as Error).message}`); }
    return result;
  }

  private async run(force = false): Promise<SyncResult> {
    const at = new Date().toISOString();
    if (!this.enabled) return (this.lastSync = { at, ok: true, changed: false });
    try {
      const routes = this.table();
      for (const r of routes) if (r.status === "conflict") this.log(`${r.app}: ${r.host} is already routed to another app; not rendered`);
      await mkdir(this.opts.logDir, { recursive: true });
      const { direct } = this.opts.config;
      const mesh = this.meshSite();
      const changed = await this.backend.write(
        renderCaddyfile(routes, {
          port: this.opts.config.port,
          socket: this.opts.socket,
          logDir: this.opts.logDir,
          spacePort: this.opts.panelPort,
          fallback: this.opts.config.fallback,
          routerKey: this.opts.routerKey,
          ...(direct ? { direct: { domain: direct.domain, port: direct.port, cert: direct.cert, key: direct.key, ...(this.opts.packagePort ? { gateway: `127.0.0.1:${this.opts.packagePort}` } : {}) } } : {}),
          ...(mesh ? { mesh } : {}),
        }),
      );
      // Reload on a change, and again after a failure even when nothing changed (Caddy may be up now).
      if (changed || force || !this.lastSync?.ok) {
        await this.backend.reload({ force: force && !changed });
        this.log(`${changed ? "wrote" : "kept"} ${this.opts.file} (${routes.filter((r) => r.status !== "conflict").length} routes) and reloaded caddy`);
      }
      this.meshRendered = mesh?.address;
      return (this.lastSync = { at, ok: true, changed });
    } catch (e) {
      const error = (e as Error).message;
      // The mesh site is the one part whose address comes from outside: without it the rest may load.
      const mesh = this.meshSite();
      if (mesh) {
        this.meshRefused = mesh.address;
        this.log(`sync failed with the mesh origin on ${mesh.address} (${error}); trying again without it`);
        const without = await this.run(force);
        // It fails without the site too (Caddy is down, say): the site was not the cause, so the next sync has it again.
        if (!without.ok) this.meshRefused = undefined;
        return without;
      }
      this.log(`sync failed: ${error}`);
      return (this.lastSync = { at, ok: false, changed: false, error });
    }
  }
}
