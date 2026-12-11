import { isOperator } from "../auth/caller.ts";
import { type Connection, type OutgoingConnection, peerLabel } from "../packages/connections.ts";
import { meshNode, type MeshPath, type MeshStatus } from "./status.ts";

/** An outgoing connection and whether its endpoint is a node of the mesh, by the client's status. */
export type MeshConnection = { id: string; name: string; host: string; onMesh: boolean; node?: string; path?: MeshPath };

/**
 * The outgoing connections, each with its endpoint's host and whether that host is a mesh node now. Incoming
 * connections are left out: this Space does not know the address the other one dialed from.
 */
export function meshConnections(status: MeshStatus | undefined, connections: Connection[]): MeshConnection[] {
  return connections.filter((c): c is OutgoingConnection => c.direction === "outgoing").map((c) => {
    const host = new URL(c.url).hostname;
    const node = meshNode(status, host);
    return { id: c.id, name: peerLabel(c), host, onMesh: !!node, ...(node ? { node: node.name, ...(node.path ? { path: node.path } : {}) } : {}) };
  });
}

/**
 * `GET /api/mesh` (docs/mesh.md#knowing-the-network-srcspacemesh): every node the local client sees with its
 * path, and which connections ride the mesh. Owner policy, and the operator check of the connection routes:
 * it names the machines of the space and their addresses.
 */
export function createMeshRoutes(opts: { mesh: { status(): Promise<MeshStatus> }; connections: () => Connection[]; token: string }) {
  return {
    "/api/mesh": {
      GET: async (req: Request) => {
        if (!isOperator(req, opts.token)) return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
        const status = await opts.mesh.status();
        return Response.json({ ok: true, ...status, connections: meshConnections(status, opts.connections()) }, { headers: { "cache-control": "no-store" } });
      },
    },
  };
}
