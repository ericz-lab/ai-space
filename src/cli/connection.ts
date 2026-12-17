import { PEER_SCOPES } from "../space/peers/scopes.ts";
import { need, noMore, parseArgs } from "./args.ts";
import { confirm } from "./common.ts";
import { UsageError, type Ctx, type Noun } from "./types.ts";

/** One row of `GET /api/connections`, what `ls` shows of it. */
type Row = {
  id: string; remoteSpaceId: string; direction: string; enabled: boolean; connected: boolean; error?: string;
  /** When something last came in on the connection's channel (since this Space started), ISO. */
  lastHeard?: string;
  apps: string[]; scopes: string[]; fullTrust: boolean; alias: string | null; remoteName: string | null;
  /** Whether the other Space's copies of this Space's apps may reach them (docs/cross-machine.md#apps-that-find-themselves). */
  sameApp?: boolean;
  peer?: { name: string; state: string; reason?: string; granted: { scopes: string[]; fullTrust: boolean } };
  /** Set when an outgoing connection's endpoint is a node of the mesh (docs/mesh.md#connections-over-the-mesh). */
  mesh?: { node: string; path?: string };
  /** An outgoing connection's fallback endpoint, and which of the two its channel is on while it is up. */
  fallback?: string | null; via?: "endpoint" | "fallback";
};

/**
 * How a channel travels: `fallback (<host>)` while on its fallback endpoint; `mesh`, with `direct` or `relay`
 * when the client says so; `-` otherwise or when not known.
 */
export function viaText(c: Pick<Row, "mesh" | "fallback" | "via">): string {
  if (c.via === "fallback" && c.fallback) return `fallback (${new URL(c.fallback).host})`;
  if (!c.mesh) return "-";
  return c.mesh.path === "direct" || c.mesh.path === "relay" ? `mesh (${c.mesh.path})` : "mesh";
}

/** `up`, `disabled`, or `down` with the error and, when this Space heard from the other since it started, when that was. */
function stateText(c: Pick<Row, "enabled" | "connected" | "error" | "lastHeard">): string {
  if (!c.enabled) return "disabled";
  if (c.connected) return "up";
  return `down${c.error ? `: ${c.error}` : ""}${c.lastHeard ? ` (last heard ${c.lastHeard})` : ""}`;
}

const ls = async (ctx: Ctx, argv: string[]) => {
  noMore(parseArgs(argv, {}).positional, 0);
  const res = await (await ctx.client()).get<{ spaceId: string; connections: Row[] }>("/api/connections");
  if (ctx.flags.json) return ctx.print.data(res), 0;
  ctx.print.line(`this Space: ${res.spaceId}`);
  // "here": what this Space grants the other one; "there": what the other one grants this one (from its catalogue).
  ctx.print.table(res.connections, [
    { title: "id", get: (c) => c.id },
    { title: "direction", get: (c) => c.direction },
    { title: "remote", get: (c) => c.remoteSpaceId },
    { title: "name", get: (c) => c.alias ?? c.remoteName ?? c.remoteSpaceId.slice(0, 8) },
    { title: "state", get: stateText },
    { title: "via", get: viaText },
    { title: "apps here", get: (c) => c.apps.join(",") || "-" },
    { title: "scopes here", get: (c) => scopeText(c) },
    { title: "same-app", get: (c) => (c.sameApp ? "on" : "off") },
    { title: "peer", get: (c) => (c.peer ? (c.peer.state === "peer" ? `yes (${scopeText(c.peer.granted)})` : `no: ${c.peer.reason ?? c.peer.state}`) : "-") },
  ], "no connections");
  return 0;
};
const create = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { endpoint: { kind: "value" }, fallback: { kind: "value" }, "token-env": { kind: "value" }, "headers-env": { kind: "value" }, apps: { kind: "value" }, scopes: { kind: "value" }, "full-trust": { kind: "bool" }, alias: { kind: "value" }, yes: { kind: "bool", alias: "y" } });
  const direction = need(positional, 0, "incoming|outgoing"), remoteSpaceId = need(positional, 1, "REMOTE_SPACE_ID"); noMore(positional, 2);
  if (!["incoming", "outgoing"].includes(direction)) throw new UsageError("direction must be incoming or outgoing");
  if (flags["full-trust"] && !await confirm(ctx, !!flags.yes, fullTrustQuestion(remoteSpaceId))) return 1;
  const res = await (await ctx.client()).post<{ connection?: { id: string }; token?: string }>("/api/connections", {
    direction, remoteSpaceId, apps: names(flags.apps),
    ...(flags.endpoint ? { url: flags.endpoint } : {}), ...(flags.fallback ? { fallback: flags.fallback } : {}), ...(flags["token-env"] ? { tokenEnv: flags["token-env"] } : {}), ...(flags["headers-env"] ? { headersEnv: flags["headers-env"] } : {}),
    ...(flags.scopes !== undefined ? { scopes: names(flags.scopes) } : {}), ...(flags["full-trust"] ? { fullTrust: true } : {}), ...(flags.alias ? { alias: flags.alias } : {}),
  });
  if (ctx.flags.json) return ctx.print.data(res), 0;
  ctx.print.line(`${direction} connection ${res.connection?.id ?? `to ${remoteSpaceId}`} created`);
  if (res.token) ctx.print.line(`token (shown only now; store it on the other Space): ${res.token}`);
  return 0;
};
const grant = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { apps: { kind: "value" } });
  const id = need(positional, 0, "CONNECTION_ID"); noMore(positional, 1);
  if (flags.apps === undefined) throw new UsageError("--apps is required (empty string revokes all local apps)");
  const apps = names(flags.apps);
  return change(ctx, id, { apps }, apps.length ? `connection ${id} now shares ${apps.join(", ")}` : `connection ${id} now shares no apps`);
};
/** `scopes ID [--scopes S,...] [--full-trust on|off]`: what the other Space may do through this one's peer API (docs/app-packages.md#peer-scopes). */
const scopes = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { scopes: { kind: "value" }, "full-trust": { kind: "value" }, yes: { kind: "bool", alias: "y" } });
  const id = need(positional, 0, "CONNECTION_ID"); noMore(positional, 1);
  if (flags.scopes === undefined && flags["full-trust"] === undefined) throw new UsageError("--scopes S,... or --full-trust on|off is required (an empty --scopes grants none)");
  const trust = flags["full-trust"];
  if (trust !== undefined && trust !== "on" && trust !== "off") throw new UsageError("--full-trust takes on or off");
  if (trust === "on" && !await confirm(ctx, !!flags.yes, fullTrustQuestion(id))) return 1;
  return change(ctx, id, {
    ...(flags.scopes !== undefined ? { scopes: names(flags.scopes) } : {}), ...(trust !== undefined ? { fullTrust: trust === "on" } : {}),
  }, `connection ${id} scopes updated`);
};
/** `alias ID NAME | --clear`: the name the other Space goes by here as a peer (its `<name>/` prefix and what is kept under it). */
const alias = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { clear: { kind: "bool" } });
  const id = need(positional, 0, "CONNECTION_ID");
  const name = flags.clear ? null : need(positional, 1, "NAME");
  noMore(positional, flags.clear ? 1 : 2);
  return change(ctx, id, { alias: name }, name === null ? `connection ${id} alias cleared` : `connection ${id} is now called ${name}`);
};
/** `fallback ID URL | --clear`: the HTTPS origin an outgoing connection dials when its endpoint fails to connect (docs/mesh.md#connections-over-the-mesh). */
const fallback = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { clear: { kind: "bool" } });
  const id = need(positional, 0, "CONNECTION_ID");
  const url = flags.clear ? null : need(positional, 1, "URL");
  noMore(positional, flags.clear ? 1 : 2);
  return change(ctx, id, { fallback: url }, url === null ? `connection ${id} fallback cleared` : `connection ${id} falls back to ${url}`);
};
/** `same-app ID on|off`: whether the other Space's copy of an app that declares `counterparts` may reach this one's, on its paths, with no app grant. */
const sameApp = async (ctx: Ctx, argv: string[]) => {
  const { positional } = parseArgs(argv, {});
  const id = need(positional, 0, "CONNECTION_ID"), value = need(positional, 1, "on|off"); noMore(positional, 2);
  if (value !== "on" && value !== "off") throw new UsageError("same-app takes on or off");
  return change(ctx, id, { sameApp: value === "on" }, value === "on" ? `connection ${id} lets the other Space's copies of this machine's apps reach them` : `connection ${id} no longer lets the other Space's copies reach this machine's apps`);
};
const enabled = (value: boolean) => async (ctx: Ctx, argv: string[]) => {
  const { positional } = parseArgs(argv, {}); const id = need(positional, 0, "CONNECTION_ID"); noMore(positional, 1);
  return change(ctx, id, { enabled: value }, `connection ${id} ${value ? "enabled" : "disabled"}`);
};
const rm = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { yes: { kind: "bool", alias: "y" } }); const id = need(positional, 0, "CONNECTION_ID"); noMore(positional, 1);
  if (!await confirm(ctx, !!flags.yes, `Remove connection ${id}? It disconnects, and its grants and incoming credential are deleted.`)) return 1;
  const res = await (await ctx.client()).json("DELETE", `/api/connections/${encodeURIComponent(id)}`);
  if (ctx.flags.json) return ctx.print.data(res), 0;
  ctx.print.line(`connection ${id} removed`);
  return 0;
};
/** One PATCH of a connection: the answer under `--json`, else one sentence. */
async function change(ctx: Ctx, id: string, body: Record<string, unknown>, done: string): Promise<number> {
  const res = await (await ctx.client()).patch(`/api/connections/${encodeURIComponent(id)}`, body);
  if (ctx.flags.json) return ctx.print.data(res), 0;
  ctx.print.line(done);
  return 0;
}
const fullTrustQuestion = (who: string) => `Grant full trust to ${who}? It lets that Space use this machine's agents, models and terminal, change its apps, and do whatever a later version adds.`;
function names(raw: unknown): string[] { return String(raw ?? "").split(",").map((v) => v.trim()).filter(Boolean); }
function scopeText(g: { scopes: string[]; fullTrust: boolean }): string { return g.fullTrust ? "full trust" : g.scopes.join(",") || "-"; }
export const connectionNoun: Noun = { name: "connection", summary: "package Hub connections, directional local-app grants and peer scopes", verbs: {
  ls: { usage: "", summary: "identity, grants, scopes and connection state; whether each is a peer here", run: ls },
  create: { usage: "incoming|outgoing REMOTE_SPACE_ID [--endpoint URL [--fallback HTTPS_URL] --token-env NAME [--headers-env NAME]] [--apps APP,...] [--scopes SCOPE,...] [--full-trust [--yes]] [--alias NAME]", summary: "create a connection; incoming credentials are returned once", run: create },
  grant: { usage: "CONNECTION_ID --apps APP,...", summary: "replace this machine's shared-app list: packages, or spec-1 apps with a service (API only); empty revokes all", run: grant },
  scopes: { usage: `CONNECTION_ID [--scopes ${PEER_SCOPES.join(",")}] [--full-trust on|off [--yes]]`, summary: "replace what the other Space may do through this one's peer API; empty grants none", run: scopes },
  alias: { usage: "CONNECTION_ID NAME | CONNECTION_ID --clear", summary: "the peer name the other Space goes by here (default: its SPACE_NAME)", run: alias },
  "same-app": { usage: "CONNECTION_ID on|off", summary: "let the other Space's copy of an app that declares counterparts reach this machine's copy, on its declared paths, with no app grant", run: sameApp },
  fallback: { usage: "CONNECTION_ID HTTPS_URL | CONNECTION_ID --clear", summary: "an outgoing connection's public origin, dialed when its endpoint fails to connect", run: fallback },
  enable: { usage: "CONNECTION_ID", summary: "enable reconnection with existing grants", run: enabled(true) },
  disable: { usage: "CONNECTION_ID", summary: "disconnect and abort current remote work", run: enabled(false) },
  rm: { usage: "CONNECTION_ID [--yes]", summary: "disconnect and delete the connection, its grants and credential", run: rm },
} };
