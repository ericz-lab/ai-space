import { describe, expect, test } from "bun:test";
import { deflateRawSync } from "node:zlib";
import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { apiRoutes, PREVIEW_CSP, previewHandler, refuseCrossOrigin, rootLinks, servePreview } from "./api.ts";
import { cleanChips, Conversations } from "./chat.ts";
import { loadConfig, siteUrl, type Config } from "./config.ts";
import { PageError } from "./errors.ts";
import { DiskObjects, MemoryObjects } from "./objects.ts";
import { cleanOrigin, originFromEnv, sessionsOf } from "./origin.ts";
import { injectOverlay } from "./overlay.ts";
import { continueMessage, describeChips, editorMessage, parseEvent } from "./prompt.ts";
import { resolve, siteHandler, siteName } from "./sites.ts";
import { findOwner, SpaceError, sseEvents, type AgentRef, type ChatStart, type RunStream, type Space } from "./agents.ts";
import { normalize, slug, Store } from "./store.ts";
import { memoryStore } from "./testing.ts";
import { readZip, ZipError } from "./zip.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array | null) => new TextDecoder().decode(b ?? new Uint8Array());
const opts = { maxSiteBytes: 1_000_000, maxFiles: 100, keepVersions: 3 };

function setup() {
  const objects = new MemoryObjects();
  const store = new Store(new Database(":memory:"), objects, opts);
  return { objects, store };
}

/** A zip with deflated entries, enough for the reader. */
/** `names`: the entries' names as bytes, when they are not UTF-8; `flags`: every entry's. */
function makeZip(files: Record<string, string>, names: Record<string, number[]> = {}, flags = 0): Uint8Array {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = enc(text);
    const comp = deflateRawSync(data);
    const n = names[name] ? new Uint8Array(names[name]) : enc(name);
    const l = new Uint8Array(30 + n.length + comp.length);
    const lv = new DataView(l.buffer);
    lv.setUint32(0, 0x04034b50, true); lv.setUint16(8, 8, true);
    lv.setUint32(18, comp.length, true); lv.setUint32(22, data.length, true); lv.setUint16(26, n.length, true);
    l.set(n, 30); l.set(comp, 30 + n.length);
    const c = new Uint8Array(46 + n.length);
    const cv = new DataView(c.buffer);
    cv.setUint32(0, 0x02014b50, true); cv.setUint16(8, flags, true); cv.setUint16(10, 8, true);
    cv.setUint32(20, comp.length, true); cv.setUint32(24, data.length, true); cv.setUint16(28, n.length, true);
    cv.setUint32(42, offset, true); c.set(n, 46);
    locals.push(l); centrals.push(c); offset += l.length;
  }
  const cdSize = centrals.reduce((s, c) => s + c.length, 0);
  const e = new Uint8Array(22);
  const ev = new DataView(e.buffer);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, centrals.length, true); ev.setUint16(10, centrals.length, true);
  ev.setUint32(12, cdSize, true); ev.setUint32(16, offset, true);
  const out = new Uint8Array(offset + cdSize + 22);
  let at = 0;
  for (const p of [...locals, ...centrals, e]) { out.set(p, at); at += p.length; }
  return out;
}

type Routes = Record<string, Record<string, (r: Request & { params: Record<string, string> }) => Promise<Response>>>;
const req = (url: string, init: RequestInit = {}, params: Record<string, string> = {}) =>
  Object.assign(new Request(`http://127.0.0.1:8700${url}`, init), { params });

describe("normalize", () => {
  test("a lone HTML file becomes the index", () => {
    expect(normalize([{ path: "Report.html", bytes: enc("x") }]).map((f) => f.path)).toEqual(["index.html"]);
  });
  test("one shared top folder is unwrapped and junk dropped", () => {
    const out = normalize([
      { path: "site/index.html", bytes: enc("a") },
      { path: "site/css/a.css", bytes: enc("b") },
      { path: "site/.DS_Store", bytes: enc("c") },
      { path: "__MACOSX/site/x", bytes: enc("d") },
    ]);
    expect(out.map((f) => f.path).sort()).toEqual(["css/a.css", "index.html"]);
  });
  test("refuses traversal and a missing index, with codes", () => {
    expect(() => normalize([{ path: "../index.html", bytes: enc("a") }])).toThrow("bad_path");
    expect(() => normalize([{ path: "a.html", bytes: enc("a") }, { path: "b.html", bytes: enc("b") }])).toThrow("no_index");
  });
  test("slug", () => {
    expect(slug("My Report (v2).html")).toBe("my-report-v2");
    expect(slug("周报.html")).toBe("page");
  });
});

describe("zip", () => {
  test("reads deflated entries", () => {
    const out = readZip(makeZip({ "index.html": "<h1>hi</h1>", "a/b.txt": "bee" }), { maxBytes: 1000, maxFiles: 10 });
    expect(out.map((e) => [e.path, dec(e.bytes)])).toEqual([["index.html", "<h1>hi</h1>"], ["a/b.txt", "bee"]]);
  });
  test("a damaged archive is a ZipError, whatever is damaged", () => {
    const limits = { maxBytes: 1000, maxFiles: 10 };
    const text = "hello hello hello hello";
    const good = makeZip({ "index.html": text });
    const at = 30 + "index.html".length;
    const directory = new DataView(good.buffer).getUint32(good.length - 6, true);
    const damage = (fn: (v: DataView, b: Uint8Array) => void) => {
      const b = good.slice();
      fn(new DataView(b.buffer), b);
      return () => readZip(b, limits);
    };
    expect(damage((v) => v.setUint32(directory + 42, 0x7fffffff, true))).toThrow(ZipError); // an entry outside the file
    expect(damage((_, b) => b.fill(0xff, at, at + 4))).toThrow(ZipError); // data that does not inflate
    expect(damage((v) => v.setUint32(directory + 24, 3, true))).toThrow(ZipError); // longer than its size says
    expect(damage(() => {})()[0]!.path).toBe("index.html");
  });
  test("names without the UTF-8 flag are GBK when they are that, and UTF-8 otherwise", () => {
    const names = (zip: Uint8Array) => readZip(zip, { maxBytes: 1000, maxFiles: 10 }).map((e) => e.path);
    const pictures = [0xcd, 0xbc, 0xc6, 0xac]; // 图片
    const files = { "index.html": "a", "图片/图.png": "b", "图片/新.png": "c" };
    const gbk = { "图片/图.png": [...pictures, 0x2f, 0xcd, 0xbc, 0x2e, 0x70, 0x6e, 0x67], "图片/新.png": [...pictures, 0x2f, 0xd0, 0xc2, 0x2e, 0x70, 0x6e, 0x67] };
    expect(names(makeZip(files, gbk))).toEqual(Object.keys(files));
    // 图.png alone: its two bytes are also a UTF-8 character.
    expect(names(makeZip({ "图.png": "b" }, { "图.png": [0xcd, 0xbc, 0x2e, 0x70, 0x6e, 0x67] }))).toEqual(["图.png"]);
    // As macOS writes them, and as the flag says.
    const own = { "图片/é.png": "a", "Привет.txt": "b", "café.txt": "c" };
    expect(names(makeZip(own))).toEqual(Object.keys(own));
    expect(names(makeZip({ "ͼ.png": "a" }, {}, 0x800))).toEqual(["ͼ.png"]);
    // A Western name is not taken for Chinese.
    expect(names(makeZip({ x: "a" }, { x: [0x64, 0xe9, 0x6a, 0xe0, 0x2e, 0x61] }))).toEqual(["d\ufffdj\ufffd.a"]);
  });
  test("respects the size limit", () => {
    expect(() => readZip(makeZip({ "index.html": "x".repeat(100) }), { maxBytes: 10, maxFiles: 10 })).toThrow("limit");
  });
});

describe("a GBK page", () => {
  // <title>你好</title> in GBK, behind `head`.
  const gbk = (head: string) => new Uint8Array([...enc(`${head}<title>`), 0xc4, 0xe3, 0xba, 0xc3, ...enc("</title>")]);
  const stored = async (bytes: Uint8Array, path = "index.html") => {
    const { store } = memoryStore();
    await store.publish({ name: "old", uploads: [{ path: "index.html", bytes: enc("x") }, { path, bytes }].slice(path === "index.html" ? 1 : 0) });
    return (await store.objects.get(store.files("old")!.files[path]!.sha))!;
  };
  test("is stored as UTF-8 and says so", async () => {
    const utf8 = '<meta charset="utf-8"><title>你好</title>';
    expect(dec(await stored(gbk('<meta charset="gb2312">')))).toBe(utf8);
    expect(dec(await stored(gbk("<META http-equiv=Content-Type content='text/html; charset=GBK'>"), "a/b.htm"))).toBe("<META http-equiv=Content-Type content='text/html; charset=utf-8'><title>你好</title>");
    expect(dec(await stored(gbk("")))).toBe("<title>你好</title>");
  });
  test("any other file stays as it is", async () => {
    for (const bytes of [enc('<meta charset="gbk"><title>你好</title>'), enc("<title>Привет é</title>"), new Uint8Array([...enc("<p>d"), 0xe9, ...enc("j"), 0xe0]), gbk('<meta charset="shift_jis">')]) expect(await stored(bytes)).toEqual(bytes);
    expect(await stored(gbk(""), "a.txt")).toEqual(gbk(""));
  });
});

describe("store", () => {
  test("publish, update, rollback, prune and gc", async () => {
    const { store, objects } = setup();
    const a = await store.publish({ hint: "Weekly.html", uploads: [{ path: "weekly.html", bytes: enc("v1") }] });
    expect(a).toMatchObject({ name: "weekly", current: 1 });
    await store.publish({ name: "weekly", uploads: [{ path: "index.html", bytes: enc("v1") }] });
    expect(objects.map.size).toBe(1); // the same content is stored once
    await store.publish({ name: "weekly", uploads: [{ path: "index.html", bytes: enc("v3") }] });
    await store.publish({ name: "weekly", uploads: [{ path: "index.html", bytes: enc("v4") }] });
    expect(store.versions("weekly").map((v) => v.num)).toEqual([4, 3, 2]); // keepVersions = 3
    store.update("weekly", { current: 2 });
    expect(store.get("weekly")!.current).toBe(2);
    expect(() => store.update("weekly", { current: 1 })).toThrow("version_not_found");
    expect(await store.gc()).toBe(0);
    store.remove("weekly");
    expect(await store.gc()).toBe(3);
    expect(objects.map.size).toBe(0);
  });

  test("a publish and a cleanup at the same time: no stored file is lost, and two first publishes get two names", async () => {
    const { store, objects } = setup();
    // A slow disk: every write lets the other work run.
    const put = objects.put.bind(objects);
    objects.put = async (sha, bytes) => {
      await put(sha, bytes);
      await Bun.sleep(1);
    };
    const upload = (text: string) => ({ hint: "a.html", uploads: [{ path: "index.html", bytes: enc(text) }, { path: "b.css", bytes: enc(`${text} css`) }] });
    const [one, two] = await Promise.all([store.publish(upload("1")), store.publish(upload("2")), (async () => { for (let i = 0; i < 5; i++) { await Bun.sleep(1); await store.gc(); } })()]);
    expect([one.name, two.name]).toEqual(["a", "a-2"]);
    for (const site of [one, two]) for (const f of Object.values(store.files(site.name)!.files)) expect(objects.map.has(f.sha)).toBe(true);
    // A publish that fails does not hold up the next one.
    objects.put = async () => { throw new Error("disk full"); };
    await expect(store.publish(upload("3"))).rejects.toThrow("disk full");
    objects.put = put;
    expect((await store.publish(upload("4"))).name).toBe("a-3");
  });

  test("names: free from the hint, a random tail for secret links, exact when asked", async () => {
    const { store } = setup();
    const up = () => [{ path: "index.html", bytes: enc("x") }];
    expect((await store.publish({ hint: "demo", uploads: up() })).name).toBe("demo");
    expect((await store.publish({ hint: "demo", uploads: up() })).name).toBe("demo-2");
    expect((await store.publish({ hint: "demo", uploads: up(), visibility: "unlisted" })).name).toMatch(/^demo-[a-z2-9]{6}$/);
    await expect(store.publish({ name: "Bad_Name", uploads: up() })).rejects.toThrow("name_invalid");
    await expect(store.publish({ name: "preview", uploads: up() })).rejects.toThrow("name_reserved");
  });

  test("size limit", async () => {
    const { store } = setup();
    await expect(store.publish({ hint: "big", uploads: [{ path: "index.html", bytes: new Uint8Array(2_000_000) }] })).rejects.toThrow("too_large");
  });

  test("what a conversation published since a time, the newest last", async () => {
    let now = 1000;
    const store = new Store(new Database(":memory:"), new MemoryObjects(), { ...opts, now: () => now });
    const put = (name: string, at: number, origin: { claudeSession?: string; codexThread?: string } | null) => {
      now = at;
      return store.publish({ name, uploads: [{ path: "index.html", bytes: enc(`${name} ${at}`) }], origin });
    };
    await put("early", 1000, { claudeSession: "session-one" });
    await put("board", 2000, { claudeSession: "session-one" });
    await put("other", 2100, { claudeSession: "session-two" });
    await put("plan", 2200, { codexThread: "session-one" });
    await put("board", 2300, { claudeSession: "session-one" });
    await put("mine", 2400, null);
    expect(store.publishedBy("session-one", 2000)).toEqual(["plan", "board"]);
    expect(store.publishedBy("session-one", 2301)).toEqual([]);
  });

  test("one running message per page; versions keep their origin", async () => {
    const { store } = setup();
    await store.publish({ name: "demo", uploads: [{ path: "index.html", bytes: enc("x") }], origin: { codexThread: "thread-0001", source: "/tmp/demo" } });
    expect(store.versions("demo")[0]!.origin).toEqual({ codexThread: "thread-0001", source: "/tmp/demo" });
    expect(store.latestOrigin("demo")).toMatchObject({ num: 1, origin: { codexThread: "thread-0001" } });
    const m = store.addMessage("demo", { text: "hi", chips: [], base: 1 });
    expect(() => store.addMessage("demo", { text: "again", chips: [], base: 1 })).toThrow("busy");
    store.patchMessage(m.id, { reply: "ok", steps: ["Edit a"], agent: "space/page-editor" });
    expect(store.finishMessage(m.id, "done")).toMatchObject({ status: "done", reply: "ok", steps: ["Edit a"] });
    expect(store.runningMessages()).toEqual([]);
  });
});

describe("links", () => {
  test("path mode by default, subdomain mode with a domain", () => {
    expect(siteUrl(loadConfig("/d", 8700, {}), "demo")).toBe("http://127.0.0.1:8703/p/demo/");
    expect(siteUrl(loadConfig("/d", 8700, { SPACE_PAGES_PORT: "9300" }), "demo")).toBe("http://127.0.0.1:9300/p/demo/");
    expect(siteUrl(loadConfig("/d", 8700, { SPACE_PAGES_PUBLIC_URL: "https://pages.example.test/" }), "demo")).toBe("https://pages.example.test/p/demo/");
    expect(siteUrl(loadConfig("/d", 8700, { SPACE_PAGES_DOMAIN: "example.test", SPACE_PAGES_PUBLIC_SCHEME: "https" }), "demo")).toBe("https://demo.example.test/");
  });
  test("the pages listener: its own port beside the Server's, off, or refused when invalid; files under data/pages", () => {
    const c = loadConfig("/w/data", 8700, {});
    expect(c).toMatchObject({ sitePort: 8703, dataDir: join("/w/data", "pages"), objectsDir: join("/w/data", "pages", "objects"), workDir: join("/w/data", "pages", "work"), keepVersions: 30, maxFiles: 2000 });
    expect(loadConfig("/w/data", 8700, { SPACE_PAGES_PORT: "off" }).sitePort).toBeNull();
    expect(() => loadConfig("/w/data", 8700, { SPACE_PAGES_PORT: "99999" })).toThrow("SPACE_PAGES_PORT");
  });
});

describe("public side", () => {
  test("siteName", () => {
    expect(siteName("demo.example.test", "example.test")).toBe("demo");
    expect(siteName("DEMO.example.test:443", "example.test")).toBe("demo");
    expect(siteName("example.test", "example.test")).toBe("apex");
    expect(siteName("a.b.example.test", "example.test")).toBeNull();
    expect(siteName("demo.example.test", "")).toBeNull();
  });

  test("resolve", () => {
    const f = { sha: "x", size: 1, type: "text/html" };
    const files = { "index.html": f, "about.html": f, "docs/index.html": f, "a.css": f, "404.html": f };
    expect(resolve(files, { spa: false }, "/")).toEqual({ file: "index.html", status: 200 });
    expect(resolve(files, { spa: false }, "/about")).toEqual({ file: "about.html", status: 200 });
    expect(resolve(files, { spa: false }, "/docs")).toEqual({ redirect: "/docs/" });
    expect(resolve(files, { spa: false }, "/nope")).toEqual({ file: "404.html", status: 404 });
    expect(resolve({ "index.html": f }, { spa: true }, "/app/route")).toEqual({ file: "index.html", status: 200 });
    expect(resolve({ "index.html": f }, { spa: true }, "/missing.js")).toBeNull();
    expect(resolve(files, { spa: false }, "/%2e%2e/secret")).toBeNull();
  });

  test("path mode: content, slash redirect, root-relative rescue, 304, methods, no API", async () => {
    const { store } = setup();
    await store.publish({ name: "demo", uploads: [{ path: "index.html", bytes: enc("<h1>hi</h1>") }, { path: "s.css", bytes: enc("a{}") }] });
    const h = siteHandler(store, { domain: "" });
    const get = (path: string, init: RequestInit = {}) => h(new Request(`http://127.0.0.1:9191${path}`, { ...init, headers: { host: "127.0.0.1:9191", ...(init.headers as Record<string, string>) } }));

    const r = await get("/p/demo/");
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("<h1>hi</h1>");
    expect(r.headers.get("cache-control")).toBe("no-cache");
    expect(r.headers.get("set-cookie")).toBeNull();
    expect((await get("/p/demo")).headers.get("location")).toBe("/p/demo/");
    expect((await get("/p/demo/s.css")).headers.get("content-type")).toContain("text/css");
    const rescued = await get("/s.css", { headers: { referer: "http://127.0.0.1:9191/p/demo/" } });
    expect(rescued.status).toBe(307);
    expect(rescued.headers.get("location")).toBe("/p/demo/s.css");
    expect((await get("/s.css")).status).toBe(404);
    expect((await get("/p/demo/", { headers: { "if-none-match": r.headers.get("etag")! } })).status).toBe(304);
    expect((await get("/p/nope/")).status).toBe(404);
    expect((await get("/p/demo/", { method: "POST" })).status).toBe(405);
    expect((await get("/api/pages/sites")).status).toBe(404);
    expect((await get("/p/demo/", {})).headers.get("content-security-policy")).toBeNull();
    // the public side never carries the overlay
    expect(await (await get("/p/demo/")).text()).not.toContain("overlay");
  });

  test("a part of a file is answered as one (Range), as players ask for video", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pages-range-"));
    const bytes = Uint8Array.from({ length: 1000 }, (_, i) => i % 251);
    for (const objects of [new MemoryObjects(), new DiskObjects(dir)]) {
      const store = new Store(new Database(":memory:"), objects, opts);
      await store.publish({ name: "clip", uploads: [{ path: "index.html", bytes: enc("<video src=a.mp4></video>") }, { path: "a.mp4", bytes }] });
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: siteHandler(store, { domain: "" }) });
      try {
        const get = async (range: string, more: Record<string, string> = {}, method = "GET") => {
          const r = await fetch(new URL("/p/clip/a.mp4", server.url), { method, headers: { range, ...more } });
          return { status: r.status, range: r.headers.get("content-range"), body: await r.bytes(), etag: r.headers.get("etag")!, accept: r.headers.get("accept-ranges") };
        };
        const first = await get("bytes=0-1");
        expect(first).toMatchObject({ status: 206, range: "bytes 0-1/1000", body: bytes.slice(0, 2), accept: "bytes" });
        expect(await get("bytes=990-")).toMatchObject({ status: 206, range: "bytes 990-999/1000", body: bytes.slice(990) });
        expect(await get("bytes=990-5000")).toMatchObject({ status: 206, range: "bytes 990-999/1000", body: bytes.slice(990) });
        expect(await get("bytes=-3")).toMatchObject({ status: 206, range: "bytes 997-999/1000", body: bytes.slice(997) });
        expect(await get("bytes=1000-")).toMatchObject({ status: 416, range: "bytes */1000" });
        expect(await get("bytes=0-1", { "if-range": first.etag })).toMatchObject({ status: 206 });
        // Several parts, a unit nobody knows, another version of the file, or only its headers: the whole file.
        for (const whole of [await get("bytes=0-1,5-6"), await get("lines=1-2"), await get("bytes=5-1"), await get("bytes=0-1", { "if-range": '"old"' })]) expect(whole).toMatchObject({ status: 200, range: null, body: bytes });
        expect(await get("bytes=0-1", {}, "HEAD")).toMatchObject({ status: 200, range: null });
      } finally {
        await server.stop(true);
      }
      // The preview: a file as it is in parts, one whose links are rewritten whole.
      const preview = previewHandler(store);
      const see = (path: string) => preview(new Request(`http://127.0.0.1/pages/preview/clip@1/${path}`, { headers: { range: "bytes=0-1" } }));
      expect((await see("a.mp4")).status).toBe(206);
      expect((await see("")).status).toBe(200);
    }
    rmSync(dir, { recursive: true });
  });

  test("a path named like an Object member is a miss, not a file", async () => {
    const { store } = setup();
    await store.publish({ name: "plain", uploads: [{ path: "index.html", bytes: enc("x") }, { path: "a.css", bytes: enc("y") }] });
    const h = siteHandler(store, { domain: "" });
    for (const path of ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"]) {
      expect((await h(new Request(`http://127.0.0.1:8703/p/plain/${path}`))).status).toBe(404);
      expect((await previewHandler(store)(new Request(`http://127.0.0.1:8700/pages/preview/plain@1/${path}`))).status).toBe(404);
    }
    expect((await h(new Request("http://127.0.0.1:8703/p/plain/a.css"))).status).toBe(200);
  });

  test("subdomain mode", async () => {
    const { store } = setup();
    await store.publish({ name: "demo", uploads: [{ path: "index.html", bytes: enc("sub") }] });
    await store.publish({ hint: "hush", visibility: "unlisted", uploads: [{ path: "index.html", bytes: enc("shh") }] });
    const hush = store.list().find((s) => s.visibility === "unlisted")!.name;
    const h = siteHandler(store, { domain: "example.test" });
    const get = (host: string, path = "/") => h(new Request(`http://127.0.0.1${path}`, { headers: { host } }));
    expect(await (await get("demo.example.test")).text()).toBe("sub");
    expect((await get(`${hush}.example.test`)).headers.get("x-robots-tag")).toContain("noindex");
    expect(await (await get("127.0.0.1:9191", "/p/demo/")).text()).toBe("sub");
  });
});

describe("admin side", () => {
  test("cross-origin writes are refused, sandboxed previews included", () => {
    const w = (h: Record<string, string>) => refuseCrossOrigin(new Request("http://127.0.0.1:9190/api/sites", { method: "POST", headers: { host: "127.0.0.1:9190", ...h } }));
    expect(w({})).toBeNull();
    expect(w({ origin: "http://127.0.0.1:9190" })).toBeNull();
    expect(w({ origin: "http://127.0.0.1:9191" })).toBeInstanceOf(PageError);
    expect(w({ origin: "null" })).toBeInstanceOf(PageError);
    expect(w({ "sec-fetch-site": "cross-site" })).toBeInstanceOf(PageError);
  });

  test("publish multipart, a zip and raw HTML; list; refuse foreign deletes", async () => {
    const { store } = setup();
    const config = { ...loadConfig("/d", 8700, { SPACE_PAGES_DOMAIN: "example.test", SPACE_PAGES_PUBLIC_SCHEME: "https" }), ...opts };
    const routes = apiRoutes({ store, config, chat: new Conversations({ store, config, space: null }) }) as Routes;

    const form = new FormData();
    form.append("file", new Blob(["<h1>x</h1>"]), "index.html");
    form.append("path", "site/index.html");
    form.append("file", new Blob(["b{}"]), "a.css");
    form.append("path", "site/a.css");
    const res = await routes["/api/pages/sites"]!.POST!(req("/api/pages/sites", { method: "POST", body: form, headers: { host: "127.0.0.1:8700" } }));
    expect(res.status).toBe(201);
    const { site } = (await res.json()) as { site: { name: string; url: string; files: number } };
    expect(site).toMatchObject({ name: "site", url: "https://site.example.test/", files: 2 });

    const zip = makeZip({ "index.html": "<p>zip</p>" });
    const z = await routes["/api/pages/sites/:name"]!.PUT!(req("/api/pages/sites/site", { method: "PUT", body: zip as Uint8Array<ArrayBuffer>, headers: { "content-type": "application/zip" } }, { name: "site" }));
    expect(((await z.json()) as { site: { current: number } }).site.current).toBe(2);

    const html = await routes["/api/pages/sites"]!.POST!(req("/api/pages/sites?filename=hello.html", { method: "POST", body: "<b>hi</b>", headers: { "content-type": "text/html" } }));
    expect(((await html.json()) as { site: { name: string } }).site.name).toBe("hello");

    const bad = await routes["/api/pages/sites"]!.POST!(req("/api/pages/sites", { method: "POST", body: "plain", headers: { "content-type": "text/plain" } }));
    expect(await bad.json()).toEqual({ ok: false, error: "bad_upload" });

    const evil = await routes["/api/pages/sites/:name"]!.DELETE!(req("/api/pages/sites/site", { method: "DELETE", headers: { origin: "https://site.example.test", host: "127.0.0.1:8700" } }, { name: "site" }));
    expect(evil.status).toBe(403);
    expect(store.get("site")).not.toBeNull();
  });

  test("hidden files and secrets are left out of a folder and of a zip, and named; .well-known stays", async () => {
    const { store } = setup();
    const config = loadConfig("/x/data", 8700, {});
    const routes = apiRoutes({ store, config, chat: new Conversations({ store, config, space: null }) }) as unknown as Routes;
    const files = {
      "site/index.html": "<h1>hi</h1>", "site/.env": "KEY=x", "site/.vscode/a.json": "{}", "site/.vscode/b.json": "{}", "site/keys/id_ed25519": "x", "site/keys/id_ed25519.pub": "x",
      "site/server.key": "-----BEGIN PRIVATE KEY-----\n", "site/talk.key": "slides", "site/.well-known/security.txt": "ok", "site/.well-known/.env": "x", "site/.DS_Store": "x",
    };
    const form = new FormData();
    for (const [path, text] of Object.entries(files)) {
      form.append("file", new File([text], path.split("/").at(-1)!));
      form.append("path", path);
    }
    for (const body of [form, makeZip(files)]) {
      const res = await routes["/api/pages/sites"]!.POST!(req("/api/pages/sites?filename=site", { method: "POST", body: body as BodyInit }));
      const r = (await res.json()) as { site: { name: string }; warnings: { code: string; text: string; paths?: string[] }[] };
      expect(Object.keys(store.files(r.site.name)!.files).sort()).toEqual([".well-known/security.txt", "index.html", "keys/id_ed25519.pub", "talk.key"]);
      expect(r.warnings).toEqual([{ code: "left_out", text: expect.stringContaining(".env, .vscode/, "), paths: [".env", ".vscode/", ".well-known/.env", "keys/id_ed25519", "server.key"] }]);
    }
    // One hidden file named by the person is the page itself.
    expect((await store.publish({ hint: "draft", uploads: [{ path: ".draft.html", bytes: enc("x") }] })).files).toBe(1);
  });

  test("a version published with hidden files before is served as it was, also after a hand edit", async () => {
    const { store } = setup();
    const board = (n: number) => enc(JSON.stringify({ title: `v${n}`, canvas: true, items: [] }));
    await store.publish({ name: "old", uploads: [{ path: "board.json", bytes: board(1) }, { path: "a.txt", bytes: enc("kept") }] });
    // As an older Space stored it.
    store.db.query("UPDATE pages_versions SET files = replace(files, 'a.txt', '.data/a.txt')").run();
    const serve = siteHandler(store, { domain: "" });
    expect(await (await serve(new Request("http://127.0.0.1/p/old/.data/a.txt"))).text()).toBe("kept");
    await store.edit("old", { file: "board.json", base: store.files("old")!.files["board.json"]!.sha, uploads: [{ path: "board.json", bytes: board(2) }] });
    expect(await (await serve(new Request("http://127.0.0.1/p/old/.data/a.txt"))).text()).toBe("kept");
  });

  test("a board changed by hand: saved over the version read, refused over another, only for a kind that can be edited", async () => {
    const { store } = setup();
    const config = { ...loadConfig("/d", 8700, {}), ...opts };
    const routes = apiRoutes({ store, config, chat: new Conversations({ store, config, space: null }) }) as Routes;
    const board = (title: string) => JSON.stringify({ title, canvas: true, items: [] });
    await store.publish({ name: "board", uploads: [{ path: "board.json", bytes: enc(board("One")) }] });
    await store.publish({ name: "plain", uploads: [{ path: "index.html", bytes: enc("x") }] });
    const save = (name: string, base: string, title: string) => {
      const f = new FormData();
      f.append("file", new Blob([board(title)]), "board.json");
      f.append("path", "board.json");
      f.append("base", base);
      return routes["/api/pages/sites/:name/edit"]!.POST!(req(`/api/pages/sites/${name}/edit`, { method: "POST", body: f }, { name }));
    };
    const base = store.files("board")!.files["board.json"]!.sha;
    const saved = await save("board", base, "Two");
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ ok: true, rev: store.files("board")!.files["board.json"]!.sha, site: { title: "Two", current: 2 } });
    const stale = await save("board", base, "Three");
    expect([stale.status, await stale.json()]).toEqual([409, { ok: false, error: "edit_conflict", detail: "board" }]);
    expect((await save("plain", base, "x")).status).toBe(400);
    // Published over it: the publisher hears that hand edits were there.
    const f = new FormData();
    f.append("file", new Blob([board("Four")]), "board.json");
    f.append("path", "board.json");
    const over = await routes["/api/pages/sites/:name"]!.PUT!(req("/api/pages/sites/Board", { method: "PUT", body: f }, { name: "Board" }));
    expect(((await over.json()) as { warnings: { code: string }[] }).warnings.map((w) => w.code)).toContain("edited_by_hand");
  });

  test("without the Space the page says so and a message is refused with a code", async () => {
    const { store } = setup();
    await store.publish({ name: "demo", uploads: [{ path: "index.html", bytes: enc("x") }] });
    const config = { ...loadConfig("/d", 8700, {}), ...opts };
    const routes = apiRoutes({ store, config, chat: new Conversations({ store, config, space: null }) }) as unknown as Record<string, ((r: Request) => Promise<Response>) | Routes[string]>;
    const cfg = await (routes["/api/pages/config"] as (r: Request) => Promise<Response>)(req("/api/pages/config"));
    expect(((await cfg.json()) as { space: boolean }).space).toBe(false);
    const r = await (routes["/api/pages/sites/:name/chat"] as Routes[string]).POST!(req("/api/pages/sites/demo/chat", { method: "POST", body: JSON.stringify({ text: "x" }) }, { name: "demo" }));
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ ok: false, error: "space_unavailable" });
  });

  test("export replaces a working copy, and refuses another folder that holds something", async () => {
    const home = mkdtempSync(join(tmpdir(), "pages-export-"));
    try {
      const { store } = setup();
      await store.publish({ name: "demo", uploads: [{ path: "index.html", bytes: enc("v1") }] });
      const config = loadConfig(join(home, "data"), 8700, {});
      const api = apiRoutes({ store, config, chat: new Conversations({ store, config, space: null }) }) as unknown as Routes;
      const send = async (body: object) => {
        const r = await api["/api/pages/sites/:name/export"]!.POST!(req("/api/pages/sites/demo/export", { method: "POST", body: JSON.stringify(body) }, { name: "demo" }));
        return { status: r.status, body: (await r.json()) as { error?: string; dir?: string } };
      };
      expect((await send({})).status).toBe(200);
      await Bun.write(join(config.workDir, "demo", "old.txt"), "x");
      expect((await send({})).status).toBe(200);
      expect(readdirSync(join(config.workDir, "demo"))).toEqual(["index.html"]);

      const mine = join(home, "documents");
      await Bun.write(join(mine, "thesis.txt"), "years of work");
      for (const to of [mine, join(mine, "thesis.txt"), config.workDir]) expect(await send({ to })).toMatchObject({ status: 409, body: { error: "folder_not_empty" } });
      expect(readFileSync(join(mine, "thesis.txt"), "utf8")).toBe("years of work");
      expect((await send({ to: join(mine, "demo") })).status).toBe(200);
      expect(readFileSync(join(mine, "demo", "index.html"), "utf8")).toBe("v1");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("the chat route passes a whole-page request on", async () => {
    const { store } = setup();
    await store.publish({ name: "demo", uploads: [{ path: "index.html", bytes: enc("x") }] });
    const config = { ...loadConfig("/d", 8700, {}), ...opts };
    const seen: unknown[] = [];
    const chat = new Conversations({ store, config, space: null });
    chat.send = async (_n, input) => {
      seen.push(input);
      return store.addMessage("demo", { text: "x", chips: [], base: 1 });
    };
    const routes = apiRoutes({ store, config, chat }) as Routes;
    await routes["/api/pages/sites/:name/chat"]!.POST!(req("/api/pages/sites/demo/chat", { method: "POST", body: JSON.stringify({ text: "x", page: true, thread: 3 }) }, { name: "demo" }));
    expect(seen[0]).toMatchObject({ text: "x", page: true, thread: 3 });
  });

  test("thread routes: list with the chat, resolve, delete", async () => {
    const { store } = setup();
    await store.publish({ name: "demo", uploads: [{ path: "index.html", bytes: enc("x") }] });
    const config = { ...loadConfig("/d", 8700, {}), ...opts };
    const routes = apiRoutes({ store, config, chat: new Conversations({ store, config, space: null }) }) as Routes;
    const th = store.addThread("demo", { kind: "element", path: "/", selector: "h1" });
    const get = await routes["/api/pages/sites/:name/chat"]!.GET!(req("/api/pages/sites/demo/chat", {}, { name: "demo" }));
    expect(((await get.json()) as { threads: { id: number }[] }).threads.map((x) => x.id)).toEqual([th.id]);
    const patch = (body: string) => routes["/api/pages/sites/:name/threads/:id"]!.PATCH!(req(`/api/pages/sites/demo/threads/${th.id}`, { method: "PATCH", body }, { name: "demo", id: String(th.id) }));
    expect(((await (await patch('{"resolved":true}')).json()) as { thread: { resolved: boolean } }).thread.resolved).toBe(true);
    expect((await patch('{"resolved":"yes"}')).status).toBe(400);
    const del = await routes["/api/pages/sites/:name/threads/:id"]!.DELETE!(req(`/api/pages/sites/demo/threads/${th.id}`, { method: "DELETE" }, { name: "demo", id: String(th.id) }));
    expect(del.status).toBe(200);
    expect(store.threads("demo")).toHaveLength(0);
    const again = await routes["/api/pages/sites/:name/threads/:id"]!.DELETE!(req(`/api/pages/sites/demo/threads/${th.id}`, { method: "DELETE" }, { name: "demo", id: String(th.id) }));
    expect(again.status).toBe(404);
  });

  test("publish records the origin the CLI sends", async () => {
    const { store } = setup();
    const config = { ...loadConfig("/d", 8700, {}), ...opts };
    const routes = apiRoutes({ store, config, chat: new Conversations({ store, config, space: null }) }) as Routes;
    const form = new FormData();
    form.append("file", new Blob(["<h1>x</h1>"]), "index.html");
    form.append("path", "index.html");
    form.append("name", "demo");
    form.append("origin", JSON.stringify({ claudeSession: "abcdef12-3456", cwd: "/w", source: "/w/index.html", junk: 1 }));
    await routes["/api/pages/sites"]!.POST!(req("/api/pages/sites", { method: "POST", body: form }));
    expect(store.versions("demo")[0]!.origin).toEqual({ claudeSession: "abcdef12-3456", cwd: "/w", source: "/w/index.html" });
  });

  test("preview: any version, sandboxed, overlay injected, root links rewritten", async () => {
    const { store } = setup();
    await store.publish({ name: "demo", uploads: [{ path: "index.html", bytes: enc("<body><h1>one</h1></body>") }] });
    await store.publish({ name: "demo", uploads: [{ path: "index.html", bytes: enc('<link href="/a.css"><body><h1>two</h1></body>') }, { path: "a.css", bytes: enc("h1{background:url('/b.png')}") }] });
    const fb = previewHandler(store);
    const get = (path: string, h: Record<string, string> = {}) => fb(new Request(`http://127.0.0.1:8700${path}`, { headers: { host: "127.0.0.1:8700", ...h } }));
    const v1 = await get("/pages/preview/demo@1/");
    expect(v1.headers.get("content-security-policy")).toBe(PREVIEW_CSP);
    const body = await v1.text();
    expect(body).toContain("<h1>one</h1>");
    expect(body).toContain('<script src="/pages/overlay.js"></script></body>');
    // The same address in a tab of its own, without the overlay: neither copy answers for the other.
    const asTab = (h: Record<string, string> = {}) => servePreview(store, new Request("http://127.0.0.1:8700/pages/preview/demo@1/", { headers: h }), { name: "demo", num: 1, rest: "/" }, { base: "/pages/preview/demo@1", tab: true });
    const tab = await asTab();
    expect(await tab.text()).not.toContain("overlay");
    const [framed, tabbed] = [v1.headers.get("etag")!, tab.headers.get("etag")!];
    expect((await get("/pages/preview/demo@1/", { "if-none-match": tabbed })).status).toBe(200);
    expect((await asTab({ "if-none-match": framed })).status).toBe(200);
    expect((await get("/pages/preview/demo@1/", { "if-none-match": framed })).status).toBe(304);
    expect((await asTab({ "if-none-match": tabbed })).status).toBe(304);
    expect((await get("/pages/preview/demo@1")).headers.get("location")).toBe("/pages/preview/demo@1/");
    expect((await get("/pages/preview/demo@9/")).status).toBe(404);
    expect(await (await get("/pages/preview/demo@2/")).text()).toContain('<link href="/pages/preview/demo@2/a.css">');
    expect(await (await get("/pages/preview/demo@2/a.css")).text()).toBe("h1{background:url('/pages/preview/demo@2/b.png')}");
    expect((await get("/pages/preview/demo@2/nothing.html")).status).toBe(404);
    expect((await fb(new Request("http://127.0.0.1:8700/pages/preview/demo@2/", { method: "POST" }))).status).toBe(404);
  });
});

describe("origin", () => {
  test("from the environment, only what is there", () => {
    expect(originFromEnv({ CODEX_THREAD_ID: "01a2111c-096b" }, "/w", "page")).toEqual({ cwd: "/w", source: resolvePath("/w", "page"), codexThread: "01a2111c-096b" });
    expect(originFromEnv({ CLAUDE_CODE_SESSION_ID: "c1d2e3f4-aa", SPACE_AGENT_ID: "notes/writer" }, "/w", "/abs/x.html")).toEqual({ cwd: "/w", source: resolvePath("/w", "/abs/x.html"), claudeSession: "c1d2e3f4-aa", spaceAgent: "notes/writer" });
  });
  test("cleaned: bad ids and unknown fields dropped", () => {
    expect(cleanOrigin('{"claudeSession":"../etc","codexThread":"good-thread-1","spaceAgent":"Bad Agent","x":1}')).toEqual({ codexThread: "good-thread-1" });
    expect(cleanOrigin("not json")).toBeNull();
    expect(cleanOrigin({})).toBeNull();
    expect(sessionsOf({ claudeSession: "aaaaaaaa", codexThread: "bbbbbbbb" })).toEqual(["bbbbbbbb", "aaaaaaaa"]);
  });
});

describe("prompt and events", () => {
  const chips = cleanChips([
    { kind: "element", path: "/", selector: "main > h1", tag: "h1", html: "<h1>Weekly</h1>", text: "Weekly" },
    { kind: "text", path: "/about.html", selector: "p", quote: "old words" },
  ]);
  test("chips are checked and described", () => {
    expect(() => cleanChips([{ kind: "page" }])).toThrow("bad_request");
    expect(() => cleanChips([{ kind: "text", selector: "p" }])).toThrow("bad_request");
    const d = describeChips(chips);
    expect(d).toContain("1. Element `main > h1`:");
    expect(d).toContain("<h1>Weekly</h1>");
    expect(d).toContain('2. Selected text on /about.html, inside `p`:');
  });
  test("messages name the page, the selection and how to republish", () => {
    const page = { name: "weekly", version: 3, url: "http://127.0.0.1:9191/p/weekly/" };
    const c = continueMessage(page, "make it red", chips, { source: "/w/weekly.html", publish: "space pages publish" });
    expect(c).toContain('"weekly" (version 3');
    expect(c).toContain("from /w/weekly.html");
    expect(c).toContain("make it red");
    expect(c).toContain("--name weekly");
    expect(c).not.toContain("by hand");
    // Changed by hand since: the conversation is given the files as they are now.
    const byHand = continueMessage(page, "make it red", chips, { publish: "space pages publish", workDir: "/data/work/weekly" });
    expect(byHand).toContain("changed this page by hand");
    expect(byHand).toContain("/data/work/weekly");
    const e = editorMessage(page, "", chips, { workDir: "/data/work/weekly", publish: "space pages publish", first: true });
    expect(e).toContain("space pages publish /data/work/weekly --name weekly");
    expect(e).toContain("(no text: look at what they selected)");
  });
  test("run events", () => {
    expect(parseEvent('{"type":"system","subtype":"init","session_id":"s-123456789"}')).toEqual({ session: "s-123456789" });
    expect(parseEvent('{"type":"assistant","message":{"content":[{"type":"text","text":"Done."},{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"bun cli.ts publish"}}]}}'))
      .toEqual({ text: "Done.", step: "Bash bun cli.ts publish", stepId: "t1" });
    expect(parseEvent('{"type":"result","is_error":true,"result":"boom"}')).toEqual({ error: "boom" });
    expect(parseEvent('{"type":"error","error":"stopped","status":"stopped"}')).toEqual({ error: "stopped", status: "stopped" });
    expect(parseEvent('{"type":"done"}')).toEqual({ done: true });
    expect(parseEvent("nope")).toEqual({});
  });
  test("server-sent events are split into data lines with their sequence", async () => {
    const body = new Response("id: 1\ndata: a\n\n: keepalive\n\nid: 2\ndata: b\n\ndata: c\n\n").body!;
    const out: unknown[] = [];
    for await (const e of sseEvents(body)) out.push(e);
    expect(out).toEqual([{ seq: 1, data: "a" }, { seq: 2, data: "b" }, { seq: null, data: "c" }]);
  });
});

/** A Space with scripted agents, sessions and runs. */
function fakeSpace(opts: { sessions: Record<string, string[]>; refuse?: string[]; busy?: boolean; onChat?: (a: AgentRef, b: ChatStart) => Promise<void> | void; sid?: string }) {
  const calls: { agent: string; body: ChatStart }[] = [];
  let n = 0;
  const lines = (sid: string) => [
    `{"type":"system","subtype":"init","session_id":"${sid}"}`,
    '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Edit","input":{"file_path":"index.html"}}]}}',
    '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Edit","input":{"file_path":"index.html"}}]}}',
    '{"type":"assistant","message":{"content":[{"type":"text","text":"Changed the title."}]}}',
    '{"type":"result","session_id":"' + sid + '","is_error":false}',
    '{"type":"done"}',
  ];
  async function* events(sid: string, before: () => Promise<void>) {
    let seq = 0;
    for (const data of lines(sid)) {
      if (seq === 1) await before();
      yield { seq: ++seq, data };
    }
  }
  const space: Space = {
    async agents() {
      return Object.keys(opts.sessions).map((id) => ({ id, app: id.split("/")[0]!, name: id.split("/")[1]! }));
    },
    async sessions(a) {
      const id = `${a.app}/${a.agent}`;
      if (opts.refuse?.includes(id)) throw new SpaceError(403, "an app may reach only its own agents");
      return (opts.sessions[id] ?? []).map((sid) => ({ sid, title: "", ts: 0 }));
    },
    async chat(a, body): Promise<RunStream> {
      const id = `${a.app}/${a.agent}`;
      calls.push({ agent: id, body });
      if (opts.busy) throw new SpaceError(409, "this conversation already has a turn running");
      const sid = body.sessionId ?? opts.sid ?? `new-session-${++n}`;
      return { runId: `run-${calls.length}`, events: events(sid, async () => { await opts.onChat?.(a, body); }) };
    },
    async attach() {
      throw new SpaceError(404, "unknown run");
    },
    async stop() {},
  };
  return { space, calls };
}

describe("conversation", () => {
  async function world(space: Space) {
    const { store } = setup();
    const work = mkdtempSync(join(tmpdir(), "wpages-work-"));
    const config: Config = { ...loadConfig("/d", 8700, {}), ...opts, workDir: work };
    const chat = new Conversations({ store, config, space, retryMs: 1 });
    const settle = () => Promise.all([...chat.pending]);
    return { store, chat, config, work, settle };
  }
  const html = (s: string) => [{ path: "index.html", bytes: enc(s) }];

  test("a message goes into the conversation that published the page, and its republish is noted", async () => {
    let w!: Awaited<ReturnType<typeof world>>;
    const { space, calls } = fakeSpace({
      sessions: { "notes/writer": ["sess-writer-01"], "space/page-editor": [] },
      // The agent republishes while it runs.
      onChat: async () => { await w.store.publish({ name: "demo", uploads: html("<h1>new</h1>"), origin: { claudeSession: "sess-writer-01" } }); },
    });
    w = await world(space);
    await w.store.publish({ name: "demo", uploads: html("<h1>old</h1>"), origin: { claudeSession: "sess-writer-01", source: "/w/demo.html" } });
    const seen: string[] = [];
    w.chat.subscribe("demo", (ev) => seen.push(ev.type));
    expect(w.chat.describe("demo")).toEqual({ mode: "continue", agent: null, session: "sess-writer-01" });
    const m = await w.chat.send("demo", { text: "bigger title", chips: [{ kind: "element", path: "/", selector: "h1", html: "<h1>old</h1>" }] });
    expect(m).toMatchObject({ status: "running", mode: "continued", agent: "notes/writer" });
    await w.settle();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.agent).toBe("notes/writer");
    expect(calls[0]!.body.sessionId).toBe("sess-writer-01");
    expect(calls[0]!.body.message).toContain("bigger title");
    expect(calls[0]!.body.message).toContain("from /w/demo.html");
    const done = w.store.message(m.id)!;
    expect(done).toMatchObject({ status: "done", version: 2, reply: "Changed the title.", steps: ["Edit index.html"] });
    expect(w.store.binding("demo")).toMatchObject({ agent: "notes/writer", session: "sess-writer-01" });
    expect(seen).toContain("site");
    expect(seen).toContain("message");
  });

  test("a message stopped while its turn is being started stops that turn", async () => {
    const { space } = fakeSpace({ sessions: { "space/page-editor": [] } });
    const stopped: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const start = space.chat;
    space.chat = async (a, b) => (await gate, start(a, b));
    space.stop = async (_a, run) => void stopped.push(run);
    const w = await world(space);
    await w.store.publish({ name: "demo", uploads: html("<p>a</p>") });
    const sending = w.chat.send("demo", { text: "go", chips: [] });
    while (!w.store.messages("demo", 1).length) await Bun.sleep(1);
    expect((await w.chat.stop("demo"))?.status).toBe("stopped");
    release();
    expect((await sending).status).toBe("stopped");
    await w.settle();
    expect(stopped).toEqual(["run-1"]);
  });

  test("a long turn survives any number of dropped streams while each brings something; four that bring nothing end it", async () => {
    for (const total of [9, 3]) {
      const { space } = fakeSpace({ sessions: { "space/page-editor": [] } });
      let tries = 0;
      // One event a stream, then it breaks; after `total` events the streams are empty, or the run ends.
      const from = async function* (last: number) {
        if (last >= total) {
          tries++;
          if (total === 9) yield { seq: last + 1, data: '{"type":"done"}' };
          return;
        }
        yield { seq: last + 1, data: `{"type":"assistant","message":{"content":[{"type":"text","text":"part ${last + 1}"}]}}` };
        throw new Error("dropped");
      };
      space.chat = async () => ({ runId: "run-1", events: from(0) });
      space.attach = async (_a, runId, last) => ({ runId, events: from(last) });
      const w = await world(space);
      await w.store.publish({ name: "demo", uploads: html("<p>a</p>") });
      const m = await w.chat.send("demo", { text: "go", chips: [] });
      await w.settle();
      const end = w.store.message(m.id)!;
      expect(end.reply).toContain(`part ${total}`);
      expect(end.status).toBe(total === 9 ? "done" : "failed");
      if (total === 3) expect(tries).toBe(3);
    }
  });

  test("no origin: a new editor conversation on exported files, then the second message continues it", async () => {
    const { space, calls } = fakeSpace({ sessions: { "space/page-editor": [] }, sid: "editor-sess-1" });
    const w = await world(space);
    await w.store.publish({ name: "demo", uploads: [{ path: "index.html", bytes: enc("<p>a</p>") }, { path: "css/s.css", bytes: enc("p{}") }] });
    expect(w.chat.describe("demo").mode).toBe("new");
    const first = await w.chat.send("demo", { text: "red", chips: [] });
    await w.settle();
    expect(calls[0]).toMatchObject({ agent: "space/page-editor" });
    expect(calls[0]!.body.sessionId).toBeUndefined();
    const [copy] = readdirSync(w.work);
    expect(copy).toStartWith(`demo@${first.id}-`);
    expect(calls[0]!.body.message).toContain(`${join(w.work, copy!)} --name demo`);
    expect(readFileSync(join(w.work, copy!, "css", "s.css"), "utf8")).toBe("p{}");
    expect(w.store.message(first.id)).toMatchObject({ status: "done", mode: "new", session: "editor-sess-1" });
    expect(w.store.binding("demo")).toMatchObject({ agent: "space/page-editor", session: "editor-sess-1" });
    // The second message continues the editor's conversation.
    (space as { sessions: Space["sessions"] }).sessions = async () => [{ sid: "editor-sess-1", title: "", ts: 0 }];
    await w.chat.send("demo", { text: "now blue", chips: [] });
    await w.settle();
    expect(calls[1]).toMatchObject({ agent: "space/page-editor" });
    expect(calls[1]!.body.sessionId).toBe("editor-sess-1");
    expect(calls[1]!.body.message).toContain("exported again");
    rmSync(w.work, { recursive: true, force: true });
  });

  test("a conversation this app may not reach falls back to a new one", async () => {
    const { space, calls } = fakeSpace({ sessions: { "space/assistant": ["sess-asst-001"], "space/page-editor": [] }, refuse: ["space/assistant"] });
    const w = await world(space);
    await w.store.publish({ name: "demo", uploads: html("x"), origin: { codexThread: "sess-asst-001" } });
    expect(await findOwner(space, ["sess-asst-001"])).toBeNull();
    const m = await w.chat.send("demo", { text: "x", chips: [] });
    await w.settle();
    expect(calls.map((c) => c.agent)).toEqual(["space/page-editor"]);
    expect(w.store.message(m.id)!.status).toBe("done");
  });

  test("a busy conversation is reported, not replaced", async () => {
    const { space, calls } = fakeSpace({ sessions: { "notes/writer": ["sess-writer-01"] }, busy: true });
    const w = await world(space);
    await w.store.publish({ name: "demo", uploads: html("x"), origin: { claudeSession: "sess-writer-01" } });
    const m = await w.chat.send("demo", { text: "x", chips: [] });
    expect(m).toMatchObject({ status: "failed", error: "conversation_busy" });
    expect(calls).toHaveLength(1);
  });

  describe("the files in the work directory", () => {
    const board = (text: string) => [{ path: "board.json", bytes: enc(JSON.stringify({ title: "Plan", canvas: true, items: [{ id: "a", type: "note", text, x: 0, y: 0, w: 100, h: 100 }] })) }];
    /** A page its conversation made in work/<name>/, with work of the agent there that is not published. */
    async function unpublished(space: Space, name: string, agent: string, uploads: { path: string; bytes: Uint8Array }[]) {
      const w = await world(space);
      const dir = join(w.work, name);
      await w.store.publish({ name, uploads, origin: { claudeSession: "sess-writer-01", spaceAgent: agent, source: dir } });
      await Bun.write(join(dir, uploads[0]!.path), "half done");
      await Bun.write(join(dir, "notes.md"), "research");
      const kept = () => [readFileSync(join(dir, uploads[0]!.path), "utf8"), readFileSync(join(dir, "notes.md"), "utf8")];
      const copies = () => readdirSync(w.work).filter((d) => d !== name).sort();
      return { ...w, kept, copies };
    }
    /** Changed by hand in the viewer, so the conversation is given the files. */
    const byHand = (store: Store) => store.edit("plan", { file: "board.json", base: store.files("plan")!.files["board.json"]!.sha, uploads: board("hand") });

    for (const busy of [true, false]) {
      const how = busy ? "refused" : "taken";
      test(`a comment ${how} by the conversation that made the page leaves its folder alone`, async () => {
        const { space, calls } = fakeSpace({ sessions: { "notes/writer": ["sess-writer-01"] }, busy });
        const w = await unpublished(space, "plan", "notes/writer", board("one"));
        await byHand(w.store);
        const m = await w.chat.send("plan", { text: "blue", chips: [] });
        await w.settle();
        expect(w.store.message(m.id)).toMatchObject(busy ? { status: "failed", error: "conversation_busy" } : { status: "done", mode: "continued" });
        expect(w.kept()).toEqual(["half done", "research"]);
        expect(w.copies()).toHaveLength(busy ? 0 : 1);
        if (busy) return;
        const copy = join(w.work, w.copies()[0]!);
        expect(calls[0]!.body.message).toContain(copy);
        expect(readFileSync(join(copy, "board.json"), "utf8")).toContain("hand");
      });

      test(`a comment ${how} by the editor's own conversation leaves its folder alone`, async () => {
        const { space, calls } = fakeSpace({ sessions: { "space/page-editor": ["sess-writer-01"] }, busy });
        const w = await unpublished(space, "demo", "space/page-editor", html("one"));
        await w.chat.send("demo", { text: "blue", chips: [] });
        await w.settle();
        expect(calls[0]!.body.sessionId).toBe("sess-writer-01");
        expect(w.kept()).toEqual(["half done", "research"]);
        expect(w.copies()).toHaveLength(busy ? 0 : 1);
      });

      test(`a comment ${how} by a new conversation leaves the page's folder alone`, async () => {
        const { space, calls } = fakeSpace({ sessions: { "space/page-editor": [] }, busy });
        const w = await unpublished(space, "demo", "notes/writer", html("one"));
        // The conversation that made the page cannot be continued.
        const chat = space.chat;
        space.chat = async (a, body) => {
          if (a.app === "notes") throw new SpaceError(404, "no such agent");
          return chat(a, body);
        };
        await w.chat.send("demo", { text: "blue", chips: [] });
        await w.settle();
        expect(calls.map((c) => c.agent)).toEqual(["space/page-editor"]);
        expect(w.kept()).toEqual(["half done", "research"]);
        expect(w.copies()).toHaveLength(busy ? 0 : 1);
      });
    }

    test("a turn that starts while the comment is on its way loses nothing it writes", async () => {
      const { space } = fakeSpace({ sessions: { "space/page-editor": ["sess-writer-01"] }, busy: true });
      const w = await unpublished(space, "demo", "space/page-editor", html("one"));
      const chat = space.chat;
      // Free when the comment was sent; another turn is there first, and writes, before this one is refused.
      space.chat = async (a, body) => {
        await Bun.write(join(w.work, "demo", "notes.md"), "written meanwhile");
        return chat(a, body);
      };
      expect(await w.chat.send("demo", { text: "blue", chips: [] })).toMatchObject({ error: "conversation_busy" });
      expect(w.kept()).toEqual(["half done", "written meanwhile"]);
    });

    test("earlier copies go when the conversation has a newer one, but not with unpublished work in them, nor another conversation's", async () => {
      const { space, calls } = fakeSpace({ sessions: { "space/page-editor": ["editor-sess-1"] }, sid: "editor-sess-1" });
      const w = await world(space);
      await w.store.publish({ name: "demo", uploads: html("one") });
      const copy = (id: number) => readdirSync(w.work).find((d) => d.startsWith(`demo@${id}-`));
      const say = async (text: string) => {
        const m = await w.chat.send("demo", { text, chips: [] });
        await w.settle();
        return m.id;
      };
      const [a, b] = [await say("a"), await say("b")];
      expect([copy(a), copy(b)]).toEqual([undefined, expect.any(String)]);
      await Bun.write(join(w.work, copy(b)!, "index.html"), "half done");
      const c = await say("c");
      expect(readFileSync(join(w.work, copy(b)!, "index.html"), "utf8")).toBe("half done");
      // Published since: b's folder holds nothing more than version 2, but c's belongs to another conversation now.
      await w.store.publish({ name: "demo", uploads: html("half done") });
      w.store.patchMessage(c, { session: "editor-sess-2" });
      const d = await say("d");
      expect([copy(b), copy(c), copy(d)]).toEqual([undefined, expect.any(String), expect.any(String)]);
      expect(calls.at(-1)!.body.message).toContain(copy(d)!);
      // The folder the page was last published from is the conversation's source.
      await w.store.publish({ name: "demo", uploads: html("half done"), origin: { claudeSession: "editor-sess-1", source: join(w.work, copy(d)!) } });
      const e = await say("e");
      expect([copy(d), copy(e)]).toEqual([expect.any(String), expect.any(String)]);
    });

    test("deleting the page removes its comments' folders, but names and keeps what was never published or is worked in", async () => {
      const { space } = fakeSpace({ sessions: { "space/page-editor": [] }, sid: "editor-sess-1" });
      const w = await world(space);
      for (const name of ["demo", "demo-2"]) await w.store.publish({ name, uploads: html("one") });
      const say = async (name: string) => {
        const m = await w.chat.send(name, { text: "x", chips: [] });
        await w.settle();
        return { id: m.id, dir: join(w.work, readdirSync(w.work).find((d) => d.startsWith(`${name}@${m.id}-`))!) };
      };
      const [same, changed, other] = [await say("demo"), await say("demo"), await say("demo-2")];
      await Bun.write(join(changed.dir, "index.html"), "never published");
      await Bun.write(join(w.work, "demo", "index.html"), "the source");
      const running = await say("demo");
      w.store.db.query("UPDATE pages_messages SET status = 'running' WHERE id = ?").run(running.id);
      const routes = apiRoutes({ store: w.store, config: w.config, chat: w.chat }) as unknown as Routes;
      const remove = async (name: string) => (await routes["/api/pages/sites/:name"]!.DELETE!(req(`/api/pages/sites/${name}`, { method: "DELETE" }, { name }))).json();
      expect(await remove("demo")).toEqual({ ok: true, kept: [changed.dir, running.dir] });
      expect(same.dir).not.toBe(changed.dir);
      expect(readdirSync(w.work).map((d) => join(w.work, d)).sort()).toEqual([join(w.work, "demo"), changed.dir, running.dir, other.dir].sort());
      expect(await remove("demo-2")).toEqual({ ok: true, kept: [] });
      expect(await remove("demo-2")).toMatchObject({ error: "not_found" });
      rmSync(w.work, { recursive: true, force: true });
    });
  });

  test("threads: a message with selections opens one, a follow-up carries its element, resolve and delete", async () => {
    const { space, calls } = fakeSpace({ sessions: { "space/page-editor": [] }, sid: "editor-sess-1" });
    const w = await world(space);
    await w.store.publish({ name: "demo", uploads: html("<h1>a</h1><p>b</p>") });
    const seen: string[] = [];
    w.chat.subscribe("demo", (ev) => seen.push(ev.type));
    const h1 = { kind: "element" as const, path: "/", selector: "body > h1", tag: "h1", text: "a" };
    const p = { kind: "element" as const, path: "/", selector: "body > p", tag: "p", text: "b" };
    const first = await w.chat.send("demo", { text: "red", chips: [h1, p] });
    await w.settle();
    expect(first.thread).not.toBeNull();
    const th = w.store.thread(first.thread!)!;
    expect(th).toMatchObject({ site: "demo", resolved: false, anchor: { selector: "body > h1" } });
    expect(seen).toContain("thread");
    // A message without an element opens a thread about the whole page.
    const page = await w.chat.send("demo", { text: "whole page", chips: [] });
    await w.settle();
    expect(w.store.thread(page.thread!)!.anchor.kind).toBe("page");
    expect(w.store.threads("demo")).toHaveLength(2);
    // A follow-up in the thread carries its element first, into the same conversation.
    (space as { sessions: Space["sessions"] }).sessions = async () => [{ sid: "editor-sess-1", title: "", ts: 0 }];
    w.chat.resolve("demo", th.id, true);
    const follow = await w.chat.send("demo", { text: "darker", chips: [], thread: th.id });
    await w.settle();
    expect(follow.thread).toBe(th.id);
    expect(follow.chips.map((c) => c.selector)).toEqual(["body > h1"]);
    expect(calls.at(-1)!.body.sessionId).toBe("editor-sess-1");
    expect(calls.at(-1)!.body.message).toContain("body > h1");
    expect(calls.at(-1)!.body.message).not.toContain("was picked on version");
    // On another version the selector may name another element: the agent is told.
    await w.store.publish({ name: "demo", uploads: html("<h1>new</h1><h1>a</h1>") });
    await w.chat.send("demo", { text: "still", chips: [], thread: th.id });
    await w.settle();
    expect(calls.at(-1)!.body.message).toContain("1 was picked on version 1");
    // Writing in a resolved thread reopens it.
    expect(w.store.thread(th.id)!.resolved).toBe(false);
    expect(w.chat.resolve("demo", th.id, true)).toMatchObject({ resolved: true });
    expect(() => w.chat.resolve("other", th.id, false)).toThrow("not_found");
    await expect(w.chat.send("demo", { text: "x", chips: [], thread: 999 })).rejects.toThrow("not_found");
    w.chat.deleteThread("demo", th.id);
    expect(w.store.thread(th.id)).toBeNull();
    expect(w.store.messages("demo").map((m) => m.text)).toEqual(["whole page"]);
    expect(seen).toContain("thread-gone");
  });

  test("anchors keep the clicked point; a whole-page thread has no element", async () => {
    const { space, calls } = fakeSpace({ sessions: { "space/page-editor": [] }, sid: "editor-sess-1" });
    const w = await world(space);
    await w.store.publish({ name: "demo", uploads: html("<h1>a</h1>") });
    const m = await w.chat.send("demo", { text: "x", chips: [{ kind: "element", path: "/", selector: "h1", x: 0.25, y: 1.7 }] });
    await w.settle();
    expect(w.store.thread(m.thread!)!.anchor).toMatchObject({ x: 0.25, y: 1 });
    expect(cleanChips([{ kind: "element", path: "/", selector: "p", x: 0.5 }])[0]).not.toHaveProperty("x");
    await expect(w.chat.send("demo", { text: " ", chips: [], page: true })).rejects.toThrow("message_empty");
    const p = await w.chat.send("demo", { text: "darker theme", chips: [], page: true });
    await w.settle();
    const th = w.store.thread(p.thread!)!;
    expect(th.anchor.kind).toBe("page");
    expect(p.chips).toEqual([]);
    (space as { sessions: Space["sessions"] }).sessions = async () => [{ sid: "editor-sess-1", title: "", ts: 0 }];
    const again = await w.chat.send("demo", { text: "more", chips: [], thread: th.id });
    await w.settle();
    expect(again.chips).toEqual([]);
    expect(calls.at(-1)!.body.sessionId).toBe("editor-sess-1");
  });

  test("a busy page opens no thread; a running thread cannot be deleted", async () => {
    const { space } = fakeSpace({ sessions: { "space/page-editor": [] } });
    const w = await world(space);
    await w.store.publish({ name: "demo", uploads: html("x") });
    const running = w.store.addMessage("demo", { text: "x", chips: [], base: 1 });
    await expect(w.chat.send("demo", { text: "y", chips: [{ kind: "element", path: "/", selector: "p" }] })).rejects.toThrow("busy");
    expect(w.store.threads("demo")).toHaveLength(0);
    w.store.finishMessage(running.id, "done");
    const t = w.store.addThread("demo", { kind: "element", path: "/", selector: "p" });
    w.store.addMessage("demo", { text: "z", chips: [], base: 1, thread: t.id });
    expect(() => w.store.deleteThread(t.id)).toThrow("busy");
  });

  test("an empty message is refused; a run lost in a restart is closed as interrupted", async () => {
    const { space } = fakeSpace({ sessions: {} });
    const w = await world(space);
    await w.store.publish({ name: "demo", uploads: html("x") });
    await expect(w.chat.send("demo", { text: "  ", chips: [] })).rejects.toThrow("message_empty");
    const m = w.store.addMessage("demo", { text: "x", chips: [], base: 1 });
    w.store.patchMessage(m.id, { agent: "space/page-editor", runId: "run-gone" });
    expect(w.chat.resume()).toBe(1);
    await w.settle();
    expect(w.store.message(m.id)).toMatchObject({ status: "failed", error: "interrupted" });
  });
});

test("rootLinks rewrites root-relative links only", () => {
  const p = "/preview/x@1";
  expect(rootLinks('<a href="/a">x</a><img src=/b.png><a href="//cdn.test/c"><a href="d">', p)).toBe('<a href="/preview/x@1/a">x</a><img src=/preview/x@1/b.png><a href="//cdn.test/c"><a href="d">');
  expect(rootLinks("div{background:url( '/i.png')}", p)).toBe("div{background:url( '/preview/x@1/i.png')}");
});

test("injectOverlay puts the script before </body>, or at the end", () => {
  expect(injectOverlay("<p>x</p></BODY>", "/o.js")).toBe('<p>x</p><script src="/o.js"></script></BODY>');
  const page = "<body><script>const t = `<body></body>`;</script>";
  expect(injectOverlay(`${page}</body></html>`, "/o.js")).toBe(`${page}<script src="/o.js"></script></body></html>`);
  expect(injectOverlay("<p>x</p>", "/o.js")).toBe('<p>x</p><script src="/o.js"></script>');
});

