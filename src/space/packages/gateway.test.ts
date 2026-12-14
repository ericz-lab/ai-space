import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { terminalWebSocket } from "../terminal/api.ts";
import { Connections, type Connection } from "./connections.ts";
import { PackageGateway, originLabel } from "./gateway.ts";
import { spaceId } from "./contract.ts";
import { PackageLinks, createConnectionRoutes, type SharedApp } from "./links.ts";
import { parsePackageManifest } from "./manifest.ts";
import { PackageRuntime } from "./runtime.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const f of cleanups.splice(0).reverse()) await f(); });
type OpenHandler = (connection: Connection, meta: Record<string, unknown>) => Promise<Response>;
/** `open: false` is an owner of an older version, which has no `open` operation; a function answers it instead of the gateway. */
async function machine(label: string, { publicBase, directBase, open }: { publicBase?: string; directBase?: string; open?: false | OpenHandler } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "space-gateway-")); cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const db = new Database(":memory:"); cleanups.push(() => db.close());
  const connections = new Connections(db, crypto.randomUUID());
  const runtime = new PackageRuntime({ logDir: join(dir, "logs"), envFor: async () => ({ LABEL: label }), startTimeoutMs: 3000 });
  cleanups.push(() => runtime.close(0));
  await Bun.write(join(dir, "app.ts"), `
const server = Bun.serve({ hostname: "127.0.0.1", port: Number(process.env.PORT),
  async fetch(req, server) {
    const path = new URL(req.url).pathname;
    if (path === "/healthz") return new Response("ok");
    if (path === "/socket") {
      if (server.upgrade(req)) return;
      return new Response("failed", {status: 400});
    }
    if (path === "/redirect") return new Response(null, {status: 302, headers: {location: "http://127.0.0.1:"+server.port+"/api/echo"}});
    if (path === "/cookies") { const h=new Headers(); h.append("set-cookie", "one=1; Domain=localhost; Path=/"); h.append("set-cookie", "two=2; Path=/"); return new Response("cookies",{headers:h}); }
    if (path === "/stream") return new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode("data: started\\n\\n"));}}), {headers:{"content-type":"text/event-stream"}});
    return Response.json({label:process.env.LABEL, method:req.method, body:await req.text(),cookie:req.headers.get("cookie"), custom:req.headers.get("x-keep-token"), caller:req.headers.get("x-space-caller"), forwarded:req.headers.get("x-forwarded-host")});
  }, websocket: {message(ws,m){ws.send(m)}}
});`);
  const manifest = parsePackageManifest("spec: 2\nname: notes\nversion: 1.0.0\nrequires: { spaceApi: 1, bun: 1.3.0 }\noffline: { features: [Read], online: [] }\nlaunch: { kind: process, runtime: bun, entry: app.ts, health: /healthz, idleTimeoutMs: 1000 }\n");
  await runtime.register({ manifest, dir, index: { format: 1, target: { os: "any", arch: "any" }, sourceIncluded: true, files: [] } });
  let gateway: PackageGateway;
  const env: Record<string, string | undefined> = {};
  const opens: Record<string, unknown>[] = [];
  const direct: OpenHandler = open || ((c, meta) => gateway.openFor(c.id, meta.app as string, meta.path ?? "/", { local: meta.local === true }));
  const links = new PackageLinks(connections, { env, apps: () => [{ app: "notes", title: label, version: "1.0.0" }] satisfies SharedApp[], handle: (_c, meta, body, signal) => gateway.local(meta, body, signal),
    ...(open === false ? {} : { open: (c: Connection, meta: Record<string, unknown>) => { opens.push(meta); return direct(c, meta); } }) });
  cleanups.push(() => links.close());
  gateway = new PackageGateway(runtime, links, connections.spaceId);
  const port = gateway.start(0, publicBase, directBase); cleanups.push(() => gateway.close());
  return { gateway, connections, links, runtime, port, env, opens, db };
}

/**
 * `owner` shares `notes` with `opener`, which dials it; `connected` waits for both ends. `sent` lists the `open`
 * operations the opener sent.
 */
async function link(owner: Awaited<ReturnType<typeof machine>>, opener: Awaited<ReturnType<typeof machine>>, apps = ["notes"]) {
  const invite = owner.connections.create({ remoteSpaceId: opener.connections.spaceId, direction: "incoming", apps });
  const control = Bun.serve({ hostname: "127.0.0.1", port: 0, routes: createConnectionRoutes({ links: owner.links, token: "operator" }), websocket: terminalWebSocket, fetch: () => new Response("missing", { status: 404 }) });
  cleanups.push(() => { control.stop(true); });
  opener.env.LINK_TOKEN = invite.token;
  const outgoing = opener.connections.create({ remoteSpaceId: owner.connections.spaceId, direction: "outgoing", url: control.url.origin, tokenEnv: "LINK_TOKEN" }).connection;
  const connected = async () => { for (let i = 0; i < 100; i++) { opener.links.refresh(); if (opener.links.status()[0]?.connected && owner.links.status()[0]?.connected) return; await Bun.sleep(10); } throw new Error("offline"); };
  await connected();
  const sent: unknown[] = [];
  const request = opener.links.request.bind(opener.links);
  opener.links.request = (id, meta, ...rest) => { if ((meta as { operation?: string }).operation === "open") sent.push(meta); return request(id, meta, ...rest); };
  return { incoming: invite.connection, target: { app: "notes", spaceId: owner.connections.spaceId, connectionId: outgoing.id }, connected, sent };
}

/** `port`: the gateway the URL's host is served by when that is not the URL's own port (a public origin's edge in front of it). */
async function browser(gateway: PackageGateway, target: Parameters<PackageGateway["open"]>[0], port?: number, opts?: { local?: boolean; atOwner?: boolean }) {
  const opened = await gateway.open(target, "/", opts);
  const url = new URL(opened.url);
  const request = (path: string, init: RequestInit = {}) => {
    const local = new URL(path, url); local.hostname = "127.0.0.1";
    if (port) { local.protocol = "http:"; local.port = String(port); }
    return fetch(local, { ...init, redirect: "manual", headers: { host: url.host, ...Object.fromEntries(new Headers(init.headers)) } });
  };
  const response = await request(url.pathname + url.search);
  expect(response.status).toBe(200);
  const cookie = response.headers.get("set-cookie")!.split(";", 1)[0]!;
  return { url, cookie, request: (path: string, init: RequestInit = {}) => request(path, { ...init, headers: { cookie, ...Object.fromEntries(new Headers(init.headers)) } }) };
}

test("an origin's label names the app and stays one DNS label, distinct per installation", () => {
  const a = spaceId("11111111-1111-4111-8111-111111111111", "a"), b = spaceId("22222222-2222-4222-8222-222222222222", "b");
  expect(originLabel(a, "ai-todo")).toMatch(/^ai-todo-[0-9a-f]{16}$/);
  expect(originLabel(a, "ai-todo")).toBe(originLabel(a, "ai-todo"));
  expect(originLabel(a, "ai-todo")).not.toBe(originLabel(b, "ai-todo"));
  // Names that read alike after cleaning still differ by their hash.
  expect(originLabel(a, "my.app_v2")).toMatch(/^my-app-v2-[0-9a-f]{16}$/);
  expect(originLabel(a, "my.app_v2")).not.toBe(originLabel(a, "my-app-v2"));
  expect(originLabel(a, "xn--._--x.")).toMatch(/^xn-x-[0-9a-f]{16}$/);
  const long = originLabel(a, "a".repeat(64));
  expect(long.length).toBeLessThanOrEqual(63);
  expect(long).toMatch(/^a{40}-[0-9a-f]{16}$/);
});

test("local app has an isolated authenticated origin, proxies writes and preserves redirects/cookies", async () => {
  const m = await machine("local");
  const b = await browser(m.gateway, { app: "notes", spaceId: m.connections.spaceId });
  expect(b.url.hostname).toMatch(/^notes-[0-9a-f]{16}\.localhost$/);
  expect(m.runtime.status("notes")?.state).toBe("idle");
  expect(await (await b.request("/api/echo", { method: "POST", headers: { origin: b.url.origin }, body: "hello" })).json()).toMatchObject({ label: "local", method: "POST", body: "hello", cookie: null });
  expect((await b.request("/api/echo", { method: "POST", headers: { origin: "https://other.example" }, body: "bad" })).status).toBe(403);
  expect((await b.request("/api/echo", { headers: { cookie: "" } })).status).toBe(401);
  expect((await b.request("/redirect")).headers.get("location")).toBe("/api/echo");
  const cookies = (await b.request("/cookies")).headers.getSetCookie();
  expect(cookies).toHaveLength(2); expect(cookies.join(";")).not.toContain("Domain=");
  expect(await (await b.request("/api/echo", { headers: { "x-keep-token": "app-secret", "x-space-caller": "operator", "x-forwarded-host": "spoofed" } })).json()).toMatchObject({ custom: "app-secret", caller: null, forwarded: null });
  expect(await (await m.gateway.request("notes", "/api/echo", { headers: { "x-space-caller": "trusted-app" } })).json()).toMatchObject({ caller: "trusted-app" });
  await expect(m.gateway.open({ app: "notes", spaceId: m.connections.spaceId }, "//evil.example")).rejects.toThrow(/local/);
});

test("a viewer at this machine opens a local app on the loopback origin, beside the public one", async () => {
  const m = await machine("both", { publicBase: "https://apps.test" });
  const target = { app: "notes", spaceId: m.connections.spaceId };
  const label = originLabel(m.connections.spaceId, "notes");
  const pub = await browser(m.gateway, target, m.port);
  expect(pub.url.host).toBe(`${label}.apps.test`);
  const ticket = new URL((await m.gateway.open(target, "/", { local: true })).url);
  expect(ticket.host).toBe(`${label}.localhost:${m.port}`);
  const loc = await browser(m.gateway, target, undefined, { local: true });
  expect(loc.url.host).toBe(`${label}.localhost:${m.port}`);
  // Each origin has its own sessions: the cookie is Secure only on https, and neither is good on the other.
  const raw = async (b: typeof pub) => (await fetch(`http://127.0.0.1:${m.port}${b.url.pathname}`, { headers: { host: b.url.host } })).status;
  expect(await raw(pub)).toBe(403);
  expect(await (await loc.request("/api/echo")).json()).toMatchObject({ label: "both" });
  expect(await (await pub.request("/api/echo")).json()).toMatchObject({ label: "both" });
  expect((await loc.request("/api/echo", { headers: { cookie: pub.cookie } })).status).toBe(401);
  expect((await pub.request("/api/echo", { headers: { cookie: loc.cookie } })).status).toBe(401);
  // Another Space is only ever handed the public origin.
  const direct = await (await m.gateway.openFor("connection-id", "notes")).json() as { url: string };
  expect(new URL(direct.url).host).toBe(`${label}.apps.test`);
});

test("a ticket's cookie is Secure only on the public https origin; without one nothing changes for a local viewer", async () => {
  const m = await machine("cookies", { publicBase: "https://apps.test" });
  const target = { app: "notes", spaceId: m.connections.spaceId };
  const set = async (local: boolean) => {
    const url = new URL((await m.gateway.open(target, "/", { local })).url);
    const r = await fetch(`http://127.0.0.1:${m.port}${url.pathname}${url.search}`, { headers: { host: url.host } });
    return r.headers.get("set-cookie") ?? "";
  };
  expect(await set(false)).toContain("Secure");
  expect(await set(true)).not.toContain("Secure");
  const plain = await machine("plain");
  const host = async (local: boolean) => new URL((await plain.gateway.open({ app: "notes", spaceId: plain.connections.spaceId }, "/", { local })).url).host;
  expect(await host(true)).toBe(await host(false));
  expect(await host(true)).toMatch(/\.localhost:\d+$/);
});

test("a local app's page gets the usage script and its beats are recorded under the session's app", async () => {
  const m = await machine("usage");
  const b = await browser(m.gateway, { app: "notes", spaceId: m.connections.spaceId });
  expect((await b.request("/_space/usage.js")).status).toBe(404);
  const beats: [string, unknown][] = [];
  m.gateway.usageBeat = (app, tab) => { if (tab === "bad") throw new Error("invalid tab"); beats.push([app, tab]); };
  const script = await b.request("/_space/usage.js");
  expect(script.status).toBe(200);
  expect(script.headers.get("content-type")).toContain("javascript");
  expect(await script.text()).toContain("/_space/usage/beat");
  const beat = (body: string, origin = b.url.origin) => b.request("/_space/usage/beat", { method: "POST", headers: { origin, "content-type": "text/plain" }, body });
  expect((await beat(JSON.stringify({ tab: "tab-1" }))).status).toBe(204);
  expect((await beat(JSON.stringify({ tab: "bad" }))).status).toBe(400);
  expect((await beat("not json")).status).toBe(400);
  expect((await beat(JSON.stringify({ tab: "tab-2" }), "https://other.example")).status).toBe(403);
  expect((await b.request("/_space/usage/beat", { headers: { cookie: "" }, method: "POST", body: "{}" })).status).toBe(401);
  expect(beats).toEqual([["notes", "tab-1"]]);
  expect(m.runtime.status("notes")?.state).toBe("idle");
});

test("a streaming response holds its runtime lease until cancellation", async () => {
  const m = await machine("stream");
  const response = await m.gateway.local({ operation: "fetch", app: "notes", path: "/stream" }, null, new AbortController().signal);
  const reader = response.body!.getReader();
  await reader.read(); expect(m.runtime.status("notes")?.leases).toBe(1);
  await reader.cancel(); expect(m.runtime.status("notes")?.leases).toBe(0);
});

// Explicit integration lane: no Caddy download or system trust changes during normal unit tests.
if (process.env.SPACE_TEST_CADDY) test("Caddy HTTPS edge preserves app hosts, secure sessions and WebSockets", async () => {
  const dir = await mkdtemp(join(tmpdir(), "space-caddy-test-")); cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = listener.port; listener.stop(true);
  const m = await machine("edge", { publicBase: `https://apps.localhost:${port}` });
  const key = join(dir, "key.pem"), cert = join(dir, "cert.pem"), config = join(dir, "Caddyfile");
  const openssl = Bun.spawn(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=apps.localhost"], { stdout: "ignore", stderr: "ignore" });
  expect(await openssl.exited).toBe(0);
  await Bun.write(config, `{\n admin off\n auto_https off\n}\nhttps://:${port} {\n bind 127.0.0.1\n tls ${cert} ${key}\n reverse_proxy 127.0.0.1:${m.port}\n}\n`);
  const child = Bun.spawn([process.env.SPACE_TEST_CADDY!, "run", "--config", config, "--adapter", "caddyfile"], { env: { PATH: process.env.PATH, HOME: dir, XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir }, stdout: "ignore", stderr: Bun.file(join(dir, "caddy.log")) });
  cleanups.push(async () => { if (child.exitCode === null) child.kill("SIGTERM"); await child.exited; });
  const opened = new URL((await m.gateway.open({ app: "notes", spaceId: m.connections.spaceId }, "/api/echo?note=1")).url);
  const request = (path: string, headers: Record<string, string> = {}) => fetch(`https://127.0.0.1:${port}${path}`, { headers: { host: opened.host, ...headers }, tls: { rejectUnauthorized: false } });
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { await (await request("/")).body?.cancel(); ready = true; break; } catch { await Bun.sleep(25); }
  }
  expect(ready).toBe(true);
  const ticket = await request(opened.pathname + opened.search);
  expect(ticket.status).toBe(200);
  expect(await ticket.text()).toContain("/api/echo?note=1");
  expect(ticket.headers.get("set-cookie")).toContain("Secure");
  const cookie = ticket.headers.get("set-cookie")!.split(";", 1)[0]!;
  expect(await (await request("/api/echo", { cookie })).json()).toMatchObject({ label: "edge" });
  const socket = new WebSocket(`wss://127.0.0.1:${port}/socket`, { headers: { host: opened.host, origin: opened.origin, cookie }, tls: { rejectUnauthorized: false } } as unknown as string[]);
  cleanups.push(() => socket.close());
  await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = () => reject(new Error("edge socket failed")); });
  const echo = new Promise<unknown>((resolve) => { socket.onmessage = (e) => resolve(e.data); });
  socket.send("secure edge"); expect(await echo).toBe("secure edge");
}, 10_000);

test("remote HTTP and WebSocket work over the peer outbound channel and revoke immediately", async () => {
  const hub = await machine("hub"), peer = await machine("peer");
  const invite = hub.connections.create({ remoteSpaceId: peer.connections.spaceId, direction: "incoming", apps: ["notes"] });
  const control = Bun.serve({ hostname: "127.0.0.1", port: 0, routes: createConnectionRoutes({ links: hub.links, token: "operator" }), websocket: terminalWebSocket, fetch: () => new Response("missing", { status: 404 }) });
  cleanups.push(() => { control.stop(true); });
  peer.env.LINK_TOKEN = invite.token;
  const outgoing = peer.connections.create({ remoteSpaceId: hub.connections.spaceId, direction: "outgoing", url: control.url.origin, tokenEnv: "LINK_TOKEN" }).connection;
  peer.links.refresh();
  const connected = async () => { for (let i = 0; i < 100; i++) { peer.links.refresh(); if (peer.links.status()[0]?.connected && hub.links.status()[0]?.connected) return; await Bun.sleep(10); } throw new Error("offline"); };
  await connected();
  const b = await browser(peer.gateway, { app: "notes", spaceId: hub.connections.spaceId, connectionId: outgoing.id });
  expect(await (await b.request("/api/echo", { method: "POST", headers: { origin: b.url.origin }, body: "remote" })).json()).toMatchObject({ label: "hub", body: "remote" });
  expect((await b.request("/cookies")).headers.getSetCookie()).toHaveLength(2);
  peer.gateway.usageBeat = () => { throw new Error("a remote app's beat is not this space's"); };
  expect((await b.request("/_space/usage.js")).status).toBe(404);
  await expect(hub.gateway.open({ app: "notes", spaceId: peer.connections.spaceId, connectionId: invite.connection.id })).rejects.toThrow(/not shared/);
  peer.connections.update(outgoing.id, { apps: ["notes"] }); await connected();
  const reverse = await browser(hub.gateway, { app: "notes", spaceId: peer.connections.spaceId, connectionId: invite.connection.id });
  expect(await (await reverse.request("/api/echo")).json()).toMatchObject({ label: "peer" });
  const endpoint = new URL("/socket", b.url); endpoint.protocol = "ws:"; endpoint.hostname = "127.0.0.1";
  const ws = new WebSocket(endpoint, { protocols: ["echo"], headers: { host: b.url.host, origin: b.url.origin, cookie: b.cookie } } as unknown as string[]);
  cleanups.push(() => ws.close());
  await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error("socket failed")); });
  expect(ws.protocol).toBe("echo");
  const echo = new Promise<unknown>((resolve) => { ws.onmessage = (e) => resolve(e.data); });
  ws.send("through hub"); expect(await echo).toBe("through hub");
  expect(hub.runtime.status("notes")?.leases).toBeGreaterThan(0);
  const closed = new Promise<void>((resolve) => { ws.onclose = () => resolve(); });
  hub.connections.update(invite.connection.id, { apps: [] }); await closed;
  await connected();
  expect((await b.request("/api/echo")).status).toBe(403);
  peer.connections.update(outgoing.id, { apps: [] }); await connected();
  expect((await reverse.request("/api/echo")).status).toBe(403);
  const local = await browser(peer.gateway, { app: "notes", spaceId: peer.connections.spaceId });
  expect(local.url.origin).not.toBe(b.url.origin);
  hub.links.close(); control.stop(true);
  for (let i = 0; i < 100 && peer.links.status()[0]?.connected; i++) await Bun.sleep(10);
  expect(peer.links.status()[0]?.connected).toBe(false);
  expect((await b.request("/api/echo")).status).toBe(502);
  expect(await (await local.request("/api/echo")).json()).toMatchObject({ label: "peer" });
});

test("an owner with a public gateway hands the opener a ticket on its own origin, bound to the connection", async () => {
  const owner = await machine("owner", { publicBase: "https://apps.test" }), opener = await machine("opener");
  const l = await link(owner, opener);
  // An app over a connection opens the same way for a viewer at the opener's machine.
  expect(new URL((await opener.gateway.open(l.target, "/", { local: true })).url).host).toBe(`${originLabel(owner.connections.spaceId, "notes")}.apps.test`);
  l.sent.splice(0); owner.opens.splice(0);
  const opened = await opener.gateway.open(l.target, "/api/echo?x=1");
  const url = new URL(opened.url);
  expect(opened).toMatchObject({ direct: true, spaceId: owner.connections.spaceId, app: "notes" });
  expect(url.host).toBe(`${originLabel(owner.connections.spaceId, "notes")}.apps.test`);
  expect(l.sent).toHaveLength(1);
  // Nothing on the opener's gateway: the browser goes to the owner's.
  expect((await fetch(`http://127.0.0.1:${opener.port}/`, { headers: { host: url.host } })).status).toBe(404);
  owner.gateway.usageBeat = () => { throw new Error("another Space's operator does not beat here"); };
  owner.gateway.feedback = (app) => new Response(`feedback ${app}`);
  owner.gateway.assistant = (app, req) => new Response(`assistant ${app} ${new URL(req.url).pathname}`);
  owner.gateway.uiKit = () => new Response("kit");
  const b = await browser(opener.gateway, l.target, owner.port);
  expect(b.url.origin).toBe(url.origin);
  expect(await (await b.request("/api/echo", { method: "POST", headers: { origin: b.url.origin }, body: "direct" })).json()).toMatchObject({ label: "owner", body: "direct", cookie: null });
  expect((await b.request("/_space/usage.js")).status).toBe(404);
  expect((await b.request("/_space/usage/beat", { method: "POST", headers: { origin: b.url.origin }, body: "{}" })).status).toBe(404);
  expect((await b.request("/_space/feedback.js")).status).toBe(404);
  // Nor this Space's agent: the assistant is the owner's own session's only.
  expect((await b.request("/_space/assistant.js")).status).toBe(404);
  expect((await b.request("/_space/assistant/chat", { method: "POST", headers: { origin: b.url.origin }, body: "{}" })).status).toBe(404);
  expect(await (await b.request("/_space/ui.css")).text()).toBe("kit");
  // The owner's own operator on the same origin keeps its own session, with usage and feedback.
  owner.gateway.usageBeat = () => {};
  const own = await browser(owner.gateway, { app: "notes", spaceId: owner.connections.spaceId }, owner.port);
  expect(own.url.origin).toBe(url.origin);
  expect((await own.request("/_space/usage.js")).status).toBe(200);
  expect(await (await own.request("/_space/feedback.js")).text()).toBe("feedback notes");
  expect(await (await own.request("/_space/assistant/config")).text()).toBe("assistant notes /_space/assistant/config");
  expect(await (await own.request("/_space/assistant.js")).text()).toBe("assistant notes /_space/assistant.js");
  expect((await b.request("/_space/usage.js")).status).toBe(404);
  expect(owner.opens.map((m) => m.path)).toEqual(["/api/echo?x=1", "/"]);
  // A path that is not local never leaves the opener.
  await expect(opener.gateway.open(l.target, "//evil.example")).rejects.toThrow(/local/);
  // Each request reads the grant itself, not only the change it was told of.
  owner.db.query("UPDATE package_connections SET apps='[]'").run();
  expect((await b.request("/api/echo")).status).toBe(401);
  expect((await own.request("/api/echo")).status).toBe(200);
});

test("a direct session ends with its grant: requests and sockets in flight are cut, then 401", async () => {
  const owner = await machine("owner", { publicBase: "https://apps.test" }), opener = await machine("opener");
  const l = await link(owner, opener);
  const b = await browser(opener.gateway, l.target, owner.port);
  const stream = await b.request("/stream");
  const reader = stream.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain("started");
  const endpoint = new URL("/socket", b.url); endpoint.protocol = "ws:"; endpoint.hostname = "127.0.0.1"; endpoint.port = String(owner.port);
  const ws = new WebSocket(endpoint, { headers: { host: b.url.host, origin: b.url.origin, cookie: b.cookie } } as unknown as string[]);
  cleanups.push(() => ws.close());
  await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error("socket failed")); });
  const echo = new Promise<unknown>((resolve) => { ws.onmessage = (e) => resolve(e.data); });
  ws.send("direct socket"); expect(await echo).toBe("direct socket");
  expect(owner.runtime.status("notes")?.leases).toBe(2);
  const own = await browser(owner.gateway, { app: "notes", spaceId: owner.connections.spaceId }, owner.port);
  const closed = new Promise<void>((resolve) => { ws.onclose = () => resolve(); });
  owner.connections.update(l.incoming.id, { apps: [] });
  expect(await reader.read().then((r) => r.done, () => true)).toBe(true);
  await closed;
  for (let i = 0; i < 100 && owner.runtime.status("notes")?.leases; i++) await Bun.sleep(10);
  expect(owner.runtime.status("notes")?.leases).toBe(0);
  expect((await b.request("/api/echo")).status).toBe(401);
  // The owner's own session is not the connection's.
  expect(await (await own.request("/api/echo")).json()).toMatchObject({ label: "owner" });
  // Granted again, a new direct open works; disabling the connection ends it as well.
  owner.connections.update(l.incoming.id, { apps: ["notes"] });
  const again = await browser(opener.gateway, l.target, owner.port);
  expect((await again.request("/api/echo")).status).toBe(200);
  owner.connections.update(l.incoming.id, { enabled: false });
  expect((await again.request("/api/echo")).status).toBe(401);
});

test("an app not granted gets no ticket, and the refusal is not remembered", async () => {
  const owner = await machine("owner", { publicBase: "https://apps.test" }), opener = await machine("opener");
  const l = await link(owner, opener, []);
  await expect(opener.gateway.open(l.target)).rejects.toThrow(/not shared/);
  expect(l.sent).toHaveLength(1); expect(owner.opens).toHaveLength(0);
  owner.connections.update(l.incoming.id, { apps: ["notes"] });
  expect((await opener.gateway.open(l.target)).direct).toBe(true);
  expect(l.sent).toHaveLength(2);
});

// The direct origin (docs/router.md#the-direct-origin): the panel found the browser on the machine of the app's Space.
test("a viewer at the owner's machine opens a local app on the direct origin, with a Secure session of its own", async () => {
  const m = await machine("here", { publicBase: "https://apps.test", directBase: "https://lan.test:8443" });
  const target = { app: "notes", spaceId: m.connections.spaceId };
  const label = originLabel(m.connections.spaceId, "notes");
  const lan = await browser(m.gateway, target, m.port, { atOwner: true });
  expect(lan.url.host).toBe(`${label}.lan.test:8443`);
  expect(await (await lan.request("/api/echo")).json()).toMatchObject({ label: "here" });
  const ticket = new URL((await m.gateway.open(target, "/", { atOwner: true })).url);
  expect((await fetch(`http://127.0.0.1:${m.port}${ticket.pathname}${ticket.search}`, { headers: { host: ticket.host } })).headers.get("set-cookie")).toContain("Secure");
  const pub = await browser(m.gateway, target, m.port);
  expect(pub.url.host).toBe(`${label}.apps.test`);
  expect((await pub.request("/api/echo", { headers: { cookie: lan.cookie } })).status).toBe(401);
  // At this machine's own loopback the loopback origin still wins; without a direct origin nothing changes.
  expect(new URL((await m.gateway.open(target, "/", { local: true, atOwner: true })).url).hostname).toBe(`${label}.localhost`);
  const plain = await machine("plain", { publicBase: "https://apps.test" });
  expect(new URL((await plain.gateway.open({ app: "notes", spaceId: plain.connections.spaceId }, "/", { atOwner: true })).url).hostname).toMatch(/\.apps\.test$/);
  // Another Space asking for the viewer at this machine gets the direct origin; asking plainly, the public one.
  expect(new URL(((await (await m.gateway.openFor("connection-id", "notes", "/", { local: true })).json()) as { url: string }).url).host).toBe(`${label}.lan.test:8443`);
  expect(new URL(((await (await m.gateway.openFor("connection-id", "notes")).json()) as { url: string }).url).host).toBe(`${label}.apps.test`);
});

test("an opener asks the owner for its direct origin only for a viewer at the owner's machine; an owner that cannot is asked plainly", async () => {
  const owner = await machine("owner", { publicBase: "https://apps.test", directBase: "https://lan.test:8443" }), opener = await machine("opener");
  const l = await link(owner, opener);
  const label = originLabel(owner.connections.spaceId, "notes");
  const lan = await opener.gateway.open(l.target, "/", { atOwner: true });
  expect(lan).toMatchObject({ direct: true });
  expect(new URL(lan.url).host).toBe(`${label}.lan.test:8443`);
  expect(new URL((await opener.gateway.open(l.target)).url).host).toBe(`${label}.apps.test`);
  expect(l.sent).toEqual([{ operation: "open", app: "notes", path: "/", local: true }, { operation: "open", app: "notes", path: "/" }]);
  // An owner with only a public gateway answers that one, in the same round trip.
  const pubOnly = await machine("pub", { publicBase: "https://apps.test" }), opener2 = await machine("opener2");
  const l2 = await link(pubOnly, opener2);
  expect(new URL((await opener2.gateway.open(l2.target, "/", { atOwner: true })).url).host).toBe(`${originLabel(pubOnly.connections.spaceId, "notes")}.apps.test`);
  expect(l2.sent).toHaveLength(1);
  // An older owner refuses the unknown key: the plain open follows, and the key is not sent again for a while.
  let older: PackageGateway;
  const old = await machine("old", { publicBase: "https://apps.test", open: async (c, meta) => meta.local ? Response.json({ error: 'request has unknown key "local"' }, { status: 400 }) : older.openFor(c.id, meta.app as string) }), opener3 = await machine("opener3");
  older = old.gateway;
  const l3 = await link(old, opener3);
  for (let i = 0; i < 2; i++) expect((await opener3.gateway.open(l3.target, "/", { atOwner: true })).direct).toBe(true);
  expect(l3.sent.map((m) => (m as { local?: boolean }).local ?? false)).toEqual([true, false, false]);
});

test("an owner without a public gateway, or of an older version, is proxied as before and not asked again", async () => {
  for (const options of [{}, { publicBase: "https://apps.test", open: false as const }]) {
    const owner = await machine("owner", options), opener = await machine("opener");
    const l = await link(owner, opener);
    const b = await browser(opener.gateway, l.target);
    expect(b.url.hostname).toMatch(/\.localhost$/);
    expect(await (await b.request("/api/echo")).json()).toMatchObject({ label: "owner" });
    expect((await opener.gateway.open(l.target)).direct).toBeUndefined();
    expect(l.sent).toHaveLength(1);
    for (const f of cleanups.splice(0).reverse()) await f();
  }
});

test("an owner's answer that is not a ticket on that app's origin is not followed", async () => {
  let answer: { url: unknown } = { url: "" };
  const owner = await machine("owner", { publicBase: "https://apps.test", open: async () => Response.json(answer) }), opener = await machine("opener");
  const l = await link(owner, opener);
  const label = originLabel(owner.connections.spaceId, "notes");
  const forged = [
    `https://${originLabel(opener.connections.spaceId, "notes")}.apps.test/_space/package-session?ticket=t`,
    `https://${label}-x.apps.test/_space/package-session?ticket=t`,
    `http://${label}.apps.test/_space/package-session?ticket=t`,
    `https://${label}.apps.test/elsewhere?ticket=t`,
    `https://${label}.apps.test/_space/package-session?ticket=t&next=https://evil.example`,
    `https://user:pass@${label}.apps.test/_space/package-session?ticket=t`,
    `https://${label}/_space/package-session?ticket=t`,
    "not a url", 42,
  ];
  for (const url of forged) {
    answer = { url };
    const opened = await opener.gateway.open(l.target);
    expect(opened.direct).toBeUndefined();
    expect(new URL(opened.url).hostname).toMatch(/\.localhost$/);
  }
  expect(l.sent).toHaveLength(forged.length);
  answer = { url: `https://${label}.apps.test/_space/package-session?ticket=t` };
  expect(await opener.gateway.open(l.target)).toMatchObject({ direct: true, url: answer.url });
});
