import type { Server, WebSocketHandler } from "bun";
import type { MeshStatus } from "./status.ts";

/**
 * The paths the second listener serves (docs/mesh.md#a-second-listener), and nothing else: `/healthz` (public,
 * says only that the Space answers) and `/api/connections/channel` (a `self` route: the connection's own token,
 * bound to the dialing Space's ID, is the whole check). Neither consults the caller's address or `Host`, so a
 * caller on the mesh is trusted exactly as one through the public edge. The panel, the rest of the API and the
 * legacy `/api/peer/*` routes stay on loopback: there the access layer in front, or the built-in sign-in, guards them.
 */
export const MESH_PATHS = ["/healthz", "/api/connections/channel"] as const;

/** How often the listener asks the client whether this node's address changed. */
export const MESH_LISTENER_POLL_MS = 30_000;

type Handler = (req: Request, server: Server<any>) => Response | undefined | Promise<Response | undefined>;
export type MeshRoutes = Record<(typeof MESH_PATHS)[number], Handler | Record<string, Handler>>;

/** This node's mesh IPv4 address while the client runs and reports one. */
export function ownAddress(status: MeshStatus): string | undefined {
  if (!status.available || !status.self) return undefined;
  return status.self.addresses.find((a) => /^\d{1,3}(\.\d{1,3}){3}$/.test(a));
}

/**
 * A second `Bun.serve` on this node's own mesh IPv4 address and the Space's port, under `SPACE_MESH=1`, for
 * clients whose tailnet address is a real interface (the kernel tailscaled, the macOS app's network extension).
 * It follows the address: opened when the client reports one, closed and reopened when it changes, closed when
 * the node leaves. A userspace client has no such interface: the bind fails, which is logged once per address,
 * and nothing is needed there because that client already hands inbound connections to loopback.
 */
export class MeshListener {
  private server?: Server<any>;
  private at?: string;
  private failed?: string;
  private timer?: ReturnType<typeof setInterval>;
  private syncing?: Promise<void>;
  constructor(private readonly opts: {
    mesh: { status(): Promise<MeshStatus> };
    port: number;
    /** Exactly `MESH_PATHS`, taken from the main route table so both listeners answer alike. */
    routes: MeshRoutes;
    websocket: WebSocketHandler<any>;
    log: (line: string) => void;
    pollMs?: number;
  }) {}

  /** The address listened on now, if any. */
  address(): string | undefined { return this.at; }
  /** The port listened on now (the Space's, or the one picked for port 0 in tests). */
  port(): number | undefined { return this.server?.port; }

  start(): Promise<void> {
    this.timer ??= setInterval(() => void this.sync(), this.opts.pollMs ?? MESH_LISTENER_POLL_MS);
    this.timer.unref?.();
    return this.sync();
  }

  stop(): void {
    clearInterval(this.timer); this.timer = undefined;
    this.close();
  }

  /** Read the client's status and follow this node's address; one sync at a time. */
  sync(): Promise<void> {
    this.syncing ??= this.follow().finally(() => { this.syncing = undefined; });
    return this.syncing;
  }

  private async follow(): Promise<void> {
    const address = ownAddress(await this.opts.mesh.status());
    if (address === this.at) return;
    if (this.at) { this.opts.log(`[mesh] closing the listener on ${this.at}:${this.server?.port}${address ? ` (the address is now ${address})` : " (the node left the mesh)"}`); this.close(); }
    if (!address) return;
    const routes = Object.fromEntries(MESH_PATHS.map((p) => [p, this.opts.routes[p]]));
    try {
      this.server = Bun.serve({ hostname: address, port: this.opts.port, idleTimeout: 255, routes: routes as never, websocket: this.opts.websocket, fetch: () => new Response(JSON.stringify({ ok: false, error: "not found" }), { status: 404, headers: { "content-type": "application/json" } }) });
      this.at = address; this.failed = undefined;
      this.opts.log(`[mesh] listening on http://${address}:${this.server.port} for ${MESH_PATHS.join(" and ")}`);
    } catch (e) {
      if (this.failed !== address) this.opts.log(`[mesh] cannot listen on ${address}:${this.opts.port} (${(e as Error).message}); a userspace mesh client delivers to loopback already, SPACE_MESH=1 is for a kernel or network-extension client`);
      this.failed = address;
    }
  }

  private close(): void {
    this.server?.stop(true);
    this.server = undefined; this.at = undefined;
  }
}
