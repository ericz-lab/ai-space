import { afterEach, expect, test } from "bun:test";
import { type Ended, type Kept, type LinkState, TerminalLink, keptSessions } from "./terminal-link.ts";
import { eventually } from "../space/testing.ts";

// The page's side of a session, against a stand-in for the Space: what it asks for, when, and what it shows.

const dec = new TextDecoder();
const enc = new TextEncoder();

class Socket {
  static all: Socket[] = [];
  binaryType = "";
  bufferedAmount = 0;
  sent: (string | Uint8Array)[] = [];
  closed = false;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  constructor(readonly path: string) {
    Socket.all.push(this);
  }
  send(m: string | Uint8Array) {
    this.sent.push(m);
  }
  close() {
    this.closed = true;
  }
  say(m: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(m) });
  }
  out(text: string) {
    this.onmessage?.({ data: enc.encode(text).buffer });
  }
  end(code: number, reason = "") {
    this.onclose?.({ code, reason });
  }
  controls() {
    return this.sent.filter((m) => typeof m === "string").map((m) => JSON.parse(m) as Record<string, unknown>);
  }
}

type Answer = { status?: number; body?: unknown } | "down";
function page(answers: Answer[], opts: { slot?: { get: () => Kept | null; set: (k: Kept | null) => void }; delays?: number[]; pingMs?: number; pongMs?: number } = {}) {
  Socket.all = [];
  const asked: { method: string; url: string; body: Record<string, unknown> }[] = [];
  const states: LinkState[] = [];
  const ended: Ended[] = [];
  let screen = "";
  const link = new TerminalLink({
    base: "/api/terminal",
    ask: { develop: 7 },
    headers: () => ({}),
    size: () => ({ cols: 80, rows: 24 }),
    draw: (d, drawn) => {
      screen += typeof d === "string" ? d : dec.decode(d);
      drawn?.();
    },
    onState: (s) => states.push(s),
    onEnded: (e) => ended.push(e),
    ...(opts.slot ? { slot: opts.slot } : {}),
    env: {
      fetch: async (url, init) => {
        asked.push({ method: init.method ?? "GET", url, body: init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {} });
        const a = answers.shift() ?? { status: 404, body: { ok: false, error: "no such session to take up again" } };
        if (a === "down") throw new TypeError("Failed to fetch");
        return Response.json(a.body ?? { ok: false }, { status: a.status ?? 200 });
      },
      socket: (path) => new Socket(path) as unknown as WebSocket,
      delays: opts.delays ?? [5],
      pingMs: opts.pingMs ?? 60_000,
      pongMs: opts.pongMs ?? 60_000,
    },
  });
  links.push(link);
  return { link, asked, states, ended, screen: () => screen, ws: () => Socket.all.at(-1)! };
}
const links: TerminalLink[] = [];
afterEach(() => {
  for (const l of links.splice(0)) l.close();
});
const until = async (ok: () => boolean) => {
  await eventually(ok);
  expect(ok()).toBe(true);
};
const OPENED = { body: { ok: true, id: "s1", ticket: "t1", resume: "k1", keepMs: 1000 } };
const AGAIN = (ticket: string) => ({ body: { ok: true, id: "s1", ticket } });
async function opened(answers: Answer[] = [], opts: Parameters<typeof page>[1] = {}) {
  const p = page([OPENED, ...answers], opts);
  p.link.start();
  await until(() => Socket.all.length === 1);
  p.ws().say({ type: "ready", id: "s1" });
  return p;
}

test("a lost connection is taken up where the screen is, whatever the close code, and keeps trying", async () => {
  const p = await opened(["down", { status: 502 }, AGAIN("t2")]);
  expect(p.asked[0]).toEqual({ method: "POST", url: "/api/terminal/sessions", body: { cols: 80, rows: 24, develop: 7, keep: true } });
  p.ws().out("héllo"); // six bytes
  p.ws().end(1000, "client left"); // a bridge's word for a leg that broke
  expect(p.states).toEqual(["connecting", "open", "lost"]);
  await until(() => Socket.all.length === 2);
  expect(p.asked.slice(1).map((a) => [a.url, a.body.key, a.body.offset])).toEqual(Array(3).fill(["/api/terminal/sessions/s1/resume", "k1", 6]));
  expect(p.ws().path).toBe("/api/terminal/ws?ticket=t2");
  p.ws().say({ type: "ready", id: "s1", resumed: true });
  p.ws().say({ type: "sync", offset: 6 });
  p.ws().out(" again");
  expect(p.screen()).toBe("héllo again");
  expect(p.states.at(-1)).toBe("open");
  // More was missed than the Space kept: its screen first, and the count goes on from there.
  p.ws().say({ type: "sync", offset: 900, screen: "\x1bc" });
  p.ws().out("tail");
  expect(p.screen()).toBe("héllo again\x1bctail");
  await until(() => p.ws().controls().some((c) => c.type === "ack" && c.offset === 904));
  expect(p.ended).toEqual([]);
});

test("a machine that keeps nothing, an older one: the end of the socket is the end, as before", async () => {
  const p = page([{ body: { ok: true, id: "s1", ticket: "t1" } }]);
  p.link.start();
  await until(() => Socket.all.length === 1);
  p.ws().say({ type: "ready" });
  p.ws().out("x");
  p.ws().end(4002, "peer closed");
  expect(p.ended).toEqual([{ kind: "closed", reason: "peer closed" }]);
  await Bun.sleep(20);
  expect(p.asked).toHaveLength(1);
  expect(p.ws().controls().map((c) => c.type)).toEqual(["resize"]); // no ping, no ack
});

test("what ends a session ends it here: the shell, the operator, another page, the wait", async () => {
  for (const [said, ended] of [
    [{ type: "exit", code: 3 }, { kind: "exit", code: 3 }],
    [{ type: "closed", reason: "killed" }, { kind: "closed", reason: "killed" }],
    [{ type: "closed", reason: "replaced" }, { kind: "closed", reason: "replaced" }],
  ] as const) {
    const p = await opened();
    p.ws().say(said);
    p.ws().end(4000, "x");
    await Bun.sleep(15);
    expect(p.ended).toEqual([ended]);
    expect(p.asked).toHaveLength(1);
  }
  const p = await opened([{ status: 404 }]);
  p.ws().end(1006);
  await until(() => p.ended.length === 1);
  expect(p.ended).toEqual([{ kind: "gone" }]);
  expect(p.states.at(-1)).toBe("closed");
});

test("the person closes: the end is said on the socket, or asked for when there is none", async () => {
  const p = await opened();
  p.link.close();
  expect(p.ws().controls().at(-1)).toEqual({ type: "end" });
  expect([p.ws().closed, p.ended, p.link.state]).toEqual([true, [], "closed"]);

  const q = await opened(["down"], { delays: [10_000] });
  q.ws().end(1006);
  q.link.close();
  expect(q.asked.at(-1)).toMatchObject({ method: "DELETE", url: "/api/terminal/sessions/s1" });
});

test("a passphrase asked for on the way back waits for the person, then goes on with the same shell", async () => {
  const p = await opened([{ status: 401, body: { ok: false, error: "passphrase required" } }, AGAIN("t2")]);
  p.ws().out("abc");
  p.ws().end(1006);
  await until(() => p.ended.length === 1);
  expect(p.ended).toEqual([{ kind: "passphrase", error: "passphrase required" }]);
  p.link.start();
  await until(() => Socket.all.length === 2);
  expect(p.asked.at(-1)).toMatchObject({ url: "/api/terminal/sessions/s1/resume", body: { key: "k1", offset: 3 } });
});

test("a connection that says nothing is dead; one that answers is not", async () => {
  const p = await opened([AGAIN("t2")], { pingMs: 10, pongMs: 25 });
  for (let i = 0; i < 3; i++) {
    const n = i + 1;
    await until(() => p.ws().controls().filter((c) => c.type === "ping").length === n);
    p.ws().say({ type: "pong" });
  }
  expect(p.states).toEqual(["connecting", "open"]);
  await until(() => Socket.all.length === 2);
  expect(Socket.all[0]!.closed).toBe(true);
  expect(p.states.at(-1)).toBe("lost");
});

test("a long paste goes out in parts, in order; one the terminal cannot take is refused whole", async () => {
  const p = await opened();
  const paste = new Uint8Array(1_100_000).map((_, i) => i % 251);
  const before = p.ws().sent.length;
  expect(p.link.send(paste)).toBe(true);
  const parts = p.ws().sent.slice(before) as Uint8Array[];
  expect(Math.max(...parts.map((x) => x.length))).toBeLessThanOrEqual(64 * 1024);
  expect(Buffer.concat(parts).equals(Buffer.from(paste))).toBe(true);
  expect(p.link.send(new Uint8Array(8 * 1024 * 1024 + 1))).toBe(false);
  expect(p.ws().sent.length).toBe(before + parts.length);
});

test("a paste that is still going out over a slow line is not a dead connection; one that stands still is", async () => {
  const p = await opened([AGAIN("t2")], { pingMs: 10, pongMs: 20 });
  p.ws().bufferedAmount = 1000;
  const goesOut = setInterval(() => (p.ws().bufferedAmount -= 10), 2);
  await Bun.sleep(150);
  expect(p.states).toEqual(["connecting", "open"]);
  clearInterval(goesOut);
  await until(() => p.states.at(-1) === "lost");
});

test("the network is back: at once, not at the next try", async () => {
  const p = await opened(["down", AGAIN("t2")], { delays: [1, 60_000] });
  p.ws().end(1006);
  await until(() => p.asked.length === 2);
  await Bun.sleep(5);
  p.link.wake();
  await until(() => Socket.all.length === 2);
});

test("a page loaded anew finds its session, with the whole recent output; one that is gone says so", async () => {
  const map = new Map<string, string>();
  const kv = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => void map.delete(k) };
  const kept = keptSessions(() => kv);
  const slot = () => kept.slot("window:1", { name: "david", peer: "david" });
  const p = await opened([], { slot: slot() });
  p.ws().out("before");
  expect(kept.list("window:")).toEqual([{ name: "window:1", about: { name: "david", peer: "david" } }]);
  expect(kept.list("develop:")).toEqual([]);

  const q = page([AGAIN("t2")], { slot: slot() });
  expect(q.link.resumes).toBe(true);
  q.link.start();
  await until(() => q.asked.length === 1 && Socket.all.length === 1);
  expect(q.asked[0]!.body).toEqual({ key: "k1", cols: 80, rows: 24 });
  q.ws().end(1006); // the socket does not get there: the session is still the page's
  await until(() => q.ended.length === 1); // and then it is gone
  expect(q.ended).toEqual([{ kind: "gone" }]);
  expect(kept.list("window:")).toEqual([]);
  // Storage that says something else is no session.
  map.set("space.terminal.kept", '{"window:2":{"id":7},"window:3":null}');
  expect(kept.list("window:")).toEqual([]);
});
