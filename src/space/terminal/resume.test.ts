import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { callerName, connectionCaller } from "../auth/caller.ts";
import { createConnectionPeerServe } from "../peers/connection-serve.ts";
import { PeerHub } from "../peers/hub.ts";
import { createPeerServeRoutes } from "../peers/serve.ts";
import { hostShell } from "../host-tools.ts";
import { WINDOWS } from "../testing.ts";
import { PASSPHRASE_HEADER, createTerminalRoutes, terminalWebSocket } from "./api.ts";
import type { TerminalConfig } from "./config.ts";
import { BEHIND_BYTES, KEPT_OUTPUT, TerminalService } from "./service.ts";
import { TerminalStore } from "./store.ts";
import { type Client, connect, j, post, wsUrl } from "./testing.ts";

// A session whose connection is lost, taken up again: real shells in real pseudo-terminals, through the routes.

const CONFIG: TerminalConfig = { enabled: true, shell: [WINDOWS ? hostShell("sh") : "/bin/sh"], passphrase: "", idleMs: 0, keepMs: 60_000, maxSessions: 2 };
const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

function space(config: Partial<TerminalConfig> = {}) {
  const clock = { now: 1_000_000 };
  const store = new TerminalStore(new Database(":memory:"));
  const service = new TerminalService({ config: { ...CONFIG, ...config }, cwd: "/", store, now: () => clock.now, sweepMs: 20, log: () => {}, env: { PATH: process.env.PATH, HOME: process.env.HOME } });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createTerminalRoutes({ service, name: "box" }), websocket: terminalWebSocket, fetch: () => new Response("404", { status: 404 }) });
  stops.push(() => (service.stop(), server.stop(true)));
  const base = `http://127.0.0.1:${server.port}`;
  const row = (id: string) => store.recent().find((r) => r.id === id);
  return { clock, service, base, row };
}
type Space = ReturnType<typeof space>;

/** What a program may draw of its own once it is told to: ConPTY sends the whole screen again, for each of the two sizes. */
const REPAINT = WINDOWS ? 16 * 1024 : 1024;

const until = async (ok: () => boolean, what: string, ms = 5_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; ) {
    if (ok()) return;
    await Bun.sleep(20);
  }
  throw new Error(`timeout waiting for ${what}`);
};
const kept = (s: Space, id: string) => until(() => s.service.list().some((x) => x.id === id && x.state === "kept"), "the session to be kept");

async function open(s: Space, headers: Record<string, string> = {}, body: Record<string, unknown> = {}) {
  const t = await j(await post(s.base, "/api/terminal/sessions", { keep: true, cols: 100, rows: 30, ...body }, { origin: s.base, ...headers }));
  const c = connect(wsUrl(s.base, "/api/terminal/ws", t.ticket!));
  await c.waitControl("ready");
  return { c, id: t.id!, key: t.resume as string, t };
}
const ask = (s: Space, id: string, body: unknown, headers: Record<string, string> = {}) => post(s.base, `/api/terminal/sessions/${id}/resume`, body, { origin: s.base, ...headers });
async function again(s: Space, id: string, key: string, offset?: number): Promise<Client> {
  const t = await j(await ask(s, id, { key, ...(offset === undefined ? {} : { offset }) }));
  expect(t.ok).toBe(true);
  const c = connect(wsUrl(s.base, "/api/terminal/ws", t.ticket!));
  await c.waitControl("sync");
  return c;
}
const read = (c: Client) => new TextEncoder().encode(c.out()).length;

describe("a lost connection", () => {
  test("the command goes on, and what it said meanwhile is there: nothing twice, nothing missing", async () => {
    const s = space();
    const { c, id, key, t } = await open(s);
    expect(t.keepMs).toBe(60_000);
    expect(c.controls.find((x) => x.type === "ready")).toMatchObject({ keepMs: 60_000 });
    c.send("for i in 1 2 3 4 5 6; do echo step-$((i*7)); sleep 0.1; done; echo all-$((6*7))\n");
    await c.waitFor(/step-7\b/);
    c.cut();
    await kept(s, id);
    s.clock.now += 5_000;
    expect(s.service.list()[0]).toMatchObject({ state: "kept", keptUntil: 1_060_000 });
    expect(s.row(id)).toMatchObject({ drops: 1, droppedAt: 1_000_000, resumes: 0 });
    expect(s.row(id)?.endedAt).toBeUndefined();
    await Bun.sleep(900); // the command ends with nobody there
    const d = await again(s, id, key, read(c));
    await d.waitFor(/all-42/);
    expect(d.controls.find((x) => x.type === "ready")).toMatchObject({ id, resumed: true });
    expect(d.controls.find((x) => x.type === "sync")).toEqual({ type: "sync", offset: read(c) });
    const whole = c.out() + d.out();
    for (const n of [7, 14, 21, 28, 35, 42]) expect(whole.match(new RegExp(`step-${n}\\b`, "g"))).toHaveLength(1);
    // The same shell, with a keyboard again.
    d.send("echo id=$SPACE_TERMINAL_SESSION\n");
    await d.waitFor(new RegExp(`id=${id}`));
    d.send("exit 3\n");
    expect(await d.closed).toMatchObject({ code: 1000, reason: "exit" });
    expect(s.row(id)).toMatchObject({ reason: "exit", exitCode: 3, drops: 1, resumes: 1, resumedAt: 1_005_000 });
  });

  test.skipIf(WINDOWS)("a page with an empty screen is not asked again what the one before it answered, and copies nothing again", async () => {
    const s = space();
    const { c, id, key } = await open(s);
    c.send("printf '\\033[6n\\033]52;c;aGk=\\007'; echo asked-$((6*7))\n");
    await c.waitFor(/\x1b\[6n\x1b\]52;c;aGk=\x07asked-42/);
    c.cut();
    await kept(s, id);
    const d = await again(s, id, key);
    expect(await d.waitFor(/\0{16}asked-42/)).not.toContain("\x1b[6n");
  });

  test("a page with an empty screen, or one too far back, gets the recent output from a clean start, and the program is told to draw", async () => {
    const s = space();
    const { c, id, key } = await open(s);
    c.send("trap 'echo win-$((6*7))' WINCH; echo first-$((40+2))\n");
    await c.waitFor(/first-42/);
    c.cut();
    await kept(s, id);
    const d = await again(s, id, key);
    expect(d.controls.find((x) => x.type === "sync")).toEqual({ type: "sync", offset: 0, screen: "\x1bc" });
    await d.waitFor(/first-42/);
    if (!WINDOWS) {
      await Bun.sleep(150);
      d.send("\n");
      await d.waitFor(/win-42/);
      d.send("stty size\n"); // and the size is what it was
      await d.waitFor(/30 100/);
    }
    d.send(`head -c ${KEPT_OUTPUT * 2} /dev/zero | tr '\\0' 'x' | fold -w 99; echo end-$((6*7))\n`);
    await d.waitFor(/end-42/, 15_000);
    d.cut();
    await kept(s, id);
    const e = await again(s, id, key, 10); // long gone
    await e.waitFor(/end-42/);
    const sync = e.controls.find((x) => x.type === "sync")!;
    expect(String(sync.screen)).toStartWith("\x1bc"); // and the modes the shell had set by then
    expect(sync.offset).toBeGreaterThan(KEPT_OUTPUT);
    expect(read(e)).toBeLessThanOrEqual(KEPT_OUTPUT + REPAINT);
  });

  test("the shell ended meanwhile: its last output and how it ended, once", async () => {
    const s = space();
    const { c, id, key } = await open(s);
    c.send("sleep 0.3; echo last-$((6*7)); exit 4\n");
    await c.waitFor(/exit 4/);
    c.cut();
    await kept(s, id);
    await until(() => s.service.list().length === 0, "the shell to end"); // it holds no place any more
    expect(s.row(id)).toMatchObject({ reason: "exit", exitCode: 4, drops: 1, resumes: 0 });
    const d = await again(s, id, key, read(c));
    expect(await d.closed).toMatchObject({ code: 1000, reason: "exit" });
    expect(d.out()).toContain("last-42");
    expect(d.controls.at(-1)).toEqual({ type: "exit", code: 4 });
    expect((await ask(s, id, { key })).status).toBe(404);
  });

  test("a new socket takes over from one that only seems open, whose end changes nothing", async () => {
    const s = space();
    const { c, id, key } = await open(s);
    const d = await again(s, id, key, 0);
    expect(await c.closed).toMatchObject({ code: 4000, reason: "replaced" });
    expect(c.controls.at(-1)).toEqual({ type: "closed", reason: "replaced" });
    await Bun.sleep(60);
    expect(s.service.list()).toMatchObject([{ id, state: "open" }]);
    expect(s.row(id)).toMatchObject({ drops: 0, resumes: 1 });
    d.send("echo still-$((6*7))\n");
    await d.waitFor(/still-42/);
  });

  test("a client that does not ask for it, and a machine that keeps nothing, end the shell as before", async () => {
    const s = space();
    const plain = await open(s, {}, { keep: undefined });
    expect([plain.t.resume, plain.t.keepMs]).toEqual([undefined, undefined]);
    plain.c.cut();
    await until(() => s.service.list().length === 0, "the shell to end");
    expect(s.row(plain.id)).toMatchObject({ reason: "closed", drops: 0 });
    expect((await ask(s, plain.id, { key: "" })).status).toBe(404);

    const off = space({ keepMs: 0 });
    const o = await open(off);
    expect(o.key).toBeUndefined();
    o.c.cut();
    await until(() => off.service.list().length === 0, "the shell to end");
    expect(off.row(o.id)).toMatchObject({ reason: "closed", drops: 0 });
  });
});

describe("ends that are not a lost connection", () => {
  test("the page's own end, the operator's kill and a stop of the Space end a session at once", async () => {
    const s = space();
    const a = await open(s);
    a.c.ws.send(JSON.stringify({ type: "end" }));
    expect(await a.c.closed).toMatchObject({ code: 4000, reason: "closed" });
    expect(s.row(a.id)).toMatchObject({ reason: "closed", drops: 0 });
    expect((await ask(s, a.id, { key: a.key })).status).toBe(404);

    const b = await open(s);
    b.c.cut();
    await kept(s, b.id);
    expect((await fetch(`${s.base}/api/terminal/sessions/${b.id}`, { method: "DELETE", headers: { origin: s.base } })).status).toBe(200);
    expect(s.service.list()).toEqual([]);
    expect(s.row(b.id)).toMatchObject({ reason: "killed", drops: 1 });
    // The page that comes back hears why.
    const back = await again(s, b.id, b.key);
    expect(await back.closed).toMatchObject({ code: 4000, reason: "killed" });

    const c = await open(s);
    c.c.cut();
    await kept(s, c.id);
    s.service.stop();
    expect(s.row(c.id)).toMatchObject({ reason: "shutdown", drops: 1 });
    expect(s.service.resume(c.id, { key: c.key, caller: "page" })).toBeUndefined();
  });

  test("nobody comes back in time: ended as dropped, and the wait does not count as idle", async () => {
    const s = space({ idleMs: 30_000 });
    const a = await open(s);
    s.clock.now += 20_000;
    a.c.cut();
    await kept(s, a.id);
    s.clock.now += 59_000; // past the idle limit, not past the wait
    await Bun.sleep(60);
    expect(s.service.list()).toMatchObject([{ id: a.id, state: "kept" }]);
    const b = await again(s, a.id, a.key);
    await Bun.sleep(60);
    expect(s.service.list()).toMatchObject([{ state: "open" }]);
    s.clock.now += 11_000; // 20 s before and 11 s after: idle
    expect(await b.closed).toMatchObject({ reason: "idle" });

    const c = await open(s);
    c.c.cut();
    await kept(s, c.id);
    s.clock.now += 61_000;
    await until(() => s.service.list().length === 0, "the wait to end");
    expect(s.row(c.id)).toMatchObject({ reason: "dropped", exitCode: null, drops: 1, resumes: 0 });
  });

  test("a socket that answers no ping any more counts as lost", async () => {
    const s = space();
    const { c, id } = await open(s);
    const attachment = (s.service as unknown as { sessions: Map<string, { viewer?: { pongs: boolean } }> }).sessions.get(id)!;
    s.clock.now += 100_000;
    await Bun.sleep(60);
    expect(s.service.list()).toMatchObject([{ state: "open" }]); // it never answered one: a bridge that cannot
    attachment.viewer!.pongs = true;
    await kept(s, id);
    await c.closed;
    expect(s.row(id)).toMatchObject({ drops: 1 });
  });
});

describe("who may take a session up again", () => {
  test("the same checks as opening one, the key, and the caller who opened it", async () => {
    const s = space({ passphrase: "correct horse" });
    const pass = { [PASSPHRASE_HEADER]: "correct horse" };
    const device = { authorization: "Bearer device-one" };
    const { c, id, key } = await open(s, { ...pass, ...device });
    const answer = async (r: Response) => [r.status, (await j(r)).error];
    c.cut();
    await kept(s, id);
    const missing = [404, "no such session to take up again"];
    expect(await answer(await ask(s, id, { key }, { ...pass, ...device, origin: "https://evil.example.com" }))).toEqual([403, "cross-origin request refused"]);
    expect(await answer(await ask(s, id, { key }, device))).toEqual([401, "passphrase required"]);
    expect(await answer(await ask(s, id, { key }, { ...device, [PASSPHRASE_HEADER]: "wrong" }))).toEqual([401, "passphrase wrong"]);
    for (const body of [{}, { key: "" }, { key: `${key}x` }, { key: "x".repeat(key.length) }, { key: 7 }]) expect(await answer(await ask(s, id, body, { ...pass, ...device }))).toEqual(missing);
    expect(await answer(await ask(s, "0123456789abcdef", { key }, { ...pass, ...device }))).toEqual(missing);
    // The key in other hands: another device, and a page with no credential of its own.
    expect(await answer(await ask(s, id, { key }, { ...pass, authorization: "Bearer device-two" }))).toEqual(missing);
    expect(await answer(await ask(s, id, { key }, pass))).toEqual(missing);
    // The status, which every panel reads, names the session and never its key.
    expect(await (await fetch(`${s.base}/api/terminal`)).text()).not.toContain(key);

    const t = await j(await ask(s, id, { key }, { ...pass, ...device }));
    const second = await j(await ask(s, id, { key }, { ...pass, ...device }));
    expect((await fetch(`${s.base}/api/terminal/ws?ticket=${t.ticket}`)).status).toBe(401); // the newer one replaced it
    expect((await fetch(`${s.base}/api/terminal/ws?ticket=${second.ticket}`, { headers: { origin: "https://evil.example.com" } })).status).toBe(403);
    const d = connect(wsUrl(s.base, "/api/terminal/ws", second.ticket!));
    await d.waitControl("sync");
    expect((await fetch(`${s.base}/api/terminal/ws?ticket=${second.ticket}`)).status).toBe(401);
  });

  test("a ticket that comes too late takes nothing with it", async () => {
    const s = space();
    const { c, id, key } = await open(s);
    c.cut();
    await kept(s, id);
    const t = await j(await ask(s, id, { key }));
    s.clock.now += 31_000;
    expect((await fetch(`${s.base}/api/terminal/ws?ticket=${t.ticket}`)).status).toBe(401);
    expect(s.service.list()).toMatchObject([{ id, state: "kept" }]);
    await again(s, id, key);
  });

  test("kept shells count against the limit; one that is ended makes room", async () => {
    const s = space();
    const a = await open(s);
    await open(s);
    a.c.cut();
    await kept(s, a.id);
    const over = await post(s.base, "/api/terminal/sessions", { keep: true }, { origin: s.base });
    expect([over.status, (await j(over)).error]).toEqual([429, "2 terminal sessions already open (1 waiting for a lost connection); close one first"]);
    expect(await j(await fetch(`${s.base}/api/terminal`))).toMatchObject({ active: 2, keepMs: 60_000 });
    s.service.kill(a.id);
    expect((await open(s)).key).toBeString();
  });

  test("a connection whose grant is taken back loses its kept shells, others do not", async () => {
    const s = space();
    const mine = await open(s);
    const theirs = s.service.create({ keep: { caller: connectionCaller("c1") } });
    s.service.endOf(connectionCaller("c1"));
    expect(s.service.list()).toMatchObject([{ id: mine.id }]);
    expect(s.service.redeem(theirs.ticket)).toBeUndefined();
  });
});

test("a viewer far behind gets the recent state once it can, not the whole flood", async () => {
  const s = space();
  const { c, id } = await open(s);
  c.send("echo go-$((6*7))\n");
  await c.waitFor(/go-42/);
  // ConPTY passes on some 150 KB a second; this much is still far more than what is kept and what may be on its way.
  const total = (WINDOWS ? 1.5 : 6) * 1024 * 1024;
  c.ws.send(JSON.stringify({ type: "ack", offset: read(c) })); // it says what it drew, then stops: a slow link
  c.send(`head -c ${total} /dev/zero | tr '\\0' 'y' | fold -w 99; echo tail-$((6*7))\n`);
  const said = () => s.service.list()[0]?.bytesOut ?? 0;
  await until(() => said() > total * 0.95, "the flood", 30_000);
  // To its end: this viewer reports once more, and would be behind again by what came after that.
  for (let was = 0; was !== said(); await Bun.sleep(400)) was = said();
  const got = read(c);
  expect(got).toBeLessThan(BEHIND_BYTES + 256 * 1024);
  expect(c.out()).not.toContain("tail-42");
  c.ws.send(JSON.stringify({ type: "ack", offset: got }));
  await c.waitFor(/tail-42/, 15_000);
  const sync = c.controls.find((x) => x.type === "sync")!;
  expect(String(sync.screen)).toStartWith("\x1bc"); // and the modes the shell had set by then
  expect(read(c)).toBeLessThan(got + KEPT_OUTPUT + 4096 + REPAINT);
  expect(s.service.list()).toMatchObject([{ id, state: "open" }]);
}, 60_000);

// ------------------------------------------------------------------ through a hub

test("through a hub: the peer keeps the shell and only the hub that opened it takes it up again", async () => {
  const peer = space();
  const gone = () => Response.json({ ok: true, apps: [], services: [], widgets: [], agents: [] });
  const lists = new Proxy({}, { get: () => ({ GET: gone, POST: gone, DELETE: gone, PATCH: gone, PUT: gone }), has: () => true }) as never;
  const terminal = createTerminalRoutes({ service: peer.service, name: "david" });
  const peerServer = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createPeerServeRoutes({ token: "s3cret", name: "david", panel: lists, agents: lists, terminal }) as never, websocket: terminalWebSocket, fetch: () => new Response("404", { status: 404 }) });
  const peers = new PeerHub([{ name: "david", url: `http://127.0.0.1:${peerServer.port}`, token: "s3cret", headers: {}, refreshMs: 10_000 }]);
  const hubService = new TerminalService({ config: { ...CONFIG, enabled: false }, cwd: "/", log: () => {} });
  const hubServer = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createTerminalRoutes({ service: hubService, name: "hub", hub: peers }), websocket: terminalWebSocket, fetch: () => new Response("404", { status: 404 }) });
  stops.push(() => (peers.stop(), hubServer.stop(true), peerServer.stop(true)));
  const hub = `http://127.0.0.1:${hubServer.port}`;
  const path = "/api/peers/david/terminal";

  const t = await j(await post(hub, `${path}/sessions`, { keep: true }, { origin: hub }));
  const c = connect(wsUrl(hub, `${path}/ws`, t.ticket!));
  await c.waitControl("ready");
  c.send("sleep 0.5; echo away-$((6*7))\n");
  await c.waitFor(/sleep 0.5/);
  c.cut();
  await kept(peer, t.id!);
  // The peer's own page has the id from its status; even the key would not open it there.
  expect((await ask(peer, t.id!, { key: t.resume })).status).toBe(404);
  expect((await post(hub, `${path}/sessions/${t.id}/resume`, { key: t.resume }, { origin: "https://evil.example.com" })).status).toBe(403);
  const r = await j(await post(hub, `${path}/sessions/${t.id}/resume`, { key: t.resume, offset: read(c) }, { origin: hub }));
  expect(r.ok).toBe(true);
  const d = connect(wsUrl(hub, `${path}/ws`, r.ticket!));
  await d.waitFor(/away-42/);
  // The page's end crosses the bridge as any frame does.
  d.ws.send(JSON.stringify({ type: "end" }));
  await d.closed;
  expect(peer.row(t.id!)).toMatchObject({ reason: "closed", drops: 1, resumes: 1 });
});

test("a package connection carries its own name to the terminal, and a header cannot claim it", async () => {
  const seen: string[] = [];
  const route = { "/api/peer/terminal": { GET: (req: Request) => (seen.push(callerName(req)), Response.json({ ok: true })) } };
  const serve = createConnectionPeerServe({ routes: route as never, allows: () => true });
  const meta = { operation: "peer", method: "GET", path: "/api/peer/terminal", headers: [["authorization", "Bearer other"], ["x-space-caller", "connection:c2"]] };
  for (const id of ["c1", "c2"]) expect((await serve({ id, remoteSpaceId: `space-${id}` } as never, meta, new ReadableStream(), new AbortController().signal)).status).toBe(200);
  expect(seen).toEqual([connectionCaller("c1"), connectionCaller("c2")]);
});
