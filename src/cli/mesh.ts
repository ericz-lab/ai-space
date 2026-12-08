import { noMore, parseArgs } from "./args.ts";
import type { Ctx, Noun } from "./types.ts";

/** `GET /api/mesh` (src/space/mesh/api.ts), what `status` shows of it. */
type Node = { name: string; dnsName: string; addresses: string[]; online: boolean; os?: string; tags: string[]; path?: string; relay?: string };
type Mesh = {
  available: boolean; reason?: string; suffix?: string; self?: Node; nodes: Node[];
  connections: { id: string; name: string; host: string; onMesh: boolean; node?: string; path?: string }[];
};

/** The address to show: the first IPv4 one, else the first. */
const address = (n: Node) => n.addresses.find((a) => !a.includes(":")) ?? n.addresses[0] ?? "-";

/** `space mesh status`: the nodes this machine's mesh client sees, and which connections ride the mesh (docs/mesh.md). */
const status = async (ctx: Ctx, argv: string[]) => {
  noMore(parseArgs(argv, {}).positional, 0);
  const res = await (await ctx.client()).get<Mesh>("/api/mesh");
  if (ctx.flags.json) return ctx.print.data(res), 0;
  if (!res.available) {
    ctx.print.line(`mesh: not available on this machine (${res.reason ?? "no mesh client"})`);
    return 1;
  }
  const rows = [...(res.self ? [{ ...res.self, self: true }] : []), ...res.nodes.map((n) => ({ ...n, self: false }))];
  ctx.print.table(rows, [
    { title: "name", get: (n) => (n.self ? `${n.name} (this machine)` : n.name) },
    { title: "address", get: address },
    { title: "online", get: (n) => (n.online ? "yes" : "no") },
    { title: "path", get: (n) => (n.self ? "-" : n.path ?? "-") },
    { title: "relay", get: (n) => n.relay ?? "-" },
    { title: "os", get: (n) => n.os ?? "-" },
    { title: "tags", get: (n) => n.tags.join(",") || "-" },
  ], "no nodes");
  const riding = res.connections.filter((c) => c.onMesh);
  ctx.print.line("");
  if (!riding.length) ctx.print.line("no connection rides the mesh");
  else ctx.print.table(riding, [
    { title: "connection", get: (c) => c.id },
    { title: "peer", get: (c) => c.name },
    { title: "endpoint", get: (c) => c.host },
    { title: "node", get: (c) => c.node ?? "-" },
    { title: "path", get: (c) => c.path ?? "-" },
  ]);
  return 0;
};

export const meshNoun: Noun = { name: "mesh", summary: "the private network as this machine's mesh client sees it", verbs: {
  status: { usage: "", summary: "nodes (address, online, direct or relayed) and the connections that ride the mesh", run: status },
}, defaultVerb: "status" };
