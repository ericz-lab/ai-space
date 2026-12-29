import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import type { Server } from "bun";
import { type Fields, fieldsOrNull } from "../decode.ts";
import { terminalWebSocket } from "../terminal/api.ts";
import type { WsData } from "../terminal/service.ts";
import { createBrowserRoutes } from "./api.ts";
import { BrowserService, type TaskView } from "./service.ts";

/** The hand-over, through the real script and sockets, with a stand-in for ego (testing-ego.ts). */

// The stand-in starts by its first line, which Windows does not read.
const withEgo = process.platform === "win32" ? test.skip : test;
let space: Server<WsData>;
let service: BrowserService;
const asked: TaskView[] = [];

beforeAll(() => {
  service = new BrowserService({ env: { ...process.env, SPACE_BROWSER_ENABLED: "1", SPACE_BROWSER_EGO: join(import.meta.dir, "testing-ego.ts") }, notify: async (t) => asked.push(t) });
  const routes = createBrowserRoutes({ service, person: (r) => !r.headers.get("authorization") });
  space = Bun.serve<WsData>({ port: 0, hostname: "127.0.0.1", routes: routes as never, fetch: () => new Response(null, { status: 404 }), websocket: terminalWebSocket });
});

afterAll(async () => {
  await service.stop();
  await space.stop(true);
});

const call = async (path: string, body: Fields = {}, headers: Record<string, string> = {}): Promise<{ status: number; body: Fields }> => {
  const r = await fetch(`${space.url}api/browser/tasks${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: r.status, body: fieldsOrNull(await r.json()) ?? {} };
};

test("off, every task route is refused; on without ego, it says so", async () => {
  const post = (env: Record<string, string>) => createBrowserRoutes({ service: new BrowserService({ env }), person: () => true })["/api/browser/tasks"]!.POST!(
    Object.assign(new Request("http://x/api/browser/tasks", { method: "POST", body: JSON.stringify({ name: "x", url: "https://example.com" }) }), { params: {} }), space);
  expect((await post({}))?.status).toBe(404);
  expect((await post({ SPACE_BROWSER_ENABLED: "1", SPACE_BROWSER_EGO: "/nonexistent" }))?.status).toBe(503);
});

withEgo("only web addresses and profiles ego has are opened, and a page that fails leaves no task", async () => {
  expect((await call("", { name: "x", url: "file:///etc/passwd" })).status).toBe(400);
  expect((await call("", { name: "x", url: "https://example.com", account: "nobody" })).status).toBe(400);
  expect((await call("", { name: "x", url: "https://refused.example" })).status).toBe(502);
  expect(await service.list()).toEqual([]);
});

withEgo("the person signs in and gives the page back; meanwhile the agent gets nothing of it", async () => {
  const opened = await call("", { name: "Save a draft", account: "shop", url: "https://shop.example/" });
  const id = String(fieldsOrNull(opened.body.task)?.id);
  expect(String((await call(`/${id}/act`, { do: "snapshot" })).body.text)).not.toContain("secret-value");

  await call(`/${id}/ask`, { reason: "Type the code" });
  expect(asked.at(-1)?.reason).toBe("Type the code");
  for (const what of ["snapshot", "screenshot"]) expect((await call(`/${id}/act`, { do: what })).status).toBe(409);
  expect((await call(`/${id}/view`, {}, { authorization: "Bearer operator" })).status).toBe(403);

  const ticket = String((await call(`/${id}/view`)).body.ticket);
  const socket = `${space.url.href.replace("http", "ws")}api/browser/ws?ticket=${ticket}`;
  const ws = new WebSocket(socket);
  ws.binaryType = "arraybuffer";
  let picture: (size: number[]) => void = () => {};
  const drawn: string[] = [];
  let focus: (kind: unknown) => void = () => {};
  ws.onmessage = (e) => {
    if (typeof e.data === "string") {
      const m = fieldsOrNull(JSON.parse(e.data));
      if (m?.t === "focus") focus(m.kind);
      return;
    }
    const v = new DataView(e.data);
    ws.send(JSON.stringify({ t: "drawn" }));
    drawn.push(new TextDecoder().decode(new Uint8Array(e.data, 4)));
    picture([v.getUint16(0), v.getUint16(2)]);
  };
  const say = (m: Fields) => ws.send(JSON.stringify(m));
  const tap = (y: number) => new Promise((r) => { focus = r; say({ t: "tap", x: 100, y }); });
  await new Promise((r) => { ws.onopen = r; });
  // Touches are in the size the viewer asked for, whatever pixels are drawn.
  expect(await new Promise<number[]>((r) => { picture = r; say({ t: "size", width: 375, height: 600, scale: 2 }); })).toEqual([375, 600]);
  // The page falls back to ego's window size: that picture is never shown, and the size is set again.
  const back = new Promise<number[]>((r) => { picture = r; });
  await tap(550);
  expect(await Promise.race([back, Bun.sleep(3000)])).toEqual([375, 600]);
  expect(drawn).toEqual(["375", "375"]);
  expect(await tap(70)).toBe("password");
  expect(await tap(20)).toBe("text");
  say({ t: "text", text: "2468" });
  await tap(120);
  say({ t: "done" });

  expect((await service.wait(id, 5000)).control).toBe("agent");
  expect(String((await call(`/${id}/act`, { do: "snapshot" })).body.text)).toContain("Drafts");
  // The open view draws the page again, which makes ego forget its numbers: the element is still found.
  const redrawn = new Promise<number[]>((r) => { picture = r; });
  say({ t: "size", width: 375, height: 600, scale: 2 });
  await redrawn;
  expect(String((await call(`/${id}/act`, { do: "click", ref: "@1" })).body.text)).toContain("Saved");
  expect((await call(`/${id}/act`, { do: "click", ref: "@9" })).status).toBe(409);
  // Asked again with the view still open, the page is at the person's size again.
  const again = new Promise<number[]>((r) => { picture = (size) => { if (size[0]) r(size); }; });
  await call(`/${id}/ask`, { reason: "Look once more" });
  expect(await Promise.race([again, Bun.sleep(3000)])).toEqual([375, 600]);
  // A used ticket opens nothing.
  expect((await fetch(socket.replace("ws", "http"))).status).toBe(401);
  await service.finish(id);
  expect((await call(`/${id}/act`, { do: "snapshot" })).status).toBe(404);
}, 20_000);
