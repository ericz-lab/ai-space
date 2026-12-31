import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { connect as connectSocket } from "node:net";
import { connect as connectTls } from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isOperator, isOwner } from "../auth/caller.ts";
import { AuthService } from "../auth/service.ts";
import { AuthStore } from "../auth/store.ts";
import { fromLoopback } from "../auth/hosts.ts";
import { WINDOWS, whoMayOpen } from "../testing.ts";
import { DEVICE_COOKIE } from "./entry.ts";
import { Relay, type RelayLimits } from "./relay.ts";
import { RemoteAccess, type RemoteOptions } from "./service.ts";
import { testAuthority, testCertificate } from "./testing.ts";
import { isRemote } from "./through.ts";

const ZONE = "relay.test";
const tls = await testCertificate([`connect.${ZONE}`]);
const ends: (() => unknown)[] = [];
afterEach(async () => { for (const end of ends.splice(0).reverse()) await end(); });
/** `why` says in a failure how things stood. The Windows runner stalls for seconds now and then (.github/workflows/core.yml). */
async function until(ok: () => boolean | Promise<boolean>, why: () => string = () => String(ok), ms = WINDOWS ? 15_000 : 4500): Promise<void> {
  for (const end = Date.now() + ms; !(await ok()); await Bun.sleep(10)) if (Date.now() > end) throw new Error(`did not happen in time: ${why()}`);
}

/** A Space behind a relay, as a phone meets it; `reached` counts what got past the door. */
/** What a phone makes up for itself. */
const newClaim = () => Buffer.from(crypto.getRandomValues(new Uint8Array(33))).toString("base64url");

async function setup(over: Partial<RemoteOptions> = {}, limits: Partial<RelayLimits> = {}, allows: (label: string) => boolean = () => true, folder = "") {
  const relay = new Relay({ zone: ZONE, listen: { host: "127.0.0.1", port: 0 }, tls, allows, limits: { arrivals: [9999, 9999], visits: [9999, 9999], visitsPerSpace: [9999, 9999], ...limits } });
  await relay.start(); ends.push(() => relay.close());
  const home = join(await mkdtemp(join(tmpdir(), "r-")), folder), log: string[] = [];
  const auth = new AuthService(new AuthStore(new Database(":memory:")));
  const reached: string[] = []; const origins: (string | undefined)[] = []; let ended = 0;
  const seen = (req: Request, server: Bun.Server<unknown>) => { reached.push(`${req.method} ${new URL(req.url).pathname}`); return Response.json({ here: fromLoopback(req, server), owner: isOwner(req), operator: isOperator(req, "secret"), remote: isRemote(req), cookie: req.headers.get("cookie"), app: req.headers.get("x-space-app"), user: req.headers.get("cf-access-authenticated-user-email"), forwarded: req.headers.get("x-forwarded-for") }); };
  const routes: Record<string, unknown> = {
    "/": seen, "/healthz": seen, "/static": new Response("fixed"), "/api/space": { GET: seen, POST: seen, PUT: new Response("fixed") },
    "/api/apps/:app": { GET: seen }, "/api/peer/apps": { GET: seen }, "/api/connections/channel": { GET: seen }, "/api/model-gateway/*": seen, "/api/desktop/sessions": { POST: seen },
    "/api/terminal": { GET: seen }, "/api/peers/:peer/terminal/sessions": { POST: seen }, "/api/remote": { GET: seen, PUT: seen }, "/api/remote/pairings": { POST: seen }, "/api/auth/login": { POST: seen }, "/api/auth/session": { GET: seen },
    "/api/events": { GET: () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("data: 1\n\n")); } }), { headers: { "content-type": "text/event-stream" } }) },
    "/api/socket": { GET: (req: Request, server: Bun.Server<unknown>) => (server.upgrade(req, { data: undefined }) ? undefined : new Response("no", { status: 400 })) },
    "/pages/open/*": seen, "/pages/preview/*": (req: Request) => { reached.push("preview"); return Response.redirect(`https://x/pages/open/signed/${new URL(req.url).pathname}`, 302); },
    "/api/threads/:id": { GET: seen }, "/api/terminal/:id": { GET: seen, POST: seen }, "/api/service-tokens": { GET: seen },
    "/api/model/gateway": { GET: seen }, "/api/model/gateway/providers/:name/key": { PUT: seen }, "/api/peers": { GET: seen, POST: seen }, "/api/tasks": { GET: seen, POST: seen }, "/api/tasks/:id": { PATCH: seen }, "/api/packages": { GET: seen, POST: seen }, "/api/peers/:peer/migrate": { POST: seen }, "/api/peers/:peer/rename": { POST: seen }, "/api/panel/connections": { GET: seen, POST: seen }, "/api/panel/connections/:id": { DELETE: seen },
    "/hooks/:id": { POST: seen }, "/api/hooks": { GET: seen, POST: seen }, "/api/hooks/:name": { DELETE: seen }, "/api/hooks/:name/rotate": { POST: seen },
    "/api/messengers": { GET: seen }, "/api/messengers/feishu": { POST: seen, DELETE: seen }, "/api/messengers/feishu/people": { POST: seen }, "/api/messengers/feishu/people/:name": { PATCH: seen, DELETE: seen },
  };
  let label = "";
  const ca = await testAuthority(() => [`${label}.${ZONE}`, `*.${label}.${ZONE}`], () => relay.proofs(`_acme-challenge.${label}.${ZONE}`));
  const options: RemoteOptions = {
    home, relay: { zone: ZONE, port: 443 }, auth, routes: () => routes, app: (req) => { reached.push(`app ${new URL(req.url).hostname}`); return Response.json({ app: true, remote: isRemote(req), spaceApp: req.headers.get("x-space-app") }); },
    websocket: { message(ws, m) { ws.send(m); } }, onOrigin: (o) => origins.push(o), endApps: () => { ended++; }, log: (l) => log.push(l),
    dial: { host: "127.0.0.1", port: relay.port(), ca: tls.cert }, retryMs: 20, watchMs: 20, acme: { directory: ca.directory, fetch: async (url, init) => { label = remote.view().label!; return ca.fetch(url, init); }, pollMs: 1, settleMs: 1 }, ...over,
  };
  const remote = new RemoteAccess(options);
  ends.push(() => remote.stop());
  const call = (path: string, o: { host?: string; method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal } = {}) => {
    const { host } = new URL(remote.view().url ?? "https://none");
    const name = o.host ?? host;
    return fetch(`https://127.0.0.1:${relay.port()}${path}`, { method: o.method ?? "GET", redirect: "manual", headers: { host: name, ...o.headers }, ...(o.body ? { body: o.body } : {}), ...(o.signal ? { signal: o.signal } : {}), keepalive: false, tls: { ca: ca.ca, serverName: name.replace(/:\d+$/, "") } } as RequestInit);
  };
  const post = (path: string, body: unknown) => call(path, { method: "POST", body: JSON.stringify(body), headers: { "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) Version/26.0 Mobile/15E148 Safari/604.1" } });
  /** Pairs one phone the whole way and gives its cookie. */
  const pair = async () => {
    const { id, url } = remote.pair();
    const claim = newClaim();
    await post("/pair/claim", { code: url.split("#")[1], claim });
    remote.pairings.decide(id, true);
    const cookie = (await post("/pair/wait", { claim })).headers.get("set-cookie")!;
    return cookie.split(";")[0]!;
  };
  /** A request as it is written, which `fetch` would tidy up first; its status and body. */
  const raw = (target: string, o: { method?: string; host?: string; cookie?: string } = {}) => new Promise<string>((done) => {
    const { host, hostname } = new URL(remote.view().url!); let got = "";
    const c = connectTls({ host: "127.0.0.1", port: relay.port(), servername: hostname, ca: ca.ca }, () => c.write(`${o.method ?? "GET"} ${target} HTTP/1.1\r\nHost: ${o.host ?? host}\r\nConnection: close\r\n${o.cookie ? `Cookie: ${o.cookie}\r\n` : ""}\r\n`));
    c.on("data", (d) => { got += d; }); c.on("error", () => {}); c.on("close", () => done(`${got.split(" ")[1] ?? "closed"} ${got.split("\r\n\r\n").slice(1).join("")}`));
  });
  return { relay, remote, auth, home, log, ca: ca.ca, socket: () => (remote as unknown as { entry?: { path: string } }).entry!.path, reached, origins, ended: () => ended, call, post, pair, raw, options };
}
const on = async (s: Awaited<ReturnType<typeof setup>>) => { await s.remote.set({ enabled: true }); await until(() => s.remote.view().state === "ready", () => `not ready: ${JSON.stringify({ ...s.remote.view(), log: s.log })}`); };

test("off until it is turned on; then it has a name, a certificate and an open door, and off again closes it", async () => {
  const s = await setup();
  await s.remote.start();
  expect(s.remote.view()).toMatchObject({ state: "off", enabled: false, devices: [] });
  expect(() => s.remote.pair()).toThrow("not ready");
  expect(s.relay.labels()).toEqual([]);
  await on(s);
  const { url, label } = s.remote.view();
  expect(url).toBe(`https://${label}.${ZONE}:${s.relay.port()}`);
  expect(s.origins).toEqual([url]);
  for (const path of [...["identity.pem", "account.pem", "certificate.json", "settings.json"].map((f) => join(s.home, "remote", f)), s.socket()]) {
    if (!WINDOWS) { expect(`${path} ${((await stat(path)).mode & 0o777).toString(8)}`).toBe(`${path} 600`); continue; }
    // Who may open the files, and connect to the socket: this user, beside SYSTEM and the administrators.
    const { others, listed } = await whoMayOpen(path);
    expect(others, listed).toHaveLength(1);
  }
  await s.remote.set({ enabled: false });
  expect(s.origins.at(-1)).toBeUndefined();
  await until(() => s.relay.labels().length === 0);
});

test("a stranger gets the pairing page and nothing else, whatever the route and whatever is claimed", async () => {
  const s = await setup();
  await on(s);
  const device = s.auth.addDevice("x").token;
  const tries: Record<string, string>[] = [
    {}, { authorization: "Bearer secret" }, { authorization: "Bearer spd_guess" }, { authorization: "Basic abc" }, { cookie: `${DEVICE_COOKIE}=spd_guess` }, { cookie: "space_session=anything" }, { authorization: "Bearer guess", cookie: `${DEVICE_COOKIE}=${device}` },
    { "x-space-app": "notes", "x-space-router": "k", "cf-access-authenticated-user-email": "me@x", "x-forwarded-for": "127.0.0.1" },
  ];
  const paths: [string, string][] = [["GET", "/"], ["GET", "/healthz"], ["GET", "/static"], ["GET", "/api/space"], ["POST", "/api/space"], ["PUT", "/api/space"], ["GET", "/api/apps/a"], ["GET", "/api/peer/apps"], ["GET", "/api/connections/channel"], ["GET", "/api/model-gateway/v1/models"], ["GET", "/api/terminal"], ["GET", "/api/remote"], ["POST", "/api/remote/pairings"], ["POST", "/api/auth/login"], ["GET", "/api/auth/session"], ["GET", "/api/events"], ["GET", "/no/such/route"], ["GET", "/pair/other"]];
  for (const headers of tries) for (const [method, path] of paths) {
    const r = await s.call(path, { method, headers });
    expect(`${method} ${path} ${r.status}`).toBe(`${method} ${path} ${path === "/pair/other" ? 404 : 401}`);
  }
  expect(s.reached).toEqual([]);
  const visit = await s.call("/", { headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", "sec-fetch-site": "none" } });
  expect([visit.status, visit.headers.get("location")]).toEqual([302, "/pair"]);
  expect((await s.call("/pair")).headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  for (const body of ["", "x".repeat(2000), JSON.stringify({ code: 1 })]) expect((await s.call("/pair/claim", { method: "POST", ...(body ? { body } : {}) })).status).toBeGreaterThanOrEqual(400);
  expect((await s.call("/", { host: `other.test:${s.relay.port()}` }).catch(() => ({ status: 0 }))).status).toBe(0);
});

test("a phone is let in by a code taken once and a click on the computer, and only then", async () => {
  const s = await setup();
  await on(s);
  const { id, url, svg } = s.remote.pair();
  expect(svg).toStartWith("<svg");
  expect(url).toStartWith(`${s.remote.view().url}/pair#`);
  const code = url.split("#")[1]!;
  const claim = newClaim();
  const { number } = await (await s.post("/pair/claim", { code, claim })).json() as { number: string };
  expect(s.remote.pairing(id)).toMatchObject({ state: "claimed", device: "iPhone · Safari", number });
  expect(await (await s.post("/pair/claim", { code, claim })).json()).toEqual({ ok: true, number });
  for (const body of [{ code }, { code, claim: newClaim() }]) expect((await s.post("/pair/claim", body)).status).toBe(410);
  const waiting = await s.post("/pair/wait", { claim });
  expect([await waiting.json(), waiting.headers.get("set-cookie")]).toEqual([{ ok: true, state: "claimed" }, null]);
  expect(s.remote.view().devices).toEqual([]);
  expect(s.remote.pairings.decide(id, true)).toBe(true);
  const done = await s.post("/pair/wait", { claim });
  const cookie = done.headers.get("set-cookie")!;
  expect(cookie).toMatch(/^__Host-space_device=spd_[\w-]+; Path=\/; Max-Age=\d+; HttpOnly; Secure; SameSite=Lax$/);
  expect(await done.text()).not.toContain("spd_");
  expect((await s.post("/pair/wait", { claim })).headers.get("set-cookie")).toBe(cookie);
  expect(await (await s.post("/pair/wait", { claim: newClaim() })).json()).toEqual({ ok: true, state: "expired" });
  expect(await (await s.call("/api/space", { headers: { cookie: `a=1; ${cookie.split(";")[0]}`, "x-space-app": "notes", "x-forwarded-for": "127.0.0.1", "cf-access-authenticated-user-email": "me" } })).json())
    .toEqual({ here: false, owner: true, operator: true, remote: true, cookie: "a=1", app: null, user: null, forwarded: null });
  expect(await (await s.call("/api/auth/session", { headers: { cookie: cookie.split(";")[0]! } })).json()).toMatchObject({ mode: "external" });

  const second = s.remote.pair();
  const c2 = newClaim();
  await s.post("/pair/claim", { code: second.url.split("#")[1], claim: c2 });
  s.remote.pairings.decide(second.id, false);
  expect(await (await s.post("/pair/wait", { claim: c2 })).json()).toEqual({ ok: true, state: "refused" });
  expect(s.remote.view().devices).toHaveLength(1);
});

test("a paired phone keeps to what is allowed: no other pairing, no other Space's roads, the terminal only when it is on", async () => {
  const s = await setup();
  await on(s);
  const cookie = await s.pair();
  const status = async (method: string, path: string, headers = {}) => (await s.call(path, { method, headers: { cookie, ...headers } })).status;
  for (const [m, p] of [["POST", "/api/remote/pairings"], ["PUT", "/api/remote"], ["GET", "/api/peer/apps"], ["GET", "/api/connections/channel"], ["GET", "/api/model-gateway/v1/models"], ["POST", "/api/desktop/sessions"], ["GET", "/api/terminal"], ["POST", "/api/peers/box/terminal/sessions"]]) expect(`${p} ${await status(m!, p!)}`).toBe(`${p} 403`);
  expect(await status("POST", "/api/auth/login")).toBe(404);
  expect(s.reached).toEqual([]);
  expect(await status("GET", "/api/remote")).toBe(200);
  await s.remote.set({ terminal: true });
  expect(await status("GET", "/api/terminal")).toBe(200);
  expect(await status("POST", "/api/desktop/sessions")).toBe(403);
  // Another Space's page on the same relay is the same site to the browser: its requests bring the cookie along.
  s.reached.length = 0;
  const evil = `https://evil.${ZONE}:${s.relay.port()}`;
  for (const h of [{ origin: evil }, { "sec-fetch-site": "same-site", "sec-fetch-mode": "cors" }, { "sec-fetch-site": "same-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" }, { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors" }]) expect(await status("GET", "/api/space", h)).toBe(403);
  expect(await status("POST", "/api/space", { origin: evil })).toBe(403);
  expect(s.reached).toEqual([]);
  expect(await status("POST", "/api/space", { origin: s.remote.view().url! })).toBe(200);
});

test("a path that is sent as one route's and reads as another's is refused, to a stranger and to a phone", async () => {
  const s = await setup();
  await on(s);
  const up = "..\\..\\..\\..\\..";
  const strangers = [`/api/threads/${up}\\pages\\open\\z`, "/pages/preview/../open/xyzsite@1/", "/pages/preview/..\\open\\xyzsite@1/", "/pages/preview/%2e%2e/open/xyzsite@1/", `/pages/open/x/${up}\\api\\space`, "/pages/open/x/../../../api/space", "/pages/preview/../overlay.js", `/api/threads/${up}\\pair`];
  for (const target of strangers) expect(`${target} ${(await s.raw(target)).slice(0, 3)}`).toMatch(/ 40[014]$/);
  expect(s.reached).toEqual([]);
  const cookie = await s.pair();
  for (const method of ["GET", "POST"]) for (const target of [`/api/terminal/${up}\\api\\space`, `/api/terminal/x\\..\\..\\space`, "/api/terminal/%2e%2e/space", "/api/terminal/../space/../terminal/x"]) await s.raw(target, { method, cookie });
  expect(s.reached.filter((r) => !r.endsWith(" /api/space"))).toEqual([]);
  expect(await s.raw("/api/threads/a", { cookie })).toStartWith("200");
  // An address that is no address gets no page of the server's own.
  for (const host of ["[", "%", "", "a b"]) expect(await s.raw("/", { host })).not.toMatch(/<html|\.ts/i);
});

test("a phone reads which machines and models there are, and changes neither", async () => {
  const s = await setup();
  await on(s);
  const cookie = await s.pair();
  const status = async (method: string, path: string) => (await s.call(path, { method, headers: { cookie } })).status;
  expect(await status("PATCH", "/api/tasks/a")).toBe(200);
  for (const path of ["/api/model/gateway", "/api/peers", "/api/panel/connections", "/api/tasks", "/api/hooks", "/api/messengers"]) expect(`${path} ${await status("GET", path)}`).toBe(`${path} 200`);
  s.reached.length = 0;
  for (const [m, p] of [["PUT", "/api/model/gateway/providers/x/key"], ["POST", "/api/peers"], ["POST", "/api/peers/box/migrate"], ["POST", "/api/peers/box/rename"], ["POST", "/api/panel/connections"], ["DELETE", "/api/panel/connections/x"], ["POST", "/api/tasks"], ["POST", "/api/packages"], ["POST", "/api/panel/packages"], ["GET", "/api/service-tokens"], ["POST", "/api/hooks"], ["DELETE", "/api/hooks/x"], ["POST", "/api/hooks/x/rotate"], ["POST", "/api/messengers/feishu"], ["DELETE", "/api/messengers/feishu"], ["POST", "/api/messengers/feishu/people"], ["PATCH", "/api/messengers/feishu/people/x"], ["DELETE", "/api/messengers/feishu/people/x"]]) expect(`${p} ${await status(m!, p!)}`).toBe(`${p} 403`);
  expect(s.reached).toEqual([]);
});

test("no webhook comes in through the relay: its sender is no paired device (docs/hooks.md#the-address)", async () => {
  const s = await setup();
  await on(s);
  const r = await s.call("/hooks/abc", { method: "POST", headers: { "x-hub-signature-256": "sha256=00", "content-type": "application/json" }, body: "{}" });
  expect([r.status, s.reached]).toEqual([401, []]);
});

test("a Space the relay does not take says so, with the name to put on its list", async () => {
  let listed = "";
  const s = await setup({}, {}, (label) => label === listed);
  await s.remote.set({ enabled: true });
  await until(() => s.remote.view().state === "refused");
  const { label, url } = s.remote.view();
  expect([label?.length, url]).toEqual([20, undefined]);
  expect(s.remote.view()).toMatchObject({ refusal: "not-allowed", problem: "not-allowed" });
  listed = label!;
  await s.remote.set({ enabled: false });
  await on(s);
  expect(s.remote.view().label).toBe(listed);
});

test("a damaged certificate is asked for anew and takes nothing down", async () => {
  const s = await setup();
  await on(s);
  await s.remote.stop();
  const file = join(s.home, "remote", "certificate.json");
  const kept = await Bun.file(file).json() as { host: string; key: string; cert: string };
  await Bun.write(file, JSON.stringify({ ...kept, key: "not a key" }));
  s.options.acme = { fetch: () => Promise.reject(new Error("asked again")) };
  const again = new RemoteAccess(s.options);
  ends.push(() => again.stop());
  await again.start();
  await until(() => again.view().problem === "asked again");
  expect(again.view().state).toBe("certificate");
});

test("an app's own name goes to the package gateway, and a signed preview needs no cookie", async () => {
  const s = await setup();
  await on(s);
  const { host } = new URL(s.remote.view().url!);
  expect(await (await s.call("/api/space", { host: `notes-0123.${host}`, headers: { "x-space-app": "x" } })).json()).toEqual({ app: true, remote: true, spaceApp: null });
  expect(await (await s.call("/pages/open/sig/a@1/x.css", { headers: { "sec-fetch-site": "cross-site", cookie: "a=1" } })).json()).toMatchObject({ owner: false, operator: false, cookie: null });
  expect((await s.call("/pages/open/sig/a@1/", { method: "POST" })).status).toBe(401);
});

test("taking a device away ends what it has open at once, also when another process did it; the others go on", async () => {
  const s = await setup();
  await on(s);
  const lost = await s.pair(), kept = await s.pair();
  for (const how of ["here", "elsewhere"]) {
    const cookie = how === "here" ? lost : await s.pair();
    const stream = (await s.call("/api/events", { headers: { cookie } })).body!.getReader();
    expect(new TextDecoder().decode((await stream.read()).value)).toBe("data: 1\n\n");
    const id = how === "here" ? s.remote.view().devices[0]!.id : s.remote.view().devices.at(-1)!.id;
    const before = s.ended();
    if (how === "here") expect(s.remote.revoke(id)).toBe(true); else s.auth.revokeDevice(id);
    expect(await Promise.race([stream.read().then((r) => (r.done ? "over" : "more"), () => "over"), Bun.sleep(2000).then(() => "still open")])).toBe("over");
    expect(s.ended()).toBe(before + 1);
    expect((await s.call("/api/space", { headers: { cookie } })).status).toBe(401);
    expect((await s.call("/api/space", { headers: { cookie: kept } })).status).toBe(200);
  }
  expect(s.remote.revoke(999)).toBe(false);
});

test("a socket works through the relay for a paired device of the Space's own page", async () => {
  const s = await setup();
  await on(s);
  const cookie = await s.pair();
  const { host, origin, hostname } = new URL(s.remote.view().url!);
  const open = (headers: Record<string, string>) => new Promise<string>((done) => {
    const ws = new WebSocket(`wss://127.0.0.1:${s.relay.port()}/api/socket`, { headers: { host, ...headers }, tls: { rejectUnauthorized: false, serverName: hostname } } as never);
    ws.onopen = () => ws.send("hello"); ws.onmessage = (e) => { done(String(e.data)); ws.close(); }; ws.onerror = () => done("refused"); ws.onclose = () => done("refused");
  });
  expect(await open({ cookie, origin })).toBe("hello");
  expect(await open({ origin })).toBe("refused");
  expect(await open({ cookie, origin: "https://evil.test" })).toBe("refused");
});

test("after a restart it keeps its name and certificate and the paired devices", async () => {
  const s = await setup();
  await on(s);
  const cookie = await s.pair(), { url } = s.remote.view();
  await s.remote.stop();
  const again = new RemoteAccess({ ...s.options, acme: { fetch: () => Promise.reject(new Error("asked again")) } });
  ends.push(() => again.stop());
  await again.start();
  await until(() => again.view().state === "ready");
  expect(again.view().url).toBe(url!);
  s.remote.view = () => again.view();
  expect((await s.call("/api/space", { headers: { cookie } })).status).toBe(200);
});

test("a program of this machine that finds the socket gets no more than a stranger from outside", async () => {
  const s = await setup();
  await on(s);
  const { host, hostname } = new URL(s.remote.view().url!);
  const direct = (name: string, headers: Record<string, string> = {}, path = "/api/space") => new Promise<string>((done, fail) => {
    const c = connectTls({ socket: connectSocket({ path: s.socket() }), servername: hostname, ca: s.ca }); let got = "";
    c.write(`GET ${path} HTTP/1.1\r\nHost: ${name}\r\nConnection: close\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n`);
    c.on("data", (d) => { got += d; }); c.on("error", (e) => fail(new Error(`${s.socket()}: ${e.message}`))); c.on("close", () => done(got));
  });
  const status = async (...a: Parameters<typeof direct>) => (await direct(...a)).split(" ")[1];
  expect([await status(host), await status(host, { authorization: "Bearer secret" }), await status(host, { "x-forwarded-for": "127.0.0.1" }), await status(host, {}, "/pair")]).toEqual(["401", "401", "401", "200"]);
  expect([await status("127.0.0.1:8700"), await status("localhost")]).toEqual(["421", "421"]);
  expect(s.reached).toEqual([]);
  // With a device's credential it is that device, and still no request from this machine.
  expect(await direct(host, { cookie: await s.pair() })).toContain('"here":false,"owner":true,"operator":true,"remote":true');
});

test("the socket file has a place in a folder of any name and any length", async () => {
  for (const [folder, inside] of [["\u5de5\u4f5c\u533a caf\u00e9", true], [join("long-".repeat(12), "long-".repeat(12)), false]] as const) {
    const s = await setup({}, {}, undefined, folder);
    await on(s);
    expect(Buffer.byteLength(s.socket())).toBeLessThanOrEqual(100);
    // The machine's own temporary folder may be too deep for the first already.
    if (inside && Buffer.byteLength(join(s.home, "remote", "entry-1.sock")) <= 100) expect(s.socket()).toStartWith(s.home);
    if (!inside) expect(s.socket()).not.toStartWith(s.home);
    if (WINDOWS) { const { others, listed } = await whoMayOpen(s.socket()); expect(others, listed).toHaveLength(1); }
    expect((await s.call("/api/space", { headers: { cookie: await s.pair() } })).status).toBe(200);
  }
});

test("a folder that cannot be made this user's alone leaves it off, and one found so at a start is said", async () => {
  const s = await setup(), dir = join(s.home, "remote");
  await Bun.write(dir, "a file in its place");
  await expect(s.remote.set({ enabled: true })).rejects.toThrow();
  expect([s.remote.view().state, s.relay.labels()]).toEqual(["off", []]);
  await rm(dir);
  await on(s);
  await s.remote.stop();
  await Bun.write(join(dir, "identity.pem"), "not a key");
  const again = new RemoteAccess(s.options);
  ends.push(() => again.stop());
  await expect(again.start()).rejects.toThrow();
  expect(again.view().problem).toBeTruthy();
});

test("a socket file a killed Space left is replaced, and one that cannot be is passed over", async () => {
  const s = await setup({ watchMs: 60_000 }), dir = join(s.home, "remote"), left = join(dir, "entry-1.sock");
  await mkdir(dir);
  const killed = Bun.spawn([process.execPath, "-e", `Bun.serve({ unix: ${JSON.stringify(left)}, fetch: () => new Response("old") }); console.log("up"); setInterval(() => {}, 1000)`], { stdout: "pipe", stderr: "inherit" });
  ends.push(() => killed.kill("SIGKILL"));
  expect(new TextDecoder().decode((await killed.stdout.getReader().read()).value)).toContain("up");
  killed.kill("SIGKILL");
  await killed.exited;
  await on(s);
  expect((await s.call("/api/space", { headers: { cookie: await s.pair() } })).status).toBe(200);
  expect(s.socket()).toBe(left);
  await s.remote.set({ enabled: false });
  await mkdir(join(dir, "entry-2.sock", "in the way"), { recursive: true });
  await on(s);
  expect(s.socket()).toBe(join(dir, "entry-3.sock"));
});

test("a relay that does not answer for a while is told with its reason, and forgotten once it answers", async () => {
  const apart = { afterMs: 30, why: async () => "blocked" as const };
  // One that closes the connection, and one that takes it and says nothing, as a network that drops what passes does.
  const silent = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  ends.push(() => silent.stop(true));
  for (const port of [1, silent.port]) {
    const gone = await setup({ dial: { host: "127.0.0.1", port }, apart });
    await gone.remote.set({ enabled: true });
    expect(gone.remote.view()).not.toHaveProperty("apart");
    await until(() => gone.remote.view().apart === "blocked");
  }
  const s = await setup({ apart });
  await on(s);
  s.relay.close();
  await until(() => s.remote.view().apart === "blocked");
  await s.remote.set({ enabled: false });
  expect(s.remote.view()).not.toHaveProperty("apart");
});

test("a Space whose month at the relay is used up says until when it is slow, and stops saying it", async () => {
  const s = await setup();
  await on(s);
  const { limits, ping } = s.relay as unknown as { limits: { bytesPerMonth: number }; ping(): void }, most = limits.bytesPerMonth;
  limits.bytesPerMonth = 0; ping.call(s.relay);
  await until(() => s.remote.view().slowUntil !== undefined);
  expect(s.remote.view()).toMatchObject({ state: "ready", slowUntil: expect.stringMatching(/-01T00:00:00\.000Z$/) });
  limits.bytesPerMonth = most; ping.call(s.relay);
  await until(() => s.remote.view().slowUntil === undefined);
});

test("a certificate that was refused is told with the authority's words and the next try", async () => {
  const s = await setup({ acme: { directory: "https://ca.test/directory", fetch: async () => new Response('{"detail":"too many"}', { status: 429 }) } });
  await s.remote.set({ enabled: true });
  await until(() => s.remote.view().problem !== undefined);
  const { state, problem, retryAt } = s.remote.view();
  expect([state, problem]).toEqual(["certificate", "the certificate authority answered 429"]);
  expect(Date.parse(retryAt!)).toBeGreaterThan(Date.now() + 60_000);
  // Off and on again asks no sooner, and still says why and when.
  await s.remote.set({ enabled: false });
  await s.remote.set({ enabled: true });
  await until(() => s.remote.view().state === "certificate");
  expect(s.remote.view()).toMatchObject({ problem, retryAt });
});
