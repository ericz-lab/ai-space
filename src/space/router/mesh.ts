import { networkInterfaces } from "node:os";
import { ownAddress } from "../mesh/listener.ts";
import type { MeshStatus } from "../mesh/status.ts";

/**
 * Which address the mesh origin's site binds (docs/router.md#the-mesh-origin), followed over time. Caddy must never be handed
 * an address it cannot bind: a failed reload would leave every app's routes on the old file, and a failed start none at all.
 * So the site gets an address only while the mesh client reports this node's own IPv4 address (mesh/listener.ts `ownAddress`)
 * and that address is one of this machine's interfaces. A userspace client has no interface of its own: then there is no mesh
 * road, said once per address.
 */

/** How often the road asks the client whether this node's address changed, as the second listener does. */
export const MESH_ROAD_POLL_MS = 30_000;

/** This machine's IPv4 interface addresses. */
export function interfaceAddresses(): string[] {
  return Object.values(networkInterfaces()).flatMap((list) => (list ?? []).filter((i) => i.family === "IPv4").map((i) => i.address));
}

/** The address the mesh site may bind: this node's mesh IPv4 address when it is one of `interfaces`, else undefined. */
export function bindableAddress(status: MeshStatus, interfaces: readonly string[]): { address?: string; unbound?: string } {
  const own = ownAddress(status);
  if (!own) return {};
  return interfaces.includes(own) ? { address: own } : { unbound: own };
}

/**
 * Reads the mesh client every `pollMs` and calls `onChange` with the bindable address whenever it differs from the last one
 * (undefined: no site). One follow at a time; `onChange` is awaited, so a re-render finishes before the next read.
 */
export class MeshRoad {
  private at?: string;
  private told?: string;
  private timer?: ReturnType<typeof setInterval>;
  private syncing?: Promise<void>;
  constructor(private readonly opts: {
    mesh: { status(): Promise<MeshStatus> };
    onChange: (address: string | undefined) => void | Promise<void>;
    log: (line: string) => void;
    interfaces?: () => string[];
    pollMs?: number;
  }) {}

  /** The address the site is on now, if any. */
  address(): string | undefined { return this.at; }

  start(): Promise<void> {
    this.timer ??= setInterval(() => void this.sync(), this.opts.pollMs ?? MESH_ROAD_POLL_MS);
    this.timer.unref?.();
    return this.sync();
  }

  stop(): void { clearInterval(this.timer); this.timer = undefined; }

  sync(): Promise<void> {
    this.syncing ??= this.follow().finally(() => { this.syncing = undefined; });
    return this.syncing;
  }

  private async follow(): Promise<void> {
    const { address, unbound } = bindableAddress(await this.opts.mesh.status(), (this.opts.interfaces ?? interfaceAddresses)());
    if (unbound && this.told !== unbound) {
      this.told = unbound;
      this.opts.log(`[mesh] ${unbound} is not an address of this machine (a userspace mesh client has no interface of its own); the mesh origin is off`);
    }
    if (address === this.at) return;
    const was = this.at;
    this.at = address;
    if (address) this.opts.log(`[mesh] the mesh origin binds ${address}${was ? ` (was ${was})` : ""}`);
    else if (was) this.opts.log(`[mesh] the mesh origin is off: ${was} is gone`);
    await this.opts.onChange(address);
  }
}
