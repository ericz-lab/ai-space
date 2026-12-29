import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "bun";
import { type Fields, fieldsOrNull } from "../decode.ts";
import { terminalWebSocket } from "../terminal/api.ts";
import type { WsData } from "../terminal/service.ts";
import { createBrowserRoutes } from "./api.ts";
import { findChrome } from "./chrome.ts";
import { BrowserService, type TaskView } from "./service.ts";

/** The hand-over against a real Chrome and a site that asks for a code (docs/browser.md). */

const withChrome = findChrome(process.env) ? test : test.skip;
const html = (body: string) => new Response(`<!doctype html><title>Shop</title>${body}`, { headers: { "content-type": "text/html" } });
const field = "position:absolute;left:0;width:200px;height:40px";

let dir: string;
let site: Server<undefined>;
let space: Server<WsData>;
let service: BrowserService;
const asked: TaskView[] = [];

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "space-browser-"));
  site = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    if (new URL(req.url).pathname === "/login") {
      const ok = (await req.formData()).get("code") === "2468";
      return new Response(null, { status: 303, headers: { location: "/", ...(ok ? { "set-cookie": "sid=ok; Max-Age=3600; Path=/" } : {}) } });
    }
    if (req.headers.get("cookie")?.includes("sid=ok")) return html("<h1>Drafts</h1><button onclick=\"document.querySelector('h1').innerText='Saved'\">Save</button>");
    return html(`<form method=post action=/login><input name=code aria-label=Code style="${field};top:0"><input type=password aria-label=Password value=secret-value style="${field};top:50px"><button style="${field};top:100px">Sign in</button></form>`);
  } });
  service = new BrowserService({ env: { ...process.env, SPACE_BROWSER_ENABLED: "1" }, dataDir: dir, notify: async (t) => asked.push(t) });
  const routes = createBrowserRoutes({ service, person: (r) => !r.headers.get("authorization") });
  space = Bun.serve<WsData>({ port: 0, hostname: "127.0.0.1", routes: routes as never, fetch: () => new Response(null, { status: 404 }), websocket: terminalWebSocket });
});

afterAll(async () => {
  await service.stop();
  await space.stop(true);
  await site.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

const call = async (path: string, body: Fields = {}, headers: Record<string, string> = {}): Promise<{ status: number; body: Fields }> => {
  const r = await fetch(`${space.url}api/browser/tasks${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: r.status, body: fieldsOrNull(await r.json()) ?? {} };
};
const open = async () => String(fieldsOrNull((await call("", { name: "Save a draft", account: "shop", url: site.url.href })).body.task)?.id);

test("off, every task route is refused", async () => {
  const off = createBrowserRoutes({ service: new BrowserService({ env: {}, dataDir: "/nonexistent" }), person: () => true });
  const r = await off["/api/browser/tasks"]!.POST!(Object.assign(new Request("http://x/api/browser/tasks", { method: "POST" }), { params: {} }), space);
  expect(r?.status).toBe(404);
});

test("an account's name cannot leave its folder, and only web addresses open", async () => {
  expect((await call("", { name: "x", account: "../x", url: "https://example.com" })).status).toBe(400);
  expect((await call("", { name: "x", account: "x", url: "file:///etc/passwd" })).status).toBe(400);
});

withChrome("the person signs in, gives the page back, and the account stays signed in", async () => {
  const id = await open();
  const before = String((await call(`/${id}/act`, { do: "snapshot" })).body.text);
  expect(before).toContain('[1] textbox "Code"');
  expect(before).not.toContain("secret-value");

  await call(`/${id}/ask`, { reason: "Type the code" });
  expect(asked.at(-1)?.reason).toBe("Type the code");
  for (const what of ["snapshot", "screenshot"]) expect((await call(`/${id}/act`, { do: what })).status).toBe(409);
  expect((await call(`/${id}/view`, {}, { authorization: "Bearer operator" })).status).toBe(403);

  const ticket = String((await call(`/${id}/view`)).body.ticket);
  const socket = `${space.url.href.replace("http", "ws")}api/browser/ws?ticket=${ticket}`;
  const ws = new WebSocket(socket);
  ws.binaryType = "arraybuffer";
  let picture: (size: number[]) => void = () => {};
  let focus: (kind: unknown) => void = () => {};
  ws.onmessage = (e) => {
    if (typeof e.data === "string") {
      const m = fieldsOrNull(JSON.parse(e.data));
      if (m?.t === "focus") focus(m.kind);
      return;
    }
    const v = new DataView(e.data);
    picture([v.getUint16(0), v.getUint16(2)]);
    ws.send(JSON.stringify({ t: "drawn" }));
  };
  const say = (m: Fields) => ws.send(JSON.stringify(m));
  const tap = (y: number) => new Promise((r) => { focus = r; say({ t: "tap", x: 100, y }); });
  await new Promise((r) => { ws.onopen = r; });
  // Touches are in the size the viewer asked for, whatever pixels Chrome draws.
  expect(await new Promise<number[]>((r) => { picture = r; say({ t: "size", width: 375, height: 600, scale: 2 }); })).toEqual([375, 600]);
  expect(await tap(70)).toBe("password");
  expect(await tap(20)).toBe("text");
  say({ t: "text", text: "2468" });
  await tap(120);
  await Bun.sleep(500);
  say({ t: "done" });

  expect((await service.wait(id, 5000)).control).toBe("agent");
  expect(String((await call(`/${id}/act`, { do: "snapshot" })).body.text)).toContain("# Drafts");
  expect(String((await call(`/${id}/act`, { do: "click", ref: 1 })).body.text)).toContain("# Saved");
  // A used ticket opens nothing.
  expect((await fetch(socket.replace("ws", "http"))).status).toBe(401);

  await service.finish(id);
  const again = await open();
  expect(String((await call(`/${again}/act`, { do: "snapshot" })).body.text)).toContain("# Drafts");
}, 30_000);
