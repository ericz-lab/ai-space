import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { terminalWebSocket } from "../terminal/api.ts";
import { Connections, type Connection } from "./connections.ts";
import { PackageGateway, createPackageOpenRoutes, holdResponse, originLabel } from "./gateway.ts";
import { spaceId } from "./contract.ts";
import { PackageLinks, createConnectionRoutes, type SharedApp } from "./links.ts";
import { parsePackageManifest } from "./manifest.ts";
import { PackageRuntime } from "./runtime.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const f of cleanups.splice(0).reverse()) await f(); });
type OpenHandler = (connection: Connection, meta: Record<string, unknown>) => Promise<Response>;
/** `open: false` is an owner of an older version, which has no `open` operation; a function answers it instead of the gateway. */
async function machine(label: string, { publicBase, directBase, meshBase, open }: { publicBase?: string; directBase?: string; meshBase?: string; open?: false | OpenHandler } = {}) {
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
    if (path === "/blob") return new Response(new Uint8Array(4 << 20));
    if (path === "/stream") return new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode("data: started\\n\\n"));}}), {headers:{"content-type":"text/event-stream"}});
    return Response.json({label:process.env.LABEL, method:req.method, body:await req.text(),cookie:req.headers.get("cookie"), custom:req.headers.get("x-keep-token"), caller:req.headers.get("x-space-caller"), forwarded:req.headers.get("x-forwarded-host")});
  }, websocket: {message(ws,m){ws.send(m)}}
});`);
  const manifest = parsePackageManifest("spec: 2\nname: notes\nversion: 1.0.0\nrequires: { spaceApi: 1, bun: 1.3.0 }\noffline: { features: [Read], online: [] }\nlaunch: { kind: process, runtime: bun, entry: app.ts, health: /healthz, idleTimeoutMs: 1000 }\n");
  await runtime.register({ manifest, dir, index: { format: 1, target: { os: "any", arch: "any" }, sourceIncluded: true, files: [] } });
  let gateway: PackageGateway;
  const env: Record<string, string | undefined> = {};
  const opens: Record<string, unknown>[] = [];
  const direct: OpenHandler = open || ((c, meta) => gateway.openFor(c.id, meta.app as string, meta.path ?? "/", { local: meta.local === true, ...(meta.road === "mesh" ? { road: "mesh" as const } : {}), ...("frame" in meta ? { frame: meta.frame } : {}) }));
  const links = new PackageLinks(connections, { env, apps: () => [{ app: "notes", title: label, version: "1.0.0" }] satisfies SharedApp[], handle: (_c, meta, body, signal) => gateway.local(meta, body, signal), meshOrigin: () => gateway.meshOrigin(), directOrigin: () => gateway.directOrigin(),
    ...(open === false ? {} : { open: (c: Connection, meta: Record<string, unknown>) => { opens.push(meta); return direct(c, meta); } }) });
  cleanups.push(() => links.close());
  gateway = new PackageGateway(runtime, links, connections.spaceId);
  const port = gateway.start(0, publicBase, directBase); cleanups.push(() => gateway.close());
  gateway.setMeshBase(meshBase);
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
async function browser(gateway: PackageGateway, target: Parameters<PackageGateway["open"]>[0], port?: number, opts?: { local?: boolean; atOwner?: boolean; mesh?: boolean }) {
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

test("an app opens at a place inside its page", async () => {
  const m = await machine("place"), target = { app: "notes", spaceId: m.connections.spaceId };
  const page = async (path: string) => {
    const url = new URL((await m.gateway.open(target, path)).url), host = url.host;
    url.hostname = "127.0.0.1";
    return (await fetch(url, { headers: { host } })).text();
  };
  expect(await page("/#today")).toContain('content="0;url=/#today"');
  expect(await page("/b?x=1#/notes/3")).toContain('content="0;url=/b?x=1#/notes/3"');
  for (const bad of ["#today", "//evil.example/#today", "/a\\b#today", "/#to day"]) await expect(m.gateway.open(target, bad)).rejects.toThrow(/path/);
  // A request has no such place.
  expect(() => m.gateway.request("notes", "/api/echo#today")).toThrow(/local/);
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

/** A body of 64 KiB chunks made as they are pulled, counting them, with how it ended. */
function counted(chunks = 1000) {
  const seen = { pulled: 0, cancelled: undefined as unknown, released: 0 };
  const body = new ReadableStream<Uint8Array>({
    pull(c) { if (seen.pulled >= chunks) return c.close(); seen.pulled++; c.enqueue(new Uint8Array(64 * 1024)); },
    cancel(reason) { seen.cancelled = reason ?? "cancelled"; },
  }, { highWaterMark: 0 });
  return { seen, response: new Response(body), release: () => { seen.released++; } };
}

test("a held body reads upstream only as its reader asks, however slow the reader", async () => {
  const u = counted();
  const reader = holdResponse(u.response, new Headers(), u.release).body!.getReader();
  for (let i = 0; i < 20; i++) await Bun.sleep(0);
  expect(u.seen.pulled).toBeLessThanOrEqual(2);
  for (let i = 0; i < 10; i++) await reader.read();
  for (let i = 0; i < 20; i++) await Bun.sleep(0);
  expect(u.seen.pulled).toBeLessThanOrEqual(12);
  // A reader that goes away cancels upstream and releases once.
  await reader.cancel("gone");
  expect(u.seen.cancelled).toBe("gone"); expect(u.seen.released).toBe(1);
});

test("an abort ends a held body at once, cancelling upstream; the release comes once", async () => {
  const u = counted(), abort = new AbortController();
  const reader = holdResponse(u.response, new Headers(), u.release, abort.signal).body!.getReader();
  await reader.read();
  abort.abort(new Error("grant revoked"));
  await expect(reader.read()).rejects.toThrow("grant revoked");
  expect(u.seen.cancelled).toBeInstanceOf(Error); expect(u.seen.released).toBe(1);
  // Already aborted: nothing is read.
  const late = counted();
  await expect(holdResponse(late.response, new Headers(), late.release, abort.signal).text()).rejects.toThrow("grant revoked");
  expect(late.seen.pulled).toBe(0); expect(late.seen.released).toBe(1);
});

test("an app's response its fetch already buffered ends with the request's signal, and the lease goes", async () => {
  const m = await machine("blob");
  const abort = new AbortController();
  const response = await m.gateway.local({ operation: "fetch", app: "notes", path: "/blob" }, null, abort.signal);
  const reader = response.body!.getReader();
  let read = (await reader.read()).value!.length;
  await Bun.sleep(50); // the whole body is in the gateway's fetch by now
  expect(m.runtime.status("notes")?.leases).toBe(1);
  abort.abort(new Error("connection removed"));
  // Without the signal the rest of the 4 MiB would still arrive.
  await expect((async () => { for (;;) { const r = await reader.read(); if (r.done) return; read += r.value.length; } })()).rejects.toThrow("connection removed");
  expect(read).toBeLessThan(4 << 20);
  expect(m.runtime.status("notes")?.leases).toBe(0);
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
  owner.gateway.barScript = (_req, embedder) => new Response(`bar for ${embedder}`);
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
  // A page in a tab of its own has no system bar over it.
  expect((await b.request("/_space/bar.js")).status).toBe(404);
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
  // The catalogue names the owner's direct origin, so the opener's panel has a direct url of the owner to probe.
  expect(((await (await opener.links.request(l.target.connectionId, { operation: "catalogue" })).json()) as { directOrigin?: string }).directOrigin).toBe("https://lan.test:8443");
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
    // On the owner's mesh origin the same checks hold: only the app's own label, first.
    `https://x.${label}.box.mesh.test:8443/_space/package-session?ticket=t`,
    `http://${label}.box.mesh.test:8443/_space/package-session?ticket=t`,
    `https://${label}.box.mesh.test:8443/_space/package-session?ticket=t#x`,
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
  answer = { url: `https://${label}.box.mesh.test:8443/_space/package-session?ticket=t` };
  expect(await opener.gateway.open(l.target, "/", { mesh: true })).toMatchObject({ direct: true, url: answer.url });
});

// The mesh origin (docs/router.md#the-mesh-origin): the panel found the browser reaches the app's Space over the mesh.
test("a viewer on the mesh opens a local app on the mesh origin, with a Secure session of its own, while there is one", async () => {
  const m = await machine("here", { publicBase: "https://apps.test", directBase: "https://lan.test:8443", meshBase: "https://box.mesh.test:8443" });
  const target = { app: "notes", spaceId: m.connections.spaceId };
  const label = originLabel(m.connections.spaceId, "notes");
  expect(m.gateway.meshOrigin()).toBe("https://box.mesh.test:8443");
  expect(m.gateway.meshSite("notes")).toBe(`https://${label}.box.mesh.test:8443`);
  expect(m.gateway.directOrigin()).toBe("https://lan.test:8443");
  expect(m.gateway.directSite("notes")).toBe(`https://${label}.lan.test:8443`);
  const mesh = await browser(m.gateway, target, m.port, { mesh: true });
  expect(mesh.url.host).toBe(`${label}.box.mesh.test:8443`);
  expect(await (await mesh.request("/api/echo")).json()).toMatchObject({ label: "here" });
  const ticket = new URL((await m.gateway.open(target, "/", { mesh: true })).url);
  expect((await fetch(`http://127.0.0.1:${m.port}${ticket.pathname}${ticket.search}`, { headers: { host: ticket.host } })).headers.get("set-cookie")).toContain("Secure");
  const pub = await browser(m.gateway, target, m.port);
  expect((await pub.request("/api/echo", { headers: { cookie: mesh.cookie } })).status).toBe(401);
  // The loopback and the direct origin come first.
  expect(new URL((await m.gateway.open(target, "/", { local: true, mesh: true })).url).hostname).toBe(`${label}.localhost`);
  expect(new URL((await m.gateway.open(target, "/", { atOwner: true, mesh: true })).url).host).toBe(`${label}.lan.test:8443`);
  // Another Space asking for the mesh road gets it; `local` wins; asking plainly, the public origin.
  const asked = async (opts: { local?: boolean; road?: "mesh" }) => new URL(((await (await m.gateway.openFor("connection-id", "notes", "/", opts)).json()) as { url: string }).url).host;
  expect(await asked({ road: "mesh" })).toBe(`${label}.box.mesh.test:8443`);
  expect(await asked({ road: "mesh", local: true })).toBe(`${label}.lan.test:8443`);
  expect(await asked({})).toBe(`${label}.apps.test`);
  // The site went away (the address left): the next opens take the public origin, the sessions made there stay.
  m.gateway.setMeshBase(undefined);
  expect(m.gateway.meshOrigin()).toBeUndefined();
  expect(m.gateway.meshSite("notes")).toBeUndefined();
  expect(new URL((await m.gateway.open(target, "/", { mesh: true })).url).host).toBe(`${label}.apps.test`);
  expect(await asked({ road: "mesh" })).toBe(`${label}.apps.test`);
  expect((await mesh.request("/api/echo")).status).toBe(200);
  // An owner with only a mesh origin answers the mesh road and refuses the plain open.
  const meshOnly = await machine("mesh-only", { meshBase: "https://box.mesh.test:8443" });
  expect((await meshOnly.gateway.openFor("connection-id", "notes", "/", { road: "mesh" })).status).toBe(200);
  expect(await (await meshOnly.gateway.openFor("connection-id", "notes")).json()).toEqual({ error: "direct open not available" });
  expect(() => meshOnly.gateway.setMeshBase("http://box.mesh.test:8443")).toThrow(/HTTPS origin/);
});

test("an opener asks the owner for its mesh origin for a viewer on the mesh; an owner without one answers its public origin", async () => {
  const owner = await machine("owner", { publicBase: "https://apps.test", meshBase: "https://box.mesh.test:8443" }), opener = await machine("opener");
  const l = await link(owner, opener);
  const label = originLabel(owner.connections.spaceId, "notes");
  const mesh = await opener.gateway.open(l.target, "/", { mesh: true });
  expect(mesh).toMatchObject({ direct: true });
  expect(new URL(mesh.url).host).toBe(`${label}.box.mesh.test:8443`);
  expect(new URL((await opener.gateway.open(l.target)).url).host).toBe(`${label}.apps.test`);
  expect(l.sent).toEqual([{ operation: "open", app: "notes", path: "/", road: "mesh" }, { operation: "open", app: "notes", path: "/" }]);
  // The catalogue names the owner's mesh origin while it has one; a road other than `mesh` means nothing.
  const catalogue = async () => (await (await opener.links.request(l.target.connectionId, { operation: "catalogue" })).json()) as { meshOrigin?: string };
  expect((await catalogue()).meshOrigin).toBe("https://box.mesh.test:8443");
  const other = await (await opener.links.request(l.target.connectionId, { operation: "open", app: "notes", path: "/", road: "elsewhere" })).json() as { url: string };
  expect(new URL(other.url).host).toBe(`${label}.apps.test`);
  // The session on the owner's mesh origin is bound to the connection like any direct open.
  const b = await browser(opener.gateway, l.target, owner.port, { mesh: true });
  expect(b.url.host).toBe(`${label}.box.mesh.test:8443`);
  expect(await (await b.request("/api/echo")).json()).toMatchObject({ label: "owner" });
  owner.connections.update(l.incoming.id, { apps: [] });
  expect((await b.request("/api/echo")).status).toBe(401);
  // An owner with only a public gateway answers that one, in the same round trip, and is asked again next time.
  const pubOnly = await machine("pub", { publicBase: "https://apps.test" }), opener2 = await machine("opener2");
  const l2 = await link(pubOnly, opener2);
  const plain = await (await opener2.links.request(l2.target.connectionId, { operation: "catalogue" })).json() as { meshOrigin?: string; directOrigin?: string };
  expect(plain.meshOrigin).toBeUndefined();
  expect(plain.directOrigin).toBeUndefined();
  expect(pubOnly.gateway.directSite("notes")).toBeUndefined();
  for (let i = 0; i < 2; i++) expect(new URL((await opener2.gateway.open(l2.target, "/", { mesh: true })).url).host).toBe(`${originLabel(pubOnly.connections.spaceId, "notes")}.apps.test`);
  expect(l2.sent).toHaveLength(2);
  // An owner with only a mesh origin: the plain open is refused and skipped for a while, the mesh road is not.
  const meshOnly = await machine("mesh-only", { meshBase: "https://box.mesh.test:8443" }), opener3 = await machine("opener3");
  const l3 = await link(meshOnly, opener3);
  expect(new URL((await opener3.gateway.open(l3.target)).url).hostname).toMatch(/\.localhost$/);
  expect(new URL((await opener3.gateway.open(l3.target, "/", { mesh: true })).url).host).toBe(`${originLabel(meshOnly.connections.spaceId, "notes")}.box.mesh.test:8443`);
  expect(l3.sent.map((m) => (m as { road?: string }).road ?? "")).toEqual(["", "mesh"]);
});

test("an owner of an older version refuses the road key: the plain open follows, and the key is not sent again for a while", async () => {
  // Two ways an older owner says no: an error answer, or a request it fails as a whole (links.ts decodes the keys; the channel cancels it).
  const refusals: OpenHandler[] = [
    async () => Response.json({ error: 'request has unknown key "road"' }, { status: 400 }),
    async () => { throw new Error('request has unknown key "road"'); },
  ];
  for (const refuse of refusals) {
    let older: PackageGateway;
    const old = await machine("old", { publicBase: "https://apps.test", open: async (c, meta) => meta.road ? refuse(c, meta) : older.openFor(c.id, meta.app as string) }), opener = await machine("opener");
    older = old.gateway;
    const l = await link(old, opener);
    for (let i = 0; i < 2; i++) expect((await opener.gateway.open(l.target, "/", { mesh: true })).direct).toBe(true);
    expect(l.sent.map((m) => (m as { road?: string }).road ?? "")).toEqual(["mesh", "", ""]);
    // A new channel (the owner upgraded, say) asks again.
    opener.connections.update(l.target.connectionId, { enabled: false });
    opener.connections.update(l.target.connectionId, { enabled: true });
    await l.connected();
    await opener.gateway.open(l.target, "/", { mesh: true });
    expect(l.sent.map((m) => (m as { road?: string }).road ?? "").slice(3)).toEqual(["mesh", ""]);
    for (const f of cleanups.splice(0).reverse()) await f();
  }
});

test("POST /api/packages/open takes road \"mesh\" as the panel's ?mesh=1; any other road is refused", async () => {
  const m = await machine("road", { publicBase: "https://apps.test", meshBase: "https://box.mesh.test:8443" });
  const label = originLabel(m.connections.spaceId, "notes");
  const route = createPackageOpenRoutes(m.gateway, "op")["/api/packages/open"].POST;
  const post = async (body: Record<string, unknown>) => {
    const req = new Request("http://space/api/packages/open", { method: "POST", headers: { authorization: "Bearer op", "content-type": "application/json" }, body: JSON.stringify({ app: "notes", spaceId: m.connections.spaceId, ...body }) });
    const r = await route(Object.assign(req, { params: {} }));
    const answer = await r.json() as { url?: string; error?: string };
    return { status: r.status, host: answer.url ? new URL(answer.url).host : undefined, error: answer.error };
  };
  expect(await post({ road: "mesh" })).toMatchObject({ status: 200, host: `${label}.box.mesh.test:8443` });
  expect(await post({})).toMatchObject({ status: 200, host: `${label}.apps.test` });
  expect(await post({ road: "local" })).toMatchObject({ status: 400, error: 'road must be "mesh"' });
  expect(await post({ road: true })).toMatchObject({ status: 400 });
  expect(await post({ way: "mesh" })).toMatchObject({ status: 400, error: expect.stringContaining("way") });
});

test("a session the gateway does not know, on any name shaped like one of its app origins, gets the 401 that asks for a new open", async () => {
  // A fresh gateway is one just restarted: no ticket issued, no origin known.
  const m = await machine("restarted", { publicBase: "https://apps.test", directBase: "https://lan.test:8443", meshBase: "https://box.mesh.test:8443" });
  const label = originLabel(m.connections.spaceId, "notes");
  const status = async (host: string) => (await fetch(`http://127.0.0.1:${m.port}/api/echo`, { headers: { host, cookie: "__space_package_session=old" } })).status;
  for (const host of [`${label}.localhost:${m.port}`, `${label}.apps.test`, `${label}.apps.test:443`, `${label}.lan.test:8443`, `${label}.box.mesh.test:8443`, `${label.toUpperCase()}.APPS.test`])
    expect([host, await status(host)]).toEqual([host, 401]);
  // Whether an app of that name is installed is not told: any such name gets the same answer.
  expect(await status("ghost-0123456789abcdef.apps.test")).toBe(401);
  for (const host of ["notes.apps.test", `${label}.other.test`, `${label}.localhost:1`, `${label}.lan.test`, `${label}.box.mesh.test`, label, `x.${label}.apps.test`, `-0123456789abcdef.apps.test`, `notes-0123456789abcdeg.apps.test`])
    expect([host, await status(host)]).toEqual([host, 404]);
  // Nothing was created: a ticket still makes the first session there.
  const b = await browser(m.gateway, { app: "notes", spaceId: m.connections.spaceId }, m.port);
  expect(b.url.host).toBe(`${label}.apps.test`);
  expect((await b.request("/api/echo")).status).toBe(200);
});

test("a page left open with an event stream and a socket does not hold back a version change", async () => {
  const m = await machine("open-page");
  const b = await browser(m.gateway, { app: "notes", spaceId: m.connections.spaceId });
  const stream = await b.request("/stream");
  const reader = stream.body!.getReader();
  await reader.read();
  const endpoint = new URL("/socket", b.url); endpoint.protocol = "ws:"; endpoint.hostname = "127.0.0.1";
  const ws = new WebSocket(endpoint, { headers: { host: b.url.host, origin: b.url.origin, cookie: b.cookie } } as unknown as string[]);
  const closed = new Promise<void>((resolve) => { ws.onclose = () => resolve(); });
  await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error("no socket")); });
  const resume = await m.runtime.suspend("notes");
  await closed;
  resume();
  void reader.cancel().catch(() => {});
  expect((await b.request("/api/echo")).status).toBe(200);
});

// ------------------------------------------------------------------ in a frame of the shell (docs/app-packages.md#in-a-frame)

const PANEL = "http://127.0.0.1:8700";
/** What a browser sends with a frame's own page load, and with that page's requests. */
const frameLoad = (site: string) => ({ "sec-fetch-site": site, "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" });
const OWN_PAGE = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" };
const policyOf = (r: Response) => r.headers.get("content-security-policy");

/** A frame as the shell opens it on `target`; `site`: what the browser says of the panel and the app. `request` sends its cookie, nothing else. */
async function frame(gateway: PackageGateway, target: Parameters<PackageGateway["open"]>[0], opts: { site?: string; panel?: string; port?: number; cookie?: string; path?: string } = {}) {
  const url = new URL((await gateway.open(target, opts.path ?? "/", { frame: opts.panel ?? PANEL })).url);
  const at = (path: string, headers: Record<string, string>, init: RequestInit = {}) => {
    const local = new URL(path, url); local.protocol = "http:"; local.hostname = "127.0.0.1";
    if (opts.port) local.port = String(opts.port);
    return fetch(local, { ...init, redirect: "manual", headers: { host: url.host, ...headers } });
  };
  const ticket = () => at(url.pathname + url.search, { ...frameLoad(opts.site ?? "cross-site"), ...(opts.cookie ? { cookie: opts.cookie } : {}) });
  const response = await ticket();
  const cookie = response.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
  return { url, at, ticket, response, html: await response.text(), cookie, request: (path: string, headers: Record<string, string>, init?: RequestInit) => at(path, { cookie, ...headers }, init) };
}

test("a framed app opens inside the panel that asked and nowhere else, with a session of its own", async () => {
  const m = await machine("framed");
  const target = { app: "notes", spaceId: m.connections.spaceId };
  const f = await frame(m.gateway, target, { path: "/api/echo?day=1" });
  expect(f.response.status).toBe(200);
  expect(policyOf(f.response)).toEndWith(`frame-ancestors ${PANEL}`);
  expect(f.html).toContain('location.replace("/api/echo?day=1")');
  const set = f.response.headers.get("set-cookie")!;
  for (const part of ["HttpOnly", "Secure", "Path=/", "SameSite=None", "Partitioned"]) expect(set).toContain(part);
  // A phone's WebView refuses a prefixed cookie over plain http, also on this machine's own names.
  expect(set).toStartWith("__space-package-frame-");
  // The page, what it loads and what it writes carry the policy.
  const page = await f.request("/api/echo", frameLoad("same-origin"));
  expect(page.status).toBe(200);
  expect(policyOf(page)).toBe(`frame-ancestors 'self' ${PANEL}`);
  expect(await page.json()).toMatchObject({ cookie: null });
  const write = await f.request("/api/echo", { ...OWN_PAGE, origin: f.url.origin }, { method: "POST", body: "x" });
  expect(await write.json()).toMatchObject({ method: "POST", body: "x" });
  expect(policyOf(write)).toBe(`frame-ancestors 'self' ${PANEL}`);
  expect((await f.request("/cookies", OWN_PAGE)).headers.getSetCookie()).toHaveLength(2);
  expect((await f.request("/_space/package-frame", OWN_PAGE)).status).toBe(204);
  m.gateway.barScript = (_req, embedder) => new Response(`bar for ${embedder}`);
  expect(await (await f.request("/_space/bar.js", OWN_PAGE)).text()).toBe(`bar for ${PANEL}`);
  // One site: the browser itself keeps the cookie from every other one.
  const near = (await frame(m.gateway, target, { site: "same-site", panel: "https://hub.example.com" })).response.headers.get("set-cookie")!;
  expect(near).toContain("SameSite=Strict"); expect(near).not.toContain("Partitioned");
});

test("a framed session counts only for what the app's own page asks", async () => {
  const m = await machine("own");
  const f = await frame(m.gateway, { app: "notes", spaceId: m.connections.spaceId });
  // Another site, or another app of this machine: framing it, sending it somewhere, reading and writing. The app is never asked.
  for (const site of ["cross-site", "same-site"]) {
    const framed = await f.request("/api/echo", frameLoad(site));
    expect(framed.status).toBe(401);
    expect(policyOf(framed)).toEndWith(`frame-ancestors ${PANEL}`);
    expect((await f.request("/api/echo", { ...frameLoad(site), "sec-fetch-dest": "document" })).status).toBe(401);
    expect((await f.request("/api/echo", { ...OWN_PAGE, "sec-fetch-site": site })).status).toBe(401);
  }
  for (const origin of ["http://localhost:9999", "null", PANEL]) expect((await f.request("/api/echo", { ...OWN_PAGE, origin }, { method: "POST" })).status).toBe(401);
  // Typed into the address bar, or from a client that is no browser.
  expect((await f.request("/api/echo", { ...frameLoad("none"), "sec-fetch-dest": "document" })).status).toBe(401);
  expect((await f.request("/api/echo", {})).status).toBe(401);
});

test("a framed ticket is good once, in a frame only; a tab spends it", async () => {
  const m = await machine("ticket");
  const target = { app: "notes", spaceId: m.connections.spaceId };
  const f = await frame(m.gateway, target);
  expect((await f.ticket()).status).toBe(403);
  for (const headers of [{ ...frameLoad("cross-site"), "sec-fetch-dest": "document" }, { ...OWN_PAGE }, frameLoad("none"), {}]) {
    const { url } = await m.gateway.open(target, "/", { frame: PANEL });
    const at = new URL(url), send = (h: Record<string, string>) => f.at(at.pathname + at.search, h);
    const refused = await send(headers);
    expect(refused.status).toBe(403); expect(refused.headers.get("set-cookie")).toBeNull();
    expect((await send(frameLoad("cross-site"))).status).toBe(403);
  }
});

test("a framed cookie is neither an ordinary session nor another app's, and an ordinary one opens as before", async () => {
  const m = await machine("kinds");
  const target = { app: "notes", spaceId: m.connections.spaceId };
  const f = await frame(m.gateway, target), b = await browser(m.gateway, target);
  const token = f.cookie.split("=")[1]!.split(".")[0]!, ordinary = b.cookie.split("=")[1]!;
  expect((await b.request("/api/echo", { headers: { ...OWN_PAGE, cookie: `__space_package_session=${token}` } })).status).toBe(401);
  expect((await b.request("/api/echo", { headers: { ...OWN_PAGE, cookie: f.cookie.replace(token, ordinary) } })).status).toBe(401);
  const page = await b.request("/api/echo");
  expect(page.status).toBe(200); expect(policyOf(page)).toBeNull();
  // Both in one browser (one domain): a tab is as it was, the frame's page has the frame's policy, and no app sees either cookie.
  const both = { cookie: `${b.cookie}; mine=1; ${f.cookie}` };
  expect(policyOf(await b.request("/api/echo", { headers: { ...both, ...frameLoad("same-origin"), "sec-fetch-dest": "document" } }))).toBeNull();
  const inside = await b.request("/api/echo", { headers: { ...both, ...frameLoad("same-origin") } });
  expect(policyOf(inside)).toContain(PANEL); expect(await inside.json()).toMatchObject({ cookie: "mine=1" });
  // Another installation of the same app, on this gateway's other origins.
  const other = await machine("other", { publicBase: "https://apps.test" });
  const g = await frame(other.gateway, { app: "notes", spaceId: other.connections.spaceId }, { port: other.port });
  expect((await g.request("/api/echo", OWN_PAGE)).status).toBe(200);
  expect((await g.at("/api/echo", { ...OWN_PAGE, cookie: f.cookie })).status).toBe(401);
  await other.gateway.open({ app: "notes", spaceId: other.connections.spaceId }, "/", { local: true });
  expect((await g.at("/api/echo", { ...OWN_PAGE, cookie: g.cookie, host: g.url.host.replace("apps.test", `localhost:${other.port}`) })).status).toBe(401);
});

test("a frame whose session ended says so to its panel alone, also after a restart; opened again it keeps a live one", async () => {
  const m = await machine("ended");
  const target = { app: "notes", spaceId: m.connections.spaceId };
  const f = await frame(m.gateway, target);
  const again = await frame(m.gateway, target, { cookie: f.cookie });
  expect(again.cookie).toBe(f.cookie);
  const other = await frame(m.gateway, target, { cookie: f.cookie, panel: "http://localhost:8700" });
  expect(other.cookie).not.toBe(f.cookie);
  expect(policyOf(await f.request("/api/echo", { ...frameLoad("same-origin"), cookie: `${f.cookie}; ${other.cookie}` }))).toBe(`frame-ancestors 'self' ${PANEL} http://localhost:8700`);
  // A new process knows neither the origin nor the session.
  const next = await machine("next");
  const lost = (headers: Record<string, string>) => fetch(`http://127.0.0.1:${next.port}/a?b=1`, { headers: { host: f.url.host.replace(/:\d+$/, `:${next.port}`), ...headers } });
  const page = await lost({ ...frameLoad("same-origin"), cookie: f.cookie });
  expect(page.status).toBe(401);
  expect(policyOf(page)).toEndWith(`frame-ancestors ${PANEL}`);
  expect(await page.text()).toContain('"state":"ended"');
  const stream = await lost({ ...OWN_PAGE, accept: "text/event-stream", cookie: f.cookie });
  expect([stream.status, await stream.text()]).toEqual([200, "retry: 2000\n\n"]);
  expect((await lost({ ...OWN_PAGE, accept: "text/event-stream" })).status).toBe(401);
  // A request of the page, a tab, no cookie, or one naming no panel: the plain answer, as before.
  const evil = f.cookie.replace(/\..*$/, `.${Buffer.from("http://evil.example").toString("base64url")}`);
  const broken = f.cookie.replace(/\..*$/, `.${Buffer.from("https://a.example;script-src *").toString("base64url")}`);
  for (const headers of [{ ...OWN_PAGE, cookie: f.cookie }, { ...frameLoad("none"), "sec-fetch-dest": "document", cookie: f.cookie }, frameLoad("same-origin"), { ...frameLoad("same-origin"), cookie: evil }, { ...frameLoad("same-origin"), cookie: broken }]) {
    const plain = await lost(headers);
    expect([plain.status, await plain.text(), policyOf(plain)]).toEqual([401, "Open this application from Space", null]);
  }
});

test("a framed app's socket opens for its own origin only", async () => {
  const m = await machine("socket");
  const f = await frame(m.gateway, { app: "notes", spaceId: m.connections.spaceId });
  const socket = (origin: string) => new Promise<string>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${m.port}/socket`, { headers: { host: f.url.host, origin, cookie: f.cookie } } as unknown as string[]);
    ws.onopen = () => ws.send("hi"); ws.onmessage = (e) => { resolve(String(e.data)); ws.close(); }; ws.onerror = () => resolve("refused");
  });
  expect(await socket(f.url.origin)).toBe("hi");
  expect(await socket("http://localhost:9999")).toBe("refused");
  expect(await socket(PANEL)).toBe("refused");
});

test("a framed app over a connection opens at its owner for the asking panel, ends with the grant, and goes through this Space when the owner is older", async () => {
  const owner = await machine("owner", { publicBase: "https://apps.owner.test" }), opener = await machine("opener");
  const l = await link(owner, opener);
  const f = await frame(opener.gateway, l.target, { port: owner.port });
  expect(f.url.hostname).toEndWith(".apps.owner.test");
  // On a domain another host could set a cookie without the prefix: one counts for nothing.
  expect(f.cookie).toStartWith("__Host-space-package-frame-");
  expect((await f.request("/api/echo", { ...OWN_PAGE, cookie: f.cookie.replace("__Host-", "__") })).status).toBe(401);
  expect(l.sent).toEqual([{ operation: "open", app: "notes", path: "/", frame: PANEL }]);
  expect(policyOf(await f.request("/api/echo", frameLoad("same-origin")))).toBe(`frame-ancestors 'self' ${PANEL}`);
  owner.connections.update(l.incoming.id, { apps: [] });
  expect((await f.request("/api/echo", OWN_PAGE)).status).toBe(401);
  expect(await (await f.request("/api/echo", frameLoad("same-origin"))).text()).toContain('"state":"ended"');
  for (const bad of ["https://a.example/x", "http://a.example", "https://a.example; script-src *", "*", 1]) expect((await owner.gateway.openFor(l.incoming.id, "notes", "/", { frame: bad })).status).toBe(400);

  const old = await machine("old", { publicBase: "https://apps.old.test", open: async (_c, meta) => { if ("frame" in meta) throw new Error("request.frame is unsupported"); return Response.json({ url: "https://unused.test" }); } });
  const third = await machine("third");
  const l2 = await link(old, third);
  for (let i = 0; i < 2; i++) {
    const g = await frame(third.gateway, l2.target);
    expect(g.url.hostname).toEndWith(".localhost");
    expect(await (await g.request("/api/echo", OWN_PAGE)).json()).toMatchObject({ label: "old" });
  }
  // Asked once: the key it does not know is remembered.
  expect(l2.sent).toHaveLength(1);
});

test("a device of the remote entry gets its page here, never at another Space's origin, and a cookie no neighbour can set", async () => {
  const owner = await machine("owner", { publicBase: "https://apps.test" }), opener = await machine("opener");
  const l = await link(owner, opener);
  opener.gateway.setRemoteBase("https://me.relay.test:8443");
  owner.opens.splice(0);
  const opened = await opener.gateway.open(l.target, "/", { remote: true });
  expect([opened.direct, new URL(opened.url).host]).toEqual([undefined, `${originLabel(owner.connections.spaceId, "notes")}.me.relay.test:8443`]);
  expect(owner.opens).toEqual([]);
  const { host, pathname, search } = new URL(opened.url);
  const cookie = (await fetch(`http://127.0.0.1:${opener.port}${pathname}${search}`, { headers: { host } })).headers.get("set-cookie")!;
  expect(cookie).toMatch(/^__Host-space_package_session=[\w-]+; HttpOnly; SameSite=Strict; Path=\/; Secure$/);
  const status = async (c: string) => (await fetch(`http://127.0.0.1:${opener.port}/api/echo`, { headers: { host, cookie: c } })).status;
  const mine = cookie.split(";")[0]!;
  expect(await status(`${mine}; __space_package_session=planted`)).toBe(200);
  expect(await status(mine.replace("__Host-", "__"))).toBe(401);
  opener.gateway.endRemote();
  expect(await status(mine)).toBe(401);
});
