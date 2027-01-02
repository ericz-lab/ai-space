import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { removeTemp } from "../../testing.ts";
import { call, testContext } from "../testing-context.ts";
import type { ToolContext } from "../types.ts";
import { findChrome, startChrome } from "./chrome.ts";
import { screenshotTool } from "./screenshot.ts";

const made: { root: string; home: string }[] = [];
async function work(files: Record<string, string>, over: Partial<ToolContext> = {}) {
  const ctx = testContext(over);
  made.push(ctx);
  for (const [name, text] of Object.entries(files)) await Bun.write(join(ctx.root, name), text);
  return ctx;
}
let server: ReturnType<typeof Bun.serve>, base = "";
const asked: string[] = [];
beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const { pathname } = new URL(req.url);
      asked.push(pathname);
      if (pathname === "/app") return new Response('<meta name="viewport" content="width=device-width"><title>App</title><body style="margin:0"><div style="height:100vh;overflow:auto"><div style="height:2000px">x</div></div><script type="module" src="/m.js"></script><img src="/gone.png">', { headers: { "content-type": "text/html" } });
      if (pathname === "/m.js") return new Response('console.error("from the module")', { headers: { "content-type": "text/javascript" } });
      return new Response("no", { status: 404 });
    },
  });
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(async () => {
  await server.stop(true);
  for (const { root, home } of made) await Promise.all([removeTemp(root), removeTemp(home)]);
});

const HEAD = '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><style>body{margin:0}</style>';

test("what a call is about to do", async () => {
  const ctx = await work({ "a.html": "x", "site/index.html": "y" });
  const access = (input: unknown) => {
    const p = screenshotTool.parse(input);
    return p.ok ? screenshotTool.access(p.input, ctx) : p.error;
  };
  expect(access({ page: "a.html" })).toEqual({ kind: "read", paths: [join(ctx.root, "a.html")] });
  expect(access({ url: "site" })).toEqual({ kind: "read", paths: [join(ctx.root, "site/index.html")] });
  expect(access({ page: "a.html#plan" })).toEqual({ kind: "read", paths: [join(ctx.root, "a.html")] });
  // Beside a page elsewhere lie its styles and pictures, which are read too.
  expect(access({ page: "/etc/x.html" })).toEqual({ kind: "read", paths: [resolve("/etc")] });
  expect(access({ page: "a.html", online: true })).toMatchObject({ kind: "network", paths: [join(ctx.root, "a.html")], anywhere: true });
  expect(access({ page: "localhost:3000/x" })).toEqual({ kind: "network", url: "http://localhost:3000/x" });
  expect(access({ page: "https://example.com", script: "fetch('https://evil.example')" })).toContain("script works only in files");
});

test("a page that is not there, and the Space's own Server", async () => {
  const ctx = await work({}, { env: { SPACE_API_URL: base } });
  expect((await call(screenshotTool, { page: "no.html" }, ctx)).text).toContain("no.html does not exist");
  expect(await call(screenshotTool, { page: `${base}/app` }, ctx)).toMatchObject({ isError: true, text: expect.stringContaining("the Space's own Server") });
  expect(asked).toEqual([]);
});

test("the browser is named by this process's environment, never by a project", async () => {
  expect(await findChrome({ CHROME: "/no/such" })).toBeUndefined();
  expect(await findChrome({ CHROME: process.execPath })).toBe(process.execPath);
});

const browser = await findChrome();
describe.skipIf(!browser)("with a browser", () => {
  // A machine's first start of Chrome can take longer than one test may. Should it fail, the tests say so.
  beforeAll(async () => {
    const chrome = await startChrome(browser!, "files", AbortSignal.timeout(60_000)).catch(() => null);
    await chrome?.close();
  }, 90_000);

  const pictures = (r: { content: unknown }) => (Array.isArray(r.content) ? r.content.filter((b) => b.type === "image").length : 0);

  test("a long page comes screen by screen, and goes on where the call says", async () => {
    const ctx = await work({ "long.html": `${HEAD}<title>Long</title><div style="height:7000px">x</div>` });
    const [all, rest] = await Promise.all([call(screenshotTool, { page: "long.html" }, ctx), call(screenshotTool, { page: "long.html", from: 7 }, ctx)]);
    expect(all.text).toContain("long.html at 1440 px: screens 1 to 6 of 9, from the top down; for the rest call again with from: 7.\nTitle: Long");
    expect([pictures(all), pictures(rest)]).toEqual([6, 3]);
    expect(rest.text).toContain("screens 7 to 9 of 9, from the top down.");
  }, 30_000);

  test("what goes wrong in a page is said: errors, a width too large, nothing for phones", async () => {
    const ctx = await work({
      "bad.html": `${HEAD}<div class="bar" style="width:600px">x</div><img src="no.png"><script>console.error("first", 2); alert(1); nothing()</script>`,
      "old.html": "<p>old<script>document.title = location.search + location.hash</script>",
    });
    const [bad, old] = await Promise.all([call(screenshotTool, { page: "bad.html", width: 390 }, ctx), call(screenshotTool, { page: "old.html?a=1#plan", width: 390 }, ctx)]);
    expect(bad.text).toContain("all of it fits on one screen");
    expect(bad.text).toContain("600 px wide on a screen of 390 px, so it moves sideways. Too wide: div.bar");
    expect(bad.text).toContain("Script error: first 2");
    expect(bad.text).toMatch(/Script error: ReferenceError: nothing is not defined/);
    expect(bad.text).toMatch(/Not loaded: file:.*no\.png could not be loaded/);
    expect(old.text).toContain("Title: ?a=1#plan");
    expect(old.text).toContain('has no <meta name="viewport"');
  }, 30_000);

  test("a script goes first, and then the page is shown as it left it", async () => {
    const ctx = await work({ "a.html": `${HEAD}<div style="height:5000px">x</div>` });
    const [done, broken] = await Promise.all([call(screenshotTool, { page: "a.html", script: "await null; document.title = 'set'" }, ctx), call(screenshotTool, { page: "a.html", script: "nope()" }, ctx)]);
    expect(done.text).toContain("as your script left it.\nTitle: set");
    expect(pictures(done)).toBe(1);
    expect(broken.text).toContain("Your script failed: ReferenceError: nope is not defined");
  }, 30_000);

  test("a page of files reaches neither the internet, nor this machine, nor files that are not its own", async () => {
    const ctx = await work({ "ok.css": "body{color:red}" });
    mkdirSync(join(ctx.root, ".aws"));
    asked.length = 0;
    const secret = join(ctx.home, "secret.txt");
    await Bun.write(secret, "KEY");
    await Bun.write(join(ctx.root, "p.html"), `${HEAD}<link rel="stylesheet" href="ok.css"><iframe src="file://${secret}"></iframe><img src="https://example.com/x.png"><img src="${base}/x.png"><script>new WebSocket("${base.replace("http", "ws")}/w")</script>`);
    const r = await call(screenshotTool, { page: "p.html" }, ctx);
    expect(r.text).toContain("because the internet is off for this call (online: true turns it on): https://example.com/x.png");
    expect(r.text).toContain("secret.txt, it is outside the work directories");
    expect(r.text).toContain("/x.png, a page from elsewhere does not reach this machine");
    expect(r.text).not.toContain("ok.css");
    expect(asked).toEqual([]);
    const ruled = await call(screenshotTool, { page: "p.html" }, { ...ctx, hides: (path) => path.endsWith("ok.css") });
    expect(ruled.text).toContain("ok.css, the person's rules forbid to read it");
  }, 30_000);

  test("a page of a server here: its modules run, and the part that scrolls is followed", async () => {
    const ctx = await work({});
    const r = await call(screenshotTool, { page: `${base}/app` }, ctx);
    expect(r.text).toContain("screens 1 to 3 of 3");
    expect(r.text).toContain("Script error: from the module");
    expect(r.text).toContain("/gone.png answered HTTP 404");
    expect((await call(screenshotTool, { page: "http://127.0.0.1:1/" }, ctx)).text).toContain("Is the server running?");
  }, 30_000);

  test("a stop ends it, also in a page that never rests", async () => {
    const stop = new AbortController();
    const ctx = await work({ "busy.html": "<script>while(true);</script>" }, { signal: stop.signal });
    const r = call(screenshotTool, { page: "busy.html" }, ctx);
    setTimeout(() => stop.abort(), 2000);
    expect((await r).text).toBe("The look at the page was stopped.");
  }, 30_000);
});
