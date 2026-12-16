import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { terminalWebSocket } from "../terminal/api.ts";
import { RemoteCatalogue, type Counterpart } from "./catalogue.ts";
import { Connections } from "./connections.ts";
import { PackageGateway } from "./gateway.ts";
import { PackageLinks, createConnectionRoutes, type SharedApp } from "./links.ts";
import { parsePackageManifest } from "./manifest.ts";
import { PackageRuntime } from "./runtime.ts";
import { SERVICE_TOKEN_MS, ServiceClient, ServiceTokens, createCounterpartRoutes, createServiceForwardRoutes, pathAllowed, watchCounterparts, type LocalCounterparts } from "./service.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const f of cleanups.splice(0).reverse()) await f(); });

const PUBLISHER = "a".repeat(64);
const OTHER_PUBLISHER = "b".repeat(64);
const APP_SERVER = `
const server = Bun.serve({ hostname: "127.0.0.1", port: Number(process.env.PORT),
  async fetch(req, server) {
    const url = new URL(req.url);
    if (url.pathname === "/healthz") return new Response("ok");
    if (url.pathname === "/api/sync/socket") { if (server.upgrade(req, { data: { caller: req.headers.get("x-space-caller-app") } })) return; return new Response("failed", { status: 400 }); }
    const h = (n) => req.headers.get(n);
    const body = await req.text();
    return Response.json({ label: process.env.LABEL, method: req.method, path: url.pathname + url.search, body, type: h("content-type"), callerSpace: h("x-space-caller-space"), callerApp: h("x-space-caller-app"), callerName: h("x-space-caller-name"), service: h("x-space-service"), cookie: h("cookie"), authorization: h("authorization"), custom: h("x-custom") }, { status: url.pathname === "/api/sync/created" ? 201 : 200, headers: { "x-app-header": "kept" } });
  }, websocket: { message(ws, m) { ws.send(ws.data.caller + ":" + m); } },
});`;

/** One Space with `notes` installed (a process app that echoes what reaches it), its links, gateway, catalogue and service routes. */
async function space(label: string, opts: { publisher?: string; protocol?: number; owner?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "space-service-")); cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const db = new Database(":memory:"); cleanups.push(() => db.close());
  const connections = new Connections(db, crypto.randomUUID());
  const runtime = new PackageRuntime({ logDir: join(dir, "logs"), envFor: async () => ({ LABEL: label }), startTimeoutMs: 3000 });
  cleanups.push(() => runtime.close(0));
  await Bun.write(join(dir, "app.ts"), APP_SERVER);
  const manifest = parsePackageManifest(`spec: 2\nname: notes\nversion: 1.2.0\nrequires: { spaceApi: 1, bun: 1.3.0 }\noffline: { features: [Read], online: [] }\nlaunch: { kind: process, runtime: bun, entry: app.ts, health: /healthz, idleTimeoutMs: 1000 }\ncounterparts: { protocol: ${opts.protocol ?? 1}, paths: [/api/remote, /api/sync/*] }\n`);
  await runtime.register({ manifest, dir, index: { format: 1, target: { os: "any", arch: "any" }, sourceIncluded: true, files: [] }, ...(opts.publisher === undefined ? { publisher: PUBLISHER } : opts.publisher ? { publisher: opts.publisher } : {}) });
  // What this Space knows of its own copy; tests change it to stand for another install.
  const state: { local: LocalCounterparts | undefined } = { local: { ...manifest.counterparts!, ...(runtime.get("notes")!.publisher ? { publisher: runtime.get("notes")!.publisher } : {}) } };
  const local = (app: string) => (app === "notes" ? state.local : undefined);
  let gateway: PackageGateway;
  const env: Record<string, string | undefined> = {};
  const apps = (): SharedApp[] => [{ app: "notes", title: label, version: "1.2.0", page: true, ...(state.local?.publisher ? { counterparts: { protocol: state.local.protocol, publisher: state.local.publisher } } : {}) }];
  const links = new PackageLinks(connections, { env, apps, handle: (_c, meta, body, signal) => gateway.local(meta, body, signal) });
  cleanups.push(() => links.close());
  gateway = new PackageGateway(runtime, links, connections.spaceId);
  cleanups.push(() => gateway.close());
  const clock = { offset: 0 };
  const tokens = new ServiceTokens({ connections, local, forward: (meta, body, signal, extra) => gateway.local(meta, body, signal, false, extra), now: () => Date.now() + clock.offset });
  cleanups.push(() => tokens.close());
  if (opts.owner !== false) links.service = tokens;
  const catalogue = new RemoteCatalogue(links, { refreshMs: 3_600_000 });
  cleanups.push(() => catalogue.close());
  // The Space API apps reach: their tokens name them (`app-notes`, `app-other`), `op` is the operator.
  const callerApp = async (req: Request) => {
    const t = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "");
    return t === "op" ? null : t === "app-notes" ? "notes" : t === "app-other" ? "other" : "";
  };
  let client: ServiceClient | undefined;
  const api = Bun.serve({ hostname: "127.0.0.1", port: 0, websocket: terminalWebSocket, routes: {}, fetch: () => new Response("missing", { status: 404 }) });
  client = new ServiceClient({ links, catalogue, local, apiUrl: api.url.origin });
  cleanups.push(() => client!.close());
  api.reload({ websocket: terminalWebSocket, routes: { ...createCounterpartRoutes({ client, callerApp }), ...createServiceForwardRoutes(client) } as never, fetch: () => new Response("missing", { status: 404 }) });
  cleanups.push(() => { api.stop(true); });
  return { connections, links, gateway, catalogue, client, tokens, env, state, clock, api: api.url.origin, runtime };
}

/** `owner` accepts a connection from `asker` (which dials it) with `apps` granted and the same-app switch as given. */
async function connect(owner: Awaited<ReturnType<typeof space>>, asker: Awaited<ReturnType<typeof space>>, grant: { apps?: string[]; sameApp?: boolean } = {}) {
  const invite = owner.connections.create({ remoteSpaceId: asker.connections.spaceId, direction: "incoming", apps: grant.apps ?? [], sameApp: grant.sameApp ?? false, alias: "box" });
  const control = Bun.serve({ hostname: "127.0.0.1", port: 0, routes: createConnectionRoutes({ links: owner.links, token: "operator" }), websocket: terminalWebSocket, fetch: () => new Response("missing", { status: 404 }) });
  cleanups.push(() => { control.stop(true); });
  asker.env.LINK_TOKEN = invite.token;
  const outgoing = asker.connections.create({ remoteSpaceId: owner.connections.spaceId, direction: "outgoing", url: control.url.origin, tokenEnv: "LINK_TOKEN", alias: "hub" }).connection;
  for (let i = 0; i < 200; i++) { asker.links.refresh(); if (asker.links.connected(outgoing.id) && owner.links.connected(invite.connection.id)) break; await Bun.sleep(10); }
  if (!asker.links.connected(outgoing.id)) throw new Error("offline");
  await asker.catalogue.refresh();
  return { incoming: invite.connection, outgoing };
}

const as = (token: string, init: RequestInit = {}) => ({ ...init, headers: { authorization: `Bearer ${token}`, ...Object.fromEntries(new Headers(init.headers)) } });
async function counterparts(s: Awaited<ReturnType<typeof space>>, token = "app-notes"): Promise<Counterpart[]> {
  const r = await fetch(`${s.api}/api/app/counterparts`, as(token));
  expect(r.status).toBe(200);
  return ((await r.json()) as { counterparts: Counterpart[] }).counterparts;
}
async function ask(s: Awaited<ReturnType<typeof space>>, body: Record<string, unknown>, token = "app-notes") {
  const r = await fetch(`${s.api}/api/service-tokens`, as(token, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }));
  return { status: r.status, body: await r.json() as { ok: boolean; url?: string; token?: string; expiresAt?: string; road?: string; error?: string } };
}

test("paths match exactly, or by a /* prefix", () => {
  expect(pathAllowed(["/api/remote"], "/api/remote")).toBe(true);
  expect(pathAllowed(["/api/remote"], "/api/remote/x")).toBe(false);
  expect(pathAllowed(["/api/sync/*"], "/api/sync")).toBe(true);
  expect(pathAllowed(["/api/sync/*"], "/api/sync/a/b")).toBe(true);
  expect(pathAllowed(["/api/sync/*"], "/api/syncx")).toBe(false);
  expect(pathAllowed(["/*"], "/anything")).toBe(true);
});

test("the catalogue carries counterparts: in apps when granted, apart with only the switch, not at all otherwise", async () => {
  const owner = await space("owner"), asker = await space("asker");
  const { incoming, outgoing } = await connect(owner, asker);
  const read = async () => (await asker.links.request(outgoing.id, { operation: "catalogue" })).json() as Promise<{ apps: SharedApp[]; counterparts?: unknown[] }>;
  expect(await read()).toMatchObject({ apps: [] });
  expect((await read()).counterparts).toBeUndefined();
  owner.connections.update(incoming.id, { sameApp: true });
  expect(await read()).toEqual(expect.objectContaining({ apps: [], counterparts: [{ app: "notes", version: "1.2.0", protocol: 1, publisher: PUBLISHER }] }));
  // Only the switch: no tile for the other Space's operator.
  await asker.catalogue.refresh();
  expect(asker.catalogue.views(new Set())).toEqual([]);
  owner.connections.update(incoming.id, { apps: ["notes"] });
  const granted = await read();
  expect(granted.apps).toEqual([expect.objectContaining({ app: "notes", counterparts: { protocol: 1, publisher: PUBLISHER } })]);
  expect(granted.counterparts).toBeUndefined();
  // An unsigned package declares none.
  owner.state.local = { protocol: 1, paths: ["/api/remote"] };
  expect((await read()).apps[0]?.counterparts).toBeUndefined();
});

test("counterparts list the same app with the same protocol and publisher, and nothing else", async () => {
  const owner = await space("owner"), asker = await space("asker");
  const { incoming, outgoing } = await connect(owner, asker);
  // Switch off and not granted: nothing.
  expect(await counterparts(asker)).toEqual([]);
  owner.connections.update(incoming.id, { sameApp: true });
  await asker.catalogue.refresh();
  const [one] = await counterparts(asker);
  expect(one).toEqual({ space: owner.connections.spaceId, name: "hub", connection: outgoing.id, version: "1.2.0", protocol: 1, online: true, asOf: expect.any(String), road: "channel" });
  expect(Date.parse(one!.asOf)).toBeGreaterThan(Date.now() - 60_000);
  // The operator names the app; another app's token sees its own (none); an unknown token is refused.
  expect((await fetch(`${asker.api}/api/app/counterparts`, as("op"))).status).toBe(400);
  expect((await (await fetch(`${asker.api}/api/app/counterparts?app=notes`, as("op"))).json() as { counterparts: unknown[] }).counterparts).toHaveLength(1);
  expect(await counterparts(asker, "app-other")).toEqual([]);
  expect((await fetch(`${asker.api}/api/app/counterparts`, as("nope"))).status).toBe(401);
  // Another protocol, another publisher, or an unsigned copy here: not the same app.
  asker.state.local = { protocol: 2, paths: ["/api/remote"], publisher: PUBLISHER };
  expect(await counterparts(asker)).toEqual([]);
  asker.state.local = { protocol: 1, paths: ["/api/remote"], publisher: OTHER_PUBLISHER };
  expect(await counterparts(asker)).toEqual([]);
  asker.state.local = { protocol: 1, paths: ["/api/remote"] };
  expect(await counterparts(asker)).toEqual([]);
  asker.state.local = { protocol: 1, paths: ["/api/remote"], publisher: PUBLISHER };
  // Granted instead of the switch: listed too.
  owner.connections.update(incoming.id, { sameApp: false, apps: ["notes"] });
  await asker.catalogue.refresh();
  expect(await counterparts(asker)).toHaveLength(1);
  // A disabled connection drops them.
  asker.connections.update(outgoing.id, { enabled: false });
  expect(await counterparts(asker)).toEqual([]);
});

test("a stale catalogue lists the copy offline", async () => {
  const owner = await space("owner"), asker = await space("asker");
  const { incoming } = await connect(owner, asker, { sameApp: true });
  expect((await counterparts(asker))[0]?.online).toBe(true);
  owner.connections.update(incoming.id, { enabled: false });
  for (let i = 0; i < 100 && asker.links.status()[0]?.connected; i++) await Bun.sleep(10);
  await asker.catalogue.refresh();
  expect(await counterparts(asker)).toEqual([expect.objectContaining({ online: false })]);
});

test("a token is issued by the same-app switch or the grant, and refused otherwise", async () => {
  const owner = await space("owner"), asker = await space("asker");
  const { incoming, outgoing } = await connect(owner, asker);
  expect(await ask(asker, { space: owner.connections.spaceId })).toEqual({ status: 403, body: { ok: false, error: "application access denied" } });
  owner.connections.update(incoming.id, { sameApp: true });
  const issued = await ask(asker, { space: "hub" });
  expect(issued.status).toBe(200);
  expect(issued.body).toEqual({ ok: true, url: `${asker.api}/api/service/${outgoing.id}/notes`, token: expect.any(String), expiresAt: expect.any(String), road: "channel" });
  expect(Date.parse(issued.body.expiresAt!) - Date.now()).toBeLessThanOrEqual(SERVICE_TOKEN_MS);
  // The switch needs the same publisher and protocol here as there.
  asker.state.local = { protocol: 1, paths: ["/api/remote"], publisher: OTHER_PUBLISHER };
  expect((await ask(asker, { space: "hub" })).status).toBe(403);
  asker.state.local = { protocol: 2, paths: ["/api/remote"], publisher: PUBLISHER };
  expect((await ask(asker, { space: "hub" })).status).toBe(403);
  asker.state.local = undefined;
  expect((await ask(asker, { space: "hub" })).status).toBe(403);
  // A grant lets it through without that.
  owner.connections.update(incoming.id, { sameApp: false, apps: ["notes"] });
  expect((await ask(asker, { space: "hub" })).status).toBe(200);
  // The operator may ask for any app (the grant decides); an app only for its own name.
  expect((await ask(asker, { space: "hub", app: "notes" }, "op")).status).toBe(200);
  expect(await ask(asker, { space: "hub", app: "notes" }, "app-other")).toEqual({ status: 403, body: { ok: false, error: "an app may ask only for the app of its own name" } });
  expect((await ask(asker, { space: "hub" }, "nope")).status).toBe(401);
  expect((await ask(asker, { space: "nowhere" })).status).toBe(404);
  expect((await ask(asker, { space: "hub", extra: 1 })).status).toBe(400);
});

test("an owner without service tokens is said to be one", async () => {
  const owner = await space("owner", { owner: false }), asker = await space("asker");
  await connect(owner, asker, { sameApp: true, apps: ["notes"] });
  expect(await ask(asker, { space: "hub" })).toEqual({ status: 502, body: { ok: false, error: "the other Space does not support service tokens" } });
});

test("requests under a token carry every method, body and header, with the caller set by the platform", async () => {
  const owner = await space("owner"), asker = await space("asker");
  await connect(owner, asker, { sameApp: true });
  const { url, token } = (await ask(asker, { space: "hub" })).body;
  const call = (path: string, init: RequestInit = {}) => fetch(`${url}${path}`, { ...init, headers: { "x-space-service": token!, ...Object.fromEntries(new Headers(init.headers)) } });
  const spoof = { "x-space-caller-app": "admin", "x-space-caller-space": "elsewhere", "x-space-caller-name": "root", cookie: "session=secret", authorization: "Bearer app-notes", "x-custom": "kept" };
  const posted = await call("/api/remote?x=1", { method: "POST", body: JSON.stringify({ a: 1 }), headers: { "content-type": "application/json", ...spoof } });
  expect(posted.status).toBe(200);
  expect(posted.headers.get("x-app-header")).toBe("kept");
  expect(await posted.json()).toEqual({ label: "owner", method: "POST", path: "/api/remote?x=1", body: '{"a":1}', type: "application/json", callerSpace: asker.connections.spaceId, callerApp: "notes", callerName: "box", service: null, cookie: null, authorization: null, custom: "kept" });
  for (const method of ["PUT", "PATCH", "DELETE"]) expect(((await (await call("/api/sync/item", { method, body: "x" })).json()) as { method: string }).method).toBe(method);
  const created = await call("/api/sync/created", { method: "POST" });
  expect(created.status).toBe(201);
  await created.body?.cancel();
  const form = new FormData(); form.append("file", new Blob([new Uint8Array(200_000)]), "a.bin");
  const uploaded = await (await call("/api/sync/upload", { method: "POST", body: form })).json() as { type: string; body: string };
  expect(uploaded.type).toStartWith("multipart/form-data; boundary=");
  expect(uploaded.body.length).toBeGreaterThan(200_000);
  // Outside the declared paths: refused before the app.
  expect(await (await call("/api/private")).json()).toEqual({ ok: false, error: "the path is not open to counterparts" });
  expect((await call("/api/sync/../private")).status).toBe(403);
  // Without the token, or with one for another app or connection: 401 here.
  expect((await fetch(`${url}/api/remote`)).status).toBe(401);
  expect((await fetch(`${url!.replace(/notes$/, "other")}/api/remote`, { headers: { "x-space-service": token! } })).status).toBe(401);
});

test("a WebSocket under a token is forwarded too", async () => {
  const owner = await space("owner"), asker = await space("asker");
  await connect(owner, asker, { sameApp: true });
  const { url, token } = (await ask(asker, { space: "hub" })).body;
  const ws = new WebSocket(`${url!.replace(/^http/, "ws")}/api/sync/socket`, { headers: { "x-space-service": token! } } as unknown as string[]);
  const reply = await new Promise<string>((resolve, reject) => {
    ws.onopen = () => ws.send("hi");
    ws.onmessage = (e) => resolve(String(e.data));
    ws.onerror = () => reject(new Error("socket failed"));
  });
  ws.close();
  expect(reply).toBe("notes:hi");
});

test("an expired token is refused, and turning the switch off drops the tokens it allowed", async () => {
  const owner = await space("owner"), asker = await space("asker");
  const { incoming } = await connect(owner, asker, { sameApp: true });
  const first = (await ask(asker, { space: "hub" })).body;
  const call = (t: { url?: string; token?: string }) => fetch(`${t.url}/api/remote`, { headers: { "x-space-service": t.token! } });
  expect((await call(first)).status).toBe(200);
  owner.clock.offset = SERVICE_TOKEN_MS + 1000;
  expect(await (await call(first)).json()).toEqual({ ok: false, error: "service token expired" });
  owner.clock.offset = 0;
  const second = (await ask(asker, { space: "hub" })).body;
  expect((await call(second)).status).toBe(200);
  owner.connections.update(incoming.id, { sameApp: false });
  expect(await (await call(second)).json()).toEqual({ ok: false, error: "invalid service token" });
  // A token the grant allowed survives the switch going, and goes with the grant.
  owner.connections.update(incoming.id, { apps: ["notes"] });
  const granted = (await ask(asker, { space: "hub" })).body;
  expect((await call(granted)).status).toBe(200);
  owner.connections.update(incoming.id, { apps: [] });
  expect((await call(granted)).status).toBe(401);
});

test("counterparts.changed is published when an app's list changes, not on every round", async () => {
  const listeners = new Set<() => void>();
  let list: Counterpart[] = [];
  const published: unknown[] = [];
  const stop = watchCounterparts({ catalogue: { onUpdate: (fn) => { listeners.add(fn); return () => listeners.delete(fn); } }, client: { counterparts: () => list }, apps: () => ["notes"], publish: (d) => published.push(d) });
  const round = () => { for (const fn of listeners) fn(); };
  const copy: Counterpart = { space: "s", name: "hub", connection: "c", version: "1.0.0", protocol: 1, online: true, asOf: "2026-12-15T00:00:00.000Z", road: "channel" };
  round();
  expect(published).toEqual([]);
  list = [copy]; round();
  expect(published).toEqual([{ app: "notes" }]);
  list = [{ ...copy, asOf: "2026-12-15T00:00:30.000Z" }]; round();
  expect(published).toHaveLength(1);
  list = [{ ...copy, online: false }]; round();
  expect(published).toHaveLength(2);
  stop(); list = []; round();
  expect(published).toHaveLength(2);
});
