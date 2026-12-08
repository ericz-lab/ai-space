import { type Connection, loopbackHost } from "../packages/connections.ts";
import { meshNode, type MeshStatus } from "./status.ts";

/**
 * How this Space reaches a peer, for the places that list peers (the desktop page): over the mesh, direct or
 * through its relay, or `hub` when the traffic goes through a public origin (the edge, and the hub when the
 * peer dials it).
 */
export type PeerLink = "mesh-direct" | "mesh-relay" | "hub";

export type LinkDeps = {
  /** A peer of this Space by name (peers/hub.ts `get(name)?.config`): its connection, or a legacy peer's URL. */
  peer: (name: string) => { connection?: string; url?: string } | undefined;
  /** A package connection by id (packages/connections.ts `get`). */
  connection: (id: string) => Pick<Connection, "direction" | "url" | "enabled"> | undefined;
  /** The mesh status as last read (mesh/status.ts `MeshReader.cached`); undefined before any read. */
  mesh: () => MeshStatus | undefined;
  /** Which endpoint a connection's channel is on now (packages/links.ts `viaOf`); unset, always its endpoint. */
  via?: (connectionId: string) => "endpoint" | "fallback" | undefined;
};

/**
 * How `peerName` is reached, claiming only what this Space knows:
 *
 * - a peer over an outgoing connection, or a legacy peer, whose endpoint is a mesh node: `mesh-direct` or
 *   `mesh-relay` by the node's path; undefined while the client reports it idle or offline (no live session
 *   says which way the next packets go);
 * - the same over a public HTTPS origin (not a mesh node): `hub`; and `hub` for a connection whose channel is on
 *   its fallback endpoint (an HTTPS origin) now, whatever its endpoint is; over loopback (an SSH forward), or over plain
 *   HTTP to a mesh address the client does not report now (not dialed), undefined;
 * - a peer over an incoming connection: undefined. The other Space dialed this one, and its address is not
 *   recorded, so whether it came over the mesh is not known here;
 * - an unknown peer, or one whose connection is gone or disabled: undefined.
 */
export function linkOf(peerName: string, deps: LinkDeps): PeerLink | undefined {
  const peer = deps.peer(peerName);
  if (!peer) return undefined;
  let url: string | undefined;
  if (peer.connection) {
    const c = deps.connection(peer.connection);
    if (!c?.enabled || c.direction !== "outgoing") return undefined;
    if (deps.via?.(peer.connection) === "fallback") return "hub";
    url = c.url ?? undefined;
  } else url = peer.url;
  if (!url) return undefined;
  let u: URL;
  try { u = new URL(url); } catch { return undefined; }
  const node = meshNode(deps.mesh(), u.hostname);
  // Not a mesh node: an HTTPS origin goes through the edge; plain HTTP is loopback (an SSH forward) or a mesh
  // endpoint the client does not report now, which is not dialed at all.
  if (!node) return u.protocol === "https:" && !loopbackHost(u.hostname) ? "hub" : undefined;
  return node.path === "direct" ? "mesh-direct" : node.path === "relay" ? "mesh-relay" : undefined;
}

/** `linkOf` bound to its sources: `(peerName) => PeerLink | undefined`. */
export function createLinkOf(deps: LinkDeps): (peerName: string) => PeerLink | undefined {
  return (peerName) => linkOf(peerName, deps);
}
