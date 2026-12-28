import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTemp } from "../space/testing.ts";
import { Packed, buildPages } from "./bundle.ts";
import { createWebRoutes } from "./routes.ts";
import { filesIn } from "./shell/build-watch.ts";

/**
 * The server bundles the panel at runtime through the HTML import in routes.ts, with this Bun's
 * own CSS parser. A rule that parser rejects (channel math in an @supports condition once did)
 * fails the whole page with "500 Build Failed", and no other test bundles it; this one does.
 */
test("the panel page bundles: index.html with main.tsx and styles.css", async () => {
  const outdir = mkdtempSync(join(tmpdir(), "space-panel-bundle-"));
  try {
    const result = await Bun.build({ entrypoints: [join(import.meta.dir, "index.html")], outdir, target: "browser" });
    const logs = result.logs.map((l) => `${l.level}: ${l.message}${l.position ? ` (${l.position.file}:${l.position.line}:${l.position.column})` : ""}`).join("\n");
    if (!result.success) console.error(logs);
    expect(result.success, logs).toBe(true);
    expect(result.outputs.some((o) => o.path.endsWith(".css"))).toBe(true);
  } finally {
    await removeTemp(outdir);
  }
}, 60_000);

/**
 * W-Pages' view (docs/pages.md#the-page), the second HTML import in routes.ts: a path the bundler
 * cannot resolve serves an empty page. Built in a child `bun build`: under `bun test` (Bun 1.3.0)
 * Bun.build fails to resolve the kinds' relative imports that the Server and the CLI resolve.
 */
test("W-Pages' view bundles: pages/index.html with app.ts and styles.css", async () => {
  const outdir = mkdtempSync(join(tmpdir(), "space-pages-bundle-"));
  try {
    const p = Bun.spawnSync([process.execPath, "build", join(import.meta.dir, "pages", "index.html"), "--outdir", outdir], { stderr: "pipe", stdout: "pipe" });
    expect(p.exitCode, p.stderr.toString()).toBe(0);
    expect(new Bun.Glob("*.css").scanSync(outdir).next().done).toBe(false);
  } finally {
    await removeTemp(outdir);
  }
}, 60_000);

test("the Server's own build: the page names its files, each is sent in the smallest form a browser takes, and is asked for once", async () => {
  const built = await buildPages();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, routes: createWebRoutes(built), fetch: () => new Response("none", { status: 404 }) });
  const get = (path: string, headers: Record<string, string> = {}, method = "GET") => fetch(new URL(path, server.url), { method, headers: { "accept-encoding": "gzip, br", ...headers }, decompress: false });
  try {
    await built.panel.ready;
    const plain = await get("/", { "accept-encoding": "identity" });
    const html = await plain.text();
    expect(html).toContain('<div id="root">');
    const files = filesIn(html);
    expect(files.map((f) => f.split(".").pop()).sort()).toEqual(["css", "js"]);
    for (const path of ["/", "/next", "/classic", ...files]) {
      const whole = await (await get(path, { "accept-encoding": "identity" })).text();
      const br = await get(path);
      const gz = await get(path, { "accept-encoding": "gzip" });
      expect([br.headers.get("content-encoding"), gz.headers.get("content-encoding"), gz.headers.get("vary")]).toEqual(["br", "gzip", "Accept-Encoding"]);
      const unzipped = Bun.gunzipSync(new Uint8Array(await gz.arrayBuffer()));
      expect(new TextDecoder().decode(unzipped) === whole).toBe(true);
      expect((await (await fetch(new URL(path, server.url))).text()) === whole).toBe(true);
      expect(br.headers.get("cache-control")).toBe(files.includes(path) ? "public, max-age=31536000, immutable" : "no-cache");
      // Asked for again: nothing but the word that it is the same, whatever form it was had in.
      const etag = gz.headers.get("etag")!;
      const again = await get(path, { "if-none-match": etag });
      expect([again.status, again.headers.get("etag"), again.headers.get("vary"), await again.text()]).toEqual([304, etag, "Accept-Encoding", ""]);
      expect((await get(path, { "if-none-match": '"another"' })).status).toBe(200);
      const head = await get(path, {}, "HEAD");
      expect([head.status, head.headers.get("content-encoding"), await head.text()]).toEqual([200, "br", ""]);
      // A part of a packed file would be a part of nothing.
      expect((await get(path, { range: "bytes=0-9" })).status).toBe(200);
    }
    // What the first screen does not need is in files of its own, named by the script, and none waits for a stylesheet the page has not.
    const text = async (path: string) => (await get(path, { "accept-encoding": "identity" })).text();
    const [css, js] = [await text(files.find((f) => f.endsWith(".css"))!), await text(files.find((f) => f.endsWith(".js"))!)];
    const later = Object.keys(built.panel.files).filter((f) => /\.(js|css)$/.test(f) && !files.includes(f));
    expect([css.includes(".xterm-viewport"), js.includes("xterm-viewport"), later.some((f) => js.includes(f.slice(1)))]).toEqual([true, false, true]);
    for (const f of later) if (f.endsWith(".css")) expect(css).toContain((await text(f)).trim().slice(0, 200));
    expect((await get("/pages/")).status).toBe(200);
    expect((await get("/chunk-gone.js")).status).toBe(404);
  } finally {
    await server.stop(true);
  }
}, 60_000);

test("a file is sent gzipped until its smallest form is made", async () => {
  const file = new Packed(new TextEncoder().encode("words ".repeat(1000)), "text/css", "no-cache");
  const ask = () => file.answer(new Request("http://space.test/a.css", { headers: { "accept-encoding": "br, gzip" } })).headers.get("content-encoding");
  expect(ask()).toBe("gzip");
  await file.ready;
  expect(ask()).toBe("br");
});
