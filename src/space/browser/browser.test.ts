import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import type { Server } from "bun";
import { type Fields, fieldsOrNull } from "../decode.ts";
import { PeerHub } from "../peers/hub.ts";
import { createPeerServeRoutes } from "../peers/serve.ts";
import { terminalWebSocket } from "../terminal/api.ts";
import type { WsData } from "../terminal/service.ts";
import { createBrowserRoutes, createPeerBrowserRoutes, waitingOn } from "./api.ts";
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

/** A page that keeps what the stand-in's mouse did on it. */
const listening = () => {
  const did: string[] = [];
  const page = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (r) => (did.push(await r.text()), new Response()) });
  return { did, page, open: async (path = "") => (await service.open({ name: "Simulator", account: "", url: page.url.href + path })).id };
};

withEgo("a point on the screenshot is clicked where no number reaches", async () => {
  const { did, page, open } = listening();
  try {
    const id = await open();
    const act = (body: Fields) => call(`/${id}/act`, body);
    expect(Buffer.from(String((await act({ do: "screenshot" })).body.png), "base64").toString()).toBe("a picture");
    expect((await act({ do: "click", x: 420, y: 260.5 })).status).toBe(200);
    expect(did).toEqual(["click 420 260.5"]);
    for (const at of [{ x: 420 }, { x: -1, y: 5 }, { x: "420", y: 260 }, {}]) expect((await act({ do: "click", ...at })).status).toBe(400);
    const outside = await act({ do: "click", x: 1728, y: 5 });
    expect(outside.status).toBe(409);
    expect(outside.body.error).toContain("1728 by 941");
    expect(did).toHaveLength(1);
    await service.finish(id);
  } finally {
    await page.stop(true);
  }
}, 20_000);

const until = async (done: () => boolean) => {
  for (const end = Date.now() + 5000; !done(); await Bun.sleep(10)) if (Date.now() > end) throw new Error("it did not happen in time");
};

withEgo("a hold presses, waits and lets go, on a number or a point, with the mouse or a finger", async () => {
  const { did, page, open } = listening();
  try {
    const id = await open();
    const hold = async (body: Fields) => {
      did.length = 0;
      const from = Date.now();
      const r = await call(`/${id}/act`, { do: "hold", ...body });
      return { status: r.status, ms: Date.now() - from, error: r.body.error };
    };
    await call(`/${id}/act`, { do: "snapshot" });
    expect(await hold({ ref: "@3", ms: 300 })).toMatchObject({ status: 200 });
    expect(did).toEqual(["hover @3", "move 50 20", "down", "up"]);
    // One second when nothing is said.
    const finger = await hold({ x: 420, y: 260, touch: true });
    expect(finger.ms).toBeGreaterThanOrEqual(1000);
    expect(did).toEqual(['touchStart [{"x":420,"y":260}]', "touchEnd []"]);
    for (const wrong of [{ x: 1, y: 1, ms: 99 }, { x: 1, y: 1, ms: 10_001 }, { x: 1, y: 1, ms: "1s" }, { ms: 500 }]) {
      expect((await hold(wrong)).status).toBe(400);
      expect(did).toEqual([]);
    }
    await call(`/${id}/act`, { do: "goto", url: `${page.url}frame` });
    expect((await hold({ ref: "@3", ms: 100 })).error).toContain("in a frame");
    expect(did).toEqual(["hover @3"]);
    await service.finish(id);
  } finally {
    await page.stop(true);
  }
}, 20_000);

withEgo("a hold that is cut short lets go: asked for, taken over, closed, or refused once", async () => {
  const { did, page, open } = listening();
  try {
    /** What the page saw by the time `cut` was through, the hold asked for 9 seconds. */
    const during = async (id: string, cut: () => Promise<unknown>) => {
      did.length = 0;
      const held = call(`/${id}/act`, { do: "hold", x: 1, y: 2, ms: 9000 });
      await until(() => did.includes("down"));
      await cut();
      expect(did).toEqual(["move 1 2", "down", "up"]);
      expect((await held).status).toBe(409);
    };
    const id = await open();
    await during(id, () => call(`/${id}/ask`, { reason: "Look" }));

    const other = await open();
    const ws = new WebSocket(`${space.url.href.replace("http", "ws")}api/browser/ws?ticket=${service.ticket(other)}`);
    await new Promise((r) => { ws.onopen = r; });
    await during(other, async () => {
      ws.send(JSON.stringify({ t: "take" }));
      await until(() => did.includes("up"));
    });
    ws.close();

    const last = await open();
    await during(last, () => service.finish(last));

    // ego refuses the release while the person has the space in its own window: it is made up for later.
    const busy = await open("busy");
    did.length = 0;
    expect((await call(`/${busy}/act`, { do: "hold", x: 1, y: 2, ms: 100 })).status).toBe(409);
    await until(() => did.includes("up"));
    for (const t of [id, other, busy]) await service.finish(t);
  } finally {
    await page.stop(true);
  }
}, 30_000);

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

withEgo("a person at the hub takes over a page on a peer; the hub's agents and the peer's act routes stay out", async () => {
  const lists = new Proxy({}, { get: () => ({ GET: () => new Response("{}"), POST: () => new Response("{}"), PATCH: () => new Response("{}"), DELETE: () => new Response("{}") }) }) as never;
  const peer = Bun.serve<WsData>({
    port: 0, hostname: "127.0.0.1", websocket: terminalWebSocket, fetch: () => new Response(null, { status: 404 }),
    routes: createPeerServeRoutes({ token: "s3cret", name: "box", panel: lists, agents: lists, browser: createPeerBrowserRoutes(service) }) as never,
  });
  const peers = new PeerHub([{ name: "box", url: peer.url.origin, token: "s3cret", headers: {}, refreshMs: 3_600_000 }]);
  // The hub has no browser of its own.
  const hub = Bun.serve<WsData>({
    port: 0, hostname: "127.0.0.1", websocket: terminalWebSocket, fetch: () => new Response(null, { status: 404 }),
    routes: createBrowserRoutes({ service: new BrowserService({ env: {} }), person: (r) => !r.headers.get("authorization"), hub: peers }) as never,
  });
  try {
    const { id } = await service.open({ name: "Post", account: "", url: "https://shop.example/heavy" });
    const client = peers.get("box")!;
    expect(await waitingOn(client, id)).toBeUndefined();
    await service.ask(id, "Type the code");
    expect(await waitingOn(client, id)).toEqual({ name: "Post", reason: "Type the code" });

    const view = (path: string, headers = {}) => fetch(`${hub.url}api/peers/${path}/view`, { method: "POST", headers });
    expect((await view(`box/browser/tasks/${id}`, { authorization: "Bearer operator" })).status).toBe(403);
    expect((await view("box/browser/tasks/none")).status).toBe(404);
    expect((await view(`gone/browser/tasks/${id}`)).status).toBe(502);
    expect((await fetch(`${peer.url}api/peer/browser/tasks/${id}/view`, { method: "POST" })).status).toBe(401);
    expect((await fetch(`${peer.url}api/peer/browser/tasks/${id}/act`, { method: "POST", headers: { authorization: "Bearer s3cret" } })).status).toBe(404);

    const ticket = String(fieldsOrNull(await (await view(`box/browser/tasks/${id}`)).json())?.ticket);
    const ws = new WebSocket(`${hub.url.href.replace("http", "ws")}api/peers/box/browser/ws?ticket=${ticket}`);
    ws.binaryType = "arraybuffer";
    // The page's first picture is over what a connection carries in one message: it comes smaller instead.
    const picture = new Promise<ArrayBuffer>((r) => { ws.onmessage = (e) => { if (typeof e.data !== "string") r(e.data); }; });
    await new Promise((r) => { ws.onopen = r; });
    ws.send(JSON.stringify({ t: "size", width: 375, height: 600, scale: 2 }));
    const got = await Promise.race([picture, Bun.sleep(5000)]);
    expect(got && new DataView(got).getUint16(0)).toBe(375);
    expect(got!.byteLength).toBeLessThan(1_000_000);
    ws.send(JSON.stringify({ t: "done" }));
    expect((await service.wait(id, 5000)).control).toBe("agent");
    const closed = new Promise<number>((r) => { ws.onclose = (e) => r(e.code); });
    await service.finish(id);
    expect(await closed).toBe(4000);
  } finally {
    peers.stop();
    await hub.stop(true);
    await peer.stop(true);
  }
}, 20_000);

test("a task in the desktop client: only a person's client offers it, both sides hand it over, and it ends with the client", async () => {
  const engine = `${space.url.href.replace("http", "ws")}api/browser/engine`;
  expect((await fetch(engine.replace("ws", "http"), { headers: { authorization: "Bearer operator" } })).status).toBe(403);
  expect((await call("", { name: "x", url: "https://example.com", in: "client" })).status).toBe(503);
  expect((await call("", { name: "x", url: "https://example.com", in: "elsewhere" })).status).toBe(400);

  const seen: Fields[] = [];
  const client = new WebSocket(engine);
  client.onmessage = (e) => {
    const m = fieldsOrNull(JSON.parse(String(e.data))) ?? {};
    seen.push(m);
    const value = m.op === "profiles" ? { profiles: [{ id: "", name: "Default", isDefault: false }, { id: "p-1", name: "shop", isDefault: true }] } : m.op === "open" ? { account: m.account || "shop" } : m.op === "where" ? { url: "https://shop.example/", title: "Shop" } : m.op === "goto" || m.op === "snapshot" ? { text: "@1 button \"Save\"" } : {};
    if (m.op !== "cdp") return client.send(JSON.stringify({ id: m.id, value }));
    // A screenshot is longer than one message may be.
    const whole = JSON.stringify({ id: m.id, value: { data: "p".repeat(1_500_000) } });
    for (let i = 0; i < whole.length; i += 500_000) client.send(JSON.stringify({ part: whole.slice(i, i + 500_000), last: i + 500_000 >= whole.length }));
  };
  await new Promise((r) => { client.onopen = r; });
  expect((await call("", { name: "x", url: "https://example.com", in: "client", account: "x".repeat(81) })).status).toBe(400);
  expect((await service.accounts("client")).map((p) => p.name)).toEqual(["Default", "shop"]);
  const task = fieldsOrNull((await call("", { name: "Order", url: "https://shop.example", in: "client" })).body.task) ?? {};
  expect(task).toMatchObject({ in: "client", account: "shop", title: "Shop", control: "agent" });
  const opened = seen.find((m) => m.op === "open");
  expect(opened).toMatchObject({ op: "open", name: "Order", account: "" });
  const press = async (event: string, control: string) => {
    client.send(JSON.stringify({ event, task: opened?.task }));
    for (let i = 0; i < 100 && (await service.list())[0]?.control !== control; i++) await Bun.sleep(10);
    expect((await service.list())[0]?.control).toBe(control as "agent");
  };
  await press("take", "person");
  expect((await call(`/${task.id}/act`, { do: "snapshot" })).status).toBe(409);
  await press("give", "agent");
  expect((await call(`/${task.id}/act`, { do: "snapshot" })).body.text).toContain("Save");
  expect(String((await call(`/${task.id}/act`, { do: "screenshot" })).body.png).length).toBe(1_500_000);
  // Points and holds are not in the client's browser: refused in words, and nothing of them is sent there.
  for (const wrong of [{ do: "click", x: 4, y: 2 }, { do: "hold", ref: "@1" }]) expect(await call(`/${task.id}/act`, wrong)).toMatchObject({ status: 400, body: { error: expect.stringContaining("ego only") } });
  expect((await call(`/${task.id}/act`, { do: "click", ref: "@1" })).status).toBe(200);
  expect(seen.filter((m) => ["hold", "release", "screenshot"].includes(String(m.op)))).toEqual([]);
  expect(seen.filter((m) => m.op === "control").map((m) => m.who)).toEqual(["person", "agent"]);
  client.close();
  for (let i = 0; i < 100 && (await service.list()).length; i++) await Bun.sleep(10);
  expect(await service.list()).toEqual([]);
});

test("SPACE_BROWSER_IN is where a task that names no browser opens, and another does not stand in for it", async () => {
  const at = new BrowserService({ env: { ...process.env, SPACE_BROWSER_ENABLED: "1", SPACE_BROWSER_EGO: join(import.meta.dir, "testing-ego.ts"), SPACE_BROWSER_IN: "client" }, notify: async () => {} });
  await expect(at.open({ name: "x", url: "https://example.com", account: "" })).rejects.toThrow("client");
});
