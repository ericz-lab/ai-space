/**
 * The main process's services without Electron, against the fake Space (dev/fake-space.ts): Bun's
 * fetch stands in for the Space session's (a cookie jar of its own, `jar` below), so the rules
 * about redirects, sign-ins, origins and the offline cache are checked here; the session itself is
 * checked by the driven flows (dev/screenshots.ts `drive-*`).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FIXTURE, type FakeSpace, startFakeSpace } from "../../dev/fake-space.ts";
import { Connections, newConnectionId } from "./connections.ts";
import { checkSpace } from "./features/connections.ts";
import { FileCache, JsonFile } from "./files.ts";
import { FirstLaunch } from "./first-launch.ts";
import { LocalSpace } from "./local-space.ts";
import { frontOf, pastAccess, SpaceMonitor } from "./monitor.ts";
import { pageHash, panelScript, shellHash } from "./panel-commands.ts";
import { longStream, type ProxyFetch, proxy } from "./proxy.ts";
import { SpaceClient } from "./space-client.ts";
import { StateHub } from "./state.ts";

let fake: FakeSpace;
let dir: string;
beforeAll(async () => {
  fake = startFakeSpace();
  dir = await mkdtemp(join(tmpdir(), "electron-main-test-"));
});
afterAll(async () => {
  fake.stop();
  await rm(dir, { recursive: true, force: true });
});

/** A fetch with its own cookies, as a Space session has. */
function jar(): ProxyFetch {
  const cookies = new Map<string, string>();
  return async (url, init) => {
    const h = new Headers(init.headers);
    if (cookies.size) h.set("cookie", [...cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    h.set("user-agent", "test AISpaceDesktop/0.0.1");
    const r = await fetch(url, { ...init, headers: h, redirect: "manual" });
    for (const c of r.headers.getSetCookie()) {
      const [kv] = c.split(";");
      const i = kv!.indexOf("=");
      cookies.set(kv!.slice(0, i), kv!.slice(i + 1));
    }
    return r;
  };
}

const files = async (path: string) => (path === "" ? new Response("<panel>", { headers: { "content-type": "text/html" } }) : path === "panel.js" ? new Response("js") : undefined);
const req = (path: string, init?: RequestInit) => new Request(`aispace-ui://space-x${path}`.replace("aispace-ui:", "http:"), init);

describe("proxy", () => {
  test("the panel's page and files are the client's own; everything else is the Space's", async () => {
    fake.setMode("ready");
    const t = { space: fake.url, fetch: jar(), files };
    expect(await (await proxy(req("/"), t)).text()).toBe("<panel>");
    expect(await (await proxy(req("/_desktop/panel.js"), t)).text()).toBe("js");
    expect((await proxy(req("/_desktop/nope.js"), t)).status).toBe(404);
    const apps = await proxy(req("/api/apps"), t);
    expect(apps.status).toBe(200);
    expect(((await apps.json()) as { apps: unknown[] }).apps.length).toBeGreaterThan(3);
  });
  test("a stream that stays open goes by the stream fetch, outside the session's six connections; the rest by the session", async () => {
    fake.setMode("ready");
    const used: string[] = [];
    const by = (name: string): ProxyFetch => (url, init) => (used.push(`${name} ${new URL(url).pathname}`), jar()(url, init));
    const t = { space: fake.url, fetch: by("session"), stream: by("stream"), files };
    await proxy(req("/api/agents/watch", { headers: { accept: "text/event-stream" } }), t).then((r) => r.body?.cancel());
    await proxy(req("/api/agents/notes/writer/runs/r1/events?after=0"), t).then((r) => r.body?.cancel());
    await proxy(req("/api/apps"), t);
    await proxy(req("/api/panel/layout", { method: "PUT", headers: { accept: "text/event-stream" }, body: "{}" }), t);
    expect(used).toEqual(["stream /api/agents/watch", "stream /api/agents/notes/writer/runs/r1/events", "session /api/apps", "session /api/panel/layout"]);
    expect(longStream("GET", "/api/peers/mac/agents/a/b/watch", null)).toBe(true);
    expect(longStream("GET", "/api/agents/watchers", null)).toBe(false);
    expect(longStream("GET", "/_space/apps/x/watch", "text/html")).toBe(false);
  });
  test("a write names the Space's own origin, and drops the page's", async () => {
    fake.setMode("ready");
    await proxy(req("/api/panel/layout", { method: "PUT", headers: { "content-type": "application/json", origin: "aispace-ui://space-x" }, body: JSON.stringify({ screens: [] }) }), { space: fake.url, fetch: jar(), files });
    const hit = fake.hits.findLast((h) => h.method === "PUT")!;
    expect(hit.origin).toBe(fake.url);
    expect(fake.writes.at(-1)).toEqual({ method: "PUT", path: "/api/panel/layout", body: { screens: [] } });
  });
  test("an access layer's redirect away means sign in; one on the Space stays a redirect", async () => {
    fake.setMode("access");
    let asked = 0;
    const t = { space: fake.url, fetch: jar(), files, onSignIn: () => asked++ };
    const r = await proxy(req("/api/apps"), t);
    expect(r.status).toBe(401);
    expect(asked).toBe(1);
    const own = await proxy(req(`/_fake/authorized?next=/api/apps`), t);
    expect(own.status).toBe(302);
    expect(own.headers.get("location")).toBe("/api/apps");
    expect(own.headers.get("set-cookie")).toBeNull();
    // The session kept the cookie: the same request now passes the access layer.
    expect((await proxy(req("/api/apps"), t)).status).toBe(200);
    fake.setMode("ready");
  });
  test("the Space's own 401 reaches the panel as it is (its sign-in card), and asks for a look", async () => {
    fake.setMode("builtin");
    let asked = 0;
    let wrote = 0;
    const t = { space: fake.url, fetch: jar(), files, onSignIn: () => asked++, onWrite: () => wrote++ };
    const r = await proxy(req("/api/apps"), t);
    expect(r.status).toBe(401);
    expect(((await r.json()) as { auth: string }).auth).toBe("builtin");
    expect(asked).toBe(1);
    expect((await proxy(req("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "fake" }) }), t)).status).toBe(200);
    expect(wrote).toBe(1);
    expect((await proxy(req("/api/apps"), t)).status).toBe(200);
    fake.setMode("ready");
  });
  test("a page of the Space runs sandboxed in the panel's origin", async () => {
    const r = await proxy(req("/apps/notes/"), { space: fake.url, fetch: jar(), files });
    expect(r.headers.get("content-security-policy")).toStartWith("sandbox");
    // Never as the panel's origin: no storage, no parent page, no Settings tab bridge within its reach.
    expect(r.headers.get("content-security-policy")).not.toContain("allow-same-origin");
  });
  test("the panel's backdrops are its own bundled files, never the Space's", async () => {
    let asked = 0;
    const mine = async (path: string) => (path === "backdrops/prism.html" ? new Response("<prism>", { headers: { "content-type": "text/html" } }) : undefined);
    const r = await proxy(req("/backdrops/prism.html?v=2"), { space: fake.url, fetch: async (...a) => (asked++, fetch(...a)), files: mine });
    expect(await r.text()).toBe("<prism>");
    expect((await proxy(req("/backdrops/gone.html"), { space: fake.url, fetch: async (...a) => (asked++, fetch(...a)), files: mine })).status).toBe(404);
    expect(asked).toBe(0);
  });
  test("the catalogue is kept and shown again when the Space cannot be reached", async () => {
    const cache = new FileCache(join(dir, "cache"));
    const now = () => 1234;
    await proxy(req("/api/apps"), { space: fake.url, fetch: jar(), files, cache, now });
    await Bun.sleep(50);
    let down = "";
    const off = await proxy(req("/api/apps"), { space: "http://127.0.0.1:1", fetch: jar(), files, cache, onUnreachable: (e) => (down = e) });
    expect(off.status).toBe(200);
    expect(off.headers.get("x-desktop-last-known")).toBe("1234");
    expect(down).not.toBe("");
    expect((await proxy(req("/api/agents"), { space: "http://127.0.0.1:1", fetch: jar(), files, cache })).status).toBe(502);
  });
});

describe("the answers kept on disk", () => {
  const answer = (bytes: number) => ({ at: 1, status: 200, type: "image/png", body: new Uint8Array(bytes) });
  /** The files of `key`, as if written `ago` seconds ago. */
  const age = async (folder: string, before: string[], ago: number) => {
    for (const f of await readdir(folder)) if (!before.includes(f)) await utimes(join(folder, f), Date.now() / 1000 - ago, Date.now() / 1000 - ago);
  };
  test("past the cap the ones written longest ago go; one written again stays", async () => {
    const folder = join(dir, "cap");
    const cache = new FileCache(folder, 10_000);
    for (const [i, key] of ["/a", "/b", "/c"].entries()) {
      const before = await readdir(folder).catch(() => []);
      await cache.put(key, answer(3000));
      await age(folder, before, 100 - i);
    }
    await cache.put("/a", answer(3000));
    await cache.put("/d", answer(3000));
    const kept = await Promise.all(["/a", "/b", "/c", "/d"].map(async (k) => !!(await cache.get(k))));
    expect(kept[0]).toBe(true);
    expect(kept[1]).toBe(false);
    expect(kept[3]).toBe(true);
    const sizes = await Promise.all((await readdir(folder)).map(async (f) => (await stat(join(folder, f))).size));
    expect(sizes.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(10_000);
  });
  test("a folder that was already too large when the client started is cut at the first write", async () => {
    const folder = join(dir, "grown");
    for (const key of ["/a", "/b", "/c", "/d"]) await new FileCache(folder).put(key, answer(3000));
    await age(folder, [], 100);
    const cache = new FileCache(folder, 10_000);
    await cache.put("/e", answer(3000));
    expect(await cache.get("/e")).toBeDefined();
    expect((await readdir(folder)).length).toBeLessThan(8);
  });
});

describe("space client and monitor", () => {
  test("a ready Space: its apps, unread count and agents working; the client's user agent", async () => {
    fake.setMode("ready");
    fake.unread = 4;
    const m = new SpaceMonitor(new SpaceClient(fake.url, jar()));
    await m.look();
    expect(m.status).toMatchObject({ kind: "ready", version: FIXTURE.identity.version });
    expect(m.apps.map((a) => a.ref)).toContain("notes");
    expect(m.live).toMatchObject({ unread: 4, running: [{ agent: "notes/writer" }] });
    expect(fake.hits.at(-1)!.ua).toContain("AISpaceDesktop/");
    fake.unread = 3;
  });
  test("which front end a Space has: asked once per version, kept for the next start, and never lost to an error", async () => {
    fake.setMode("ready");
    expect(frontOf(200, "text/html;charset=utf-8")).toBe("shell");
    expect(frontOf(404, "application/json")).toBe("classic");
    for (const [status, type] of [[200, "application/json"], [302, ""], [502, "text/html"], [401, "application/json"]] as const) expect(frontOf(status, type)).toBeUndefined();
    const cache = new FileCache(join(dir, "front"));
    const m = new SpaceMonitor(new SpaceClient(fake.url, jar()), { cache });
    fake.shell = false;
    await m.look();
    expect(m.front).toBe("classic");
    fake.shell = true;
    await m.look();
    expect(m.front).toBe("shell");
    const asks = () => fake.hits.filter((h) => h.path === "/next").length;
    const before = asks();
    await m.look();
    expect(asks()).toBe(before);
    // The next start, with the Space out of reach.
    const next = new SpaceMonitor(new SpaceClient("http://127.0.0.1:1", jar(), 2000), { cache });
    await next.look();
    expect(next.front).toBe("shell");
    // An older Server put back: its page says so (`doubtFront`).
    fake.shell = false;
    m.doubtFront();
    await m.look();
    expect(m.front).toBe("classic");
    fake.shell = true;
  });
  test("a fresh look after a change reads after it, even while a look is under way", async () => {
    fake.setMode("ready");
    fake.unread = 4;
    const m = new SpaceMonitor(new SpaceClient(fake.url, jar()));
    const first = m.look();
    fake.unread = 0;
    await m.fresh();
    await first;
    expect(m.live.unread).toBe(0);
    fake.unread = 3;
  });
  test("the access layer's and the Space's own sign-in are told apart", async () => {
    fake.setMode("access");
    const a = new SpaceMonitor(new SpaceClient(fake.url, jar()));
    await a.look();
    expect(a.status).toEqual({ kind: "signin", via: "access" });
    fake.setMode("builtin");
    const b = new SpaceMonitor(new SpaceClient(fake.url, jar()));
    await b.look();
    expect(b.status).toEqual({ kind: "signin", via: "space" });
    fake.setMode("not-a-space");
    const c = new SpaceMonitor(new SpaceClient(fake.url, jar()));
    await c.look();
    expect(c.status.kind).toBe("incompatible");
    fake.setMode("ready");
  });
  test("the sign-in view is over once past the access layer, not before and not on an error", () => {
    expect(pastAccess({ kind: "ready" })).toBe(true);
    expect(pastAccess({ kind: "signin", via: "space" })).toBe(true);
    expect(pastAccess({ kind: "signin", via: "access" })).toBe(false);
    expect(pastAccess({ kind: "connecting" })).toBe(false);
    expect(pastAccess({ kind: "unreachable", detail: "" })).toBe(false);
  });
  test("an unreachable Space says when its apps were last read", async () => {
    const cache = new FileCache(join(dir, "mon"));
    await cache.put("/api/apps", { at: 99, status: 200, type: "application/json", body: new TextEncoder().encode(JSON.stringify({ apps: [{ id: "notes", name: "notes", title: "Notes", icon: "", url: "/apps/notes/" }] })) });
    const m = new SpaceMonitor(new SpaceClient("http://127.0.0.1:1", jar(), 2000), { cache });
    await m.look();
    expect(m.status).toMatchObject({ kind: "unreachable", lastKnownAt: 99 });
    expect(m.apps.map((a) => a.ref)).toEqual(["notes"]);
  });
  test("looks under way are joined", async () => {
    const m = new SpaceMonitor(new SpaceClient(fake.url, jar()));
    const before = fake.hits.length;
    await Promise.all([m.look(), m.look(), m.look()]);
    expect(fake.hits.filter((h, i) => i >= before && h.path === "/api/space").length).toBe(1);
  });
});

describe("connections", () => {
  test("the native file's shape, one default, http only on loopback", async () => {
    const d = await mkdtemp(join(dir, "c-"));
    const c = new Connections(d);
    await c.load();
    const a = await c.add("", "space.example.com", { makeDefault: true });
    expect(a.url).toBe("https://space.example.com/");
    expect(a.id).toMatch(/^[0-9A-F-]{36}$/);
    await c.add("Here", "http://127.0.0.1:8700");
    await expect(c.add("", "http://space.example.com")).rejects.toThrow();
    const same = await c.add("Renamed", "https://space.example.com/");
    expect(same.id).toBe(a.id);
    const saved = JSON.parse(await readFile(join(d, "connections.json"), "utf8")) as { id: string; name: string; url: string; isDefault: boolean }[];
    expect(saved.map((x) => Object.keys(x).sort())).toEqual([["id", "isDefault", "name", "url"], ["id", "isDefault", "name", "url"]]);
    expect(saved.filter((x) => x.isDefault).length).toBe(1);
    expect(await c.update(a.id, "Moved", "https://other.example.com")).toBe(true);
    await c.remove(a.id);
    expect(c.all().length).toBe(1);
    expect(c.default?.name).toBe("Here");
  });
  test("a paired Space keeps its place, and is no longer paired once it moved to another address", async () => {
    const d = await mkdtemp(join(dir, "p-"));
    const c = new Connections(d);
    await c.load();
    await c.add("Here", "http://127.0.0.1:8700");
    const id = newConnectionId();
    const a = await c.add("Home", "https://ab12.relay.example/", { id, paired: true, makeDefault: false });
    expect(a).toMatchObject({ id, paired: true, isDefault: false });
    expect((await c.add("", "https://ab12.relay.example/", { id: "another", paired: true })).id).toBe(id);
    expect(c.at("https://ab12.relay.example")).toMatchObject({ id, name: "Home" });
    const again = new Connections(d);
    expect((await again.load()).map((x) => [x.name, x.paired])).toEqual([["Here", undefined], ["Home", true]]);
    await c.update(id, "Home", "https://ab12.relay.example/");
    expect(c.get(id)?.paired).toBe(true);
    await c.update(id, "Home", "https://space.example.com/");
    expect(c.get(id)?.paired).toBeUndefined();
  });
  test("an unreadable file is set aside and the list starts empty", async () => {
    const d = await mkdtemp(join(dir, "bad-"));
    await writeFile(join(d, "connections.json"), "{not json");
    const c = new Connections(d);
    expect(await c.load()).toEqual([]);
    expect(c.setAside).toBe(join(d, "connections.unreadable.json"));
    expect(await readFile(c.setAside!, "utf8")).toBe("{not json");
  });
  test("ids are upper-case UUIDs, as the retired native clients wrote them in the same file", () => {
    expect(newConnectionId()).toMatch(/^[0-9A-F]{8}-[0-9A-F]{4}-/);
  });
  test("the remote form's check", async () => {
    fake.setMode("ready");
    expect(await checkSpace(fake.url)).toEqual({ ok: true, url: `${fake.url}/`, name: "Studio" });
    fake.setMode("access");
    expect(await checkSpace(fake.url)).toEqual({ ok: true, url: `${fake.url}/` });
    fake.setMode("not-a-space");
    expect(await checkSpace(fake.url)).toMatchObject({ ok: false, code: "incompatible" });
    fake.setMode("ready");
    expect(await checkSpace("http://example.com")).toMatchObject({ ok: false, code: "url" });
    expect(await checkSpace("http://127.0.0.1:1")).toMatchObject({ ok: false, code: "unreachable" });
  });
});

describe("files", () => {
  test("writes are atomic and queued", async () => {
    const f = new JsonFile<{ n: number }>(join(dir, "f", "a.json"));
    await Promise.all([f.write({ n: 1 }), f.write({ n: 2 }), f.write({ n: 3 })]);
    expect(JSON.parse((await f.read())!)).toEqual({ n: 3 });
  });
});

describe("first launch", () => {
  test("finds a Space on the given ports only, and connects to it", async () => {
    const states: string[] = [];
    let found = "";
    const local = new LocalSpace({ platform: "linux", home: dir, env: {}, ports: [1, fake.port], sandbox: true });
    const fl = new FirstLaunch({ local, onState: (v) => states.push(v.phase), onFound: (u) => void (found = u), saved: () => false });
    await fl.look();
    expect(fl.state).toEqual({ phase: "choose", found: true, local: "foreign", bundled: false });
    // A look saves nothing.
    expect(found).toBe("");
    const r = await fl.connectLocal();
    expect(r).toEqual({ ok: true, url: `http://127.0.0.1:${fake.port}/` });
    expect(found).toBe(`http://127.0.0.1:${fake.port}/`);
    expect(states).toEqual(["looking", "choose", "connecting"]);
  });
  test("nothing on the ports and no Server carried: the welcome says so", async () => {
    const fl = new FirstLaunch({ local: new LocalSpace({ platform: "linux", home: dir, env: {}, ports: [1], sandbox: true }), onState: () => {}, onFound: () => {}, saved: () => false });
    await fl.look();
    expect(fl.state).toEqual({ phase: "choose", found: false, local: "none", bundled: false });
  });
});

describe("small pieces", () => {
  test("panel commands use only what the panel answers to", () => {
    // The new shell has no screens: its library is All, and any other page of the row is the shell as it was left.
    expect([shellHash({ page: "library" }), shellHash({ page: "home" }), shellHash({ screen: 2 }), shellHash({ hash: "#chat=notes%2Fwriter" })]).toEqual(["library", null, null, "chat=notes%2Fwriter"]);
    expect(panelScript({ hash: "inbox" }, "darwin")).toContain('"#inbox"');
    expect(panelScript({ key: "k", mod: true }, "darwin")).toContain("metaKey:true");
    expect(panelScript({ key: "k", mod: true }, "win32")).toContain("ctrlKey:true");
    expect(panelScript({ page: "home" }, "linux")).toContain('"#screen=1"');
    expect(panelScript({ page: "library" }, "darwin")).toContain('"#library"');
    expect(panelScript({ page: "screens" }, "darwin")).toContain('"#screen"');
    expect(panelScript({ page: "new-screen" }, "darwin")).toContain('"#new-screen"');
    expect(panelScript({ screen: 3 }, "darwin")).toContain('"#screen=3"');
    expect(pageHash({ screen: 0 })).toBeNull();
    expect(pageHash({ screen: 1.5 })).toBeNull();
    expect(panelScript({ page: "next" }, "darwin")).toContain('key:"ArrowRight"');
    expect(panelScript({ page: "previous" }, "linux")).toContain('key:"ArrowLeft"');
  });
  test("a window brought to the front leaves the library for the screens first", () => {
    // The script run against a stand-in page: the fragments it sets, in order.
    const run = (cmd: Parameters<typeof panelScript>[0], page: string) => {
      const set: string[] = [];
      const location = { pathname: "/", search: "", hash: "", toString: () => "" };
      Object.defineProperty(location, "hash", { get: () => set.at(-1) ?? "", set: (v: string) => void set.push(v) });
      new Function("location", "history", "document", "setTimeout", panelScript(cmd, "darwin"))(location, { replaceState() {} }, { documentElement: { dataset: { panelPage: page } } }, (f: () => void) => f());
      return set;
    };
    expect(run({ hash: "settings", front: true }, "library")).toEqual(["#screen", "#settings"]);
    expect(run({ hash: "settings", front: true }, "0")).toEqual(["#settings"]);
    expect(run({ hash: "settings" }, "library")).toEqual(["#settings"]);
  });
  test("the state hub tells once per tick", async () => {
    const hub = new StateHub({ route: "/" } as never);
    let n = 0;
    hub.onChange(() => n++);
    hub.set({ route: "/a" });
    hub.feature("x", 1);
    await Bun.sleep(0);
    expect(n).toBe(1);
    expect(hub.get().features).toEqual({ x: 1 });
  });
});
