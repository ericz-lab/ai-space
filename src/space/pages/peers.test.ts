import { expect, test } from "bun:test";
import { PREVIEW_CSP } from "./api.ts";
import { BASE_HEADER, machinesHandler, type PagesPeers, peerPreview, peerPreviewHandler } from "./peers.ts";
import { OPEN_BASE, previewRoutes } from "./preview.ts";
import type { Store } from "./store.ts";
import { enc, memoryStore } from "./testing.ts";

// A hub and a peer in one process: the hub's client calls the peer's handler, as peers/serve.ts would.

async function demo(): Promise<Store> {
  const { store } = memoryStore();
  await store.publish({ name: "demo", uploads: [
    { path: "index.html", bytes: enc('<link href="/a.css"><body><h1>one</h1></body>') },
    { path: "a.css", bytes: enc("h1{background:url('/b.png')}") },
    { path: "a.mp4", bytes: enc("abcdef") },
    { path: "docs/index.html", bytes: enc("<body>docs</body>") },
  ] });
  return store;
}
const call = (h: unknown, path: string, headers: Record<string, string> = {}) => (h as (r: Request) => Promise<Response>)(new Request(`http://hub${path}`, { headers }));
/** Follows the owner's address to the signed one, as the frame does. */
async function opened(routes: ReturnType<typeof previewRoutes>, page: string) {
  const r = await call(routes["/pages/preview/*"], `/pages/preview/${page}`);
  expect(r.status).toBe(302);
  return r.headers.get("location")!;
}

function hub(store: Store, up?: (req: Request) => Response | Promise<Response>) {
  const peer = peerPreviewHandler(store);
  const sent: Request[] = [];
  const client = (state: "ok" | "down", pages?: boolean) => ({
    health: () => state, snapshot: { ...(pages ? { pages } : {}) },
    request: async (path: string, init: RequestInit) => {
      const req = new Request(`http://peer${path}`, init);
      sent.push(req);
      if (state === "down") throw new Error("offline");
      return up ? up(req) : (await (peer as (r: Request) => Promise<Response>)(req));
    },
  });
  const all: Record<string, ReturnType<typeof client>> = { box: client("ok", true), gone: client("down", true), older: client("ok") };
  const peers: PagesPeers = { names: () => Object.keys(all), get: (n) => all[n] };
  return { peers, sent, routes: previewRoutes({ store: memoryStore().store, peer: peerPreview(peers) }) };
}

test("a signed address opens that version and nothing else", async () => {
  const routes = previewRoutes({ store: await demo() });
  const at = await opened(routes, "demo@1/?x=1");
  expect(at).toMatch(/^\/pages\/open\/[0-9a-f]{32}\/demo@1\/\?x=1$/);
  const base = at.slice(0, at.indexOf("/?"));
  const page = await call(routes[`${OPEN_BASE}/*`], at);
  expect(page.headers.get("content-security-policy")).toBe(PREVIEW_CSP);
  const body = await page.text();
  expect(body).toContain(`<link href="${base}/a.css">`);
  expect(body).toContain("/pages/overlay.js");
  // A browser tab of its own shows the page as published.
  expect(await (await call(routes[`${OPEN_BASE}/*`], at, { "sec-fetch-dest": "document" })).text()).not.toContain("/pages/overlay.js");
  const open = routes[`${OPEN_BASE}/*`];
  expect((await call(open, at.replace("demo@1", "demo@2"))).status).toBe(404);
  expect((await call(open, at.replace("demo@1", "other@1"))).status).toBe(404);
  expect((await call(open, `/pages/open/${"0".repeat(32)}/demo@1/`)).status).toBe(404);
  expect((await call(open, "/pages/open/demo@1/")).status).toBe(404);
  // Another start of the Server signs with another key.
  expect((await call(previewRoutes({ store: await demo() })[`${OPEN_BASE}/*`], at)).status).toBe(404);
});

test("a page on another machine: its links stay on the hub, its redirects inside the page", async () => {
  const { routes, sent } = hub(await demo());
  const at = await opened(routes, "box/demo@1/");
  const base = at.slice(0, -1);
  expect(base).toMatch(/^\/pages\/open\/[0-9a-f]{32}\/box\/demo@1$/);
  const open = routes[`${OPEN_BASE}/*`];
  const page = await call(open, at, { cookie: "space_session=secret" });
  expect(page.headers.get("content-security-policy")).toBe(PREVIEW_CSP);
  expect(page.headers.get("x-content-type-options")).toBe("nosniff");
  expect(await page.text()).toContain(`<link href="${base}/a.css">`);
  expect(sent[0]!.headers.get("cookie")).toBeNull();
  expect(await (await call(open, `${base}/a.css`)).text()).toBe(`h1{background:url('${base}/b.png')}`);
  expect((await call(open, `${base}/docs`)).headers.get("location")).toBe(`${base}/docs/`);
  expect((await call(open, `${base}/nothing.html`)).status).toBe(404);
  // A video there is read in parts too.
  const part = await call(open, `${base}/a.mp4`, { range: "bytes=2-3" });
  expect([part.status, part.headers.get("content-range"), part.headers.get("content-length"), await part.text()]).toEqual([206, "bytes 2-3/6", "2", "cd"]);
});

test("what a peer answers is sandboxed here, and it cannot send the browser elsewhere", async () => {
  const store = await demo();
  const loose = hub(store, () => new Response("<script>1</script>", { headers: { "content-type": "text/html", "content-security-policy": "default-src *", "set-cookie": "a=b" } }));
  const r = await call(loose.routes[`${OPEN_BASE}/*`], await opened(loose.routes, "box/demo@1/"));
  expect(r.headers.get("content-security-policy")).toBe(PREVIEW_CSP);
  expect(r.headers.get("set-cookie")).toBeNull();
  for (const location of ["https://elsewhere.example/", "/api/space"]) {
    const away = hub(store, () => new Response(null, { status: 302, headers: { location } }));
    const answer = await call(away.routes[`${OPEN_BASE}/*`], await opened(away.routes, "box/demo@1/"));
    expect(answer.status).toBe(404);
    expect(answer.headers.get("location")).toBeNull();
  }
  const { routes } = hub(store);
  expect((await call(routes[`${OPEN_BASE}/*`], await opened(routes, "gone/demo@1/"))).status).toBe(502);
  expect((await call(routes[`${OPEN_BASE}/*`], await opened(routes, "nobody/demo@1/"))).status).toBe(404);
});

test("the peer writes only a hub's address of the version asked for into the page", async () => {
  const h = peerPreviewHandler(await demo());
  const ask = (base: string) => call(h, "/api/peer/pages/preview/demo@1/", { [BASE_HEADER]: base });
  const sig = "a".repeat(32);
  expect((await ask(`/pages/open/${sig}/box/demo@1`)).status).toBe(200);
  for (const bad of ["", "https://evil.example", `/pages/open/${sig}/box/demo@2`, `/pages/open/${sig}/box/demo@1"><script>`]) expect((await ask(bad)).status).toBe(400);
});

test("the machines say whether their pages can be asked for", async () => {
  const { peers } = hub(await demo());
  const list = async (p?: PagesPeers) => (await (await call(machinesHandler(p), "/api/pages/machines")).json() as { machines: unknown }).machines;
  expect(await list(peers)).toEqual([{ name: "box", state: "ok" }, { name: "gone", state: "offline" }, { name: "older", state: "old" }]);
  expect(await list()).toEqual([]);
});
