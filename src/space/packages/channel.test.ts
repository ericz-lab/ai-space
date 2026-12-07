import { expect, test } from "bun:test";
import { rejection } from "../testing.ts";
import { PackageChannel, REFUSED_HEADER, type ChannelOptions } from "./channel.ts";

test("bidirectional requests stream bodies larger than a frame with bounded credit", async () => {
  let a: PackageChannel, b: PackageChannel;
  let max = 0;
  a = new PackageChannel((text) => { max = Math.max(max, text.length); queueMicrotask(() => b.receive(text)); }, async (_meta, body) => new Response(await new Response(body).text()), "a");
  b = new PackageChannel((text) => { max = Math.max(max, text.length); queueMicrotask(() => a.receive(text)); }, async (_meta, body) => new Response(await new Response(body).text()), "b");
  try {
    const text = "x".repeat(256 * 1024);
    const [first, second] = await Promise.all([a.request({}, new Response(text).body), b.request({}, new Response("reverse").body)]);
    expect(await first.text()).toBe(text);
    expect(await second.text()).toBe("reverse");
    expect(max).toBeLessThan(64 * 1024);
  } finally { a.close(); b.close(); }
});

test("closing a connection aborts pending requests and streaming bodies", async () => {
  let a: PackageChannel, b: PackageChannel;
  a = new PackageChannel((t) => queueMicrotask(() => b.receive(t)), async () => new Response(), "a");
  let aborted = false;
  b = new PackageChannel((t) => queueMicrotask(() => a.receive(t)), async (_meta, _body, signal) => {
    signal.addEventListener("abort", () => { aborted = true; });
    return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("start")); } }));
  }, "b");
  const response = await a.request({});
  const reader = response.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("start");
  a.close("revoked"); b.close("revoked");
  await expect(reader.read()).rejects.toThrow(/revoked/);
  expect(aborted).toBe(true);
});

test("rejects invalid frames and further requests on a failed channel", async () => {
  const c = new PackageChannel(() => {}, async () => new Response(), "a");
  c.receive('{"kind":"open","id":"../bad"}');
  expect((await rejection(c.request({})))?.message).toMatch(/unavailable/);
});

/** Two channel ends wired to each other through microtasks, each with its own handler, limits and classifier. */
function pair(opts: { a?: ChannelOptions; b?: ChannelOptions; handleA?: Handler; handleB?: Handler } = {}) {
  let a: PackageChannel, b: PackageChannel;
  const closed: string[] = [];
  a = new PackageChannel((t) => queueMicrotask(() => b.receive(t)), opts.handleA ?? (async () => new Response("a")), "a", () => closed.push("a"), opts.a);
  b = new PackageChannel((t) => queueMicrotask(() => a.receive(t)), opts.handleB ?? (async () => new Response("b")), "b", () => closed.push("b"), opts.b);
  return { a, b, closed, close: () => { a.close(); b.close(); } };
}
type Handler = (meta: unknown, body: ReadableStream<Uint8Array>, signal: AbortSignal) => Promise<Response>;
/** A body that sends one chunk and then stays open until it is cancelled. */
const open = (signal?: AbortSignal, onAbort?: () => void) => {
  signal?.addEventListener("abort", () => onAbort?.());
  return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("start")); } }));
};
const byApp = (meta: unknown) => { const app = (meta as { app?: unknown } | null)?.app; return typeof app === "string" ? `app:${app}` : undefined; };
const tick = () => new Promise((r) => setTimeout(r, 0));

test("the streams a side opens and the ones it accepts have separate budgets", async () => {
  const p = pair({ a: { limits: { opened: 2, accepted: 2 } }, handleA: async (_m, _b, s) => open(s), handleB: async (_m, _b, s) => open(s) });
  try {
    const mine = [await p.a.request({}), await p.a.request({})];
    // A third of A's own: refused here, without a frame, and the channel stays up.
    const third = await p.a.request({});
    expect(third.status).toBe(503);
    expect(third.headers.get(REFUSED_HEADER)).toMatch(/2 opened/);
    expect(await third.json()).toMatchObject({ ok: false, error: expect.stringMatching(/stream limit/) });
    // B can still open its two to A: A's accepted budget is its own.
    const theirs = [await p.b.request({}), await p.b.request({})];
    expect(theirs.map((r) => r.status)).toEqual([200, 200]);
    expect(p.a.counts()).toEqual({ opened: 2, accepted: 2 });
    for (const r of [...mine, ...theirs]) await r.body!.cancel();
    await tick(); await tick();
    expect(p.a.counts()).toEqual({ opened: 0, accepted: 0 });
    expect((await p.a.request({})).status).toBe(200);
    expect(p.closed).toEqual([]);
  } finally { p.close(); }
});

test("a request over the other side's budget is refused with a 503 on its own stream; the channel stays up", async () => {
  let handled = 0;
  const p = pair({ b: { limits: { accepted: 1 } }, handleB: async (_m, _b, s) => { handled++; return open(s); } });
  try {
    const first = await p.a.request({});
    const second = await p.a.request({}, new Response("a body the refusal never reads").body);
    expect(second.status).toBe(503);
    expect(second.headers.get(REFUSED_HEADER)).toMatch(/1 accepted/);
    expect(await second.json()).toMatchObject({ ok: false });
    expect(handled).toBe(1);
    await tick();
    // The refused stream left no state on either side.
    expect(p.a.counts()).toEqual({ opened: 1, accepted: 0 });
    expect(p.b.counts()).toEqual({ opened: 0, accepted: 1 });
    await first.body!.cancel(); await tick(); await tick();
    const again = (await p.a.request({})).body!.getReader();
    expect(new TextDecoder().decode((await again.read()).value)).toBe("start");
    await again.cancel();
    expect(p.closed).toEqual([]);
  } finally { p.close(); }
});

test("one consumer is capped per kind; another consumer still gets through", async () => {
  const p = pair({ a: { classify: byApp }, b: { classify: byApp, limits: { perKind: 2 } }, handleB: async (_m, _b, s) => open(s) });
  try {
    const held = [await p.a.request({ app: "chatty" }), await p.a.request({ app: "chatty" })];
    const over = await p.a.request({ app: "chatty" });
    expect(over.status).toBe(503);
    expect(over.headers.get(REFUSED_HEADER)).toMatch(/app:chatty/);
    expect((await p.a.request({ app: "quiet" })).status).toBe(200);
    // Ending one kind's streams leaves the others.
    expect(p.b.cancelKinds(["app:chatty"])).toBe(2);
    for (const r of held) expect((await rejection(r.text()))?.message).toMatch(/cancel/);
    expect(p.b.counts().accepted).toBe(1);
  } finally { p.close(); }
});

test("a reply nobody reads releases its slots on both sides after the credit idle time", async () => {
  const p = pair({ b: { limits: { creditIdleMs: 50 } }, handleB: async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("never read")); } })) });
  try {
    const unread = await p.a.request({});
    expect(unread.status).toBe(200);
    expect(p.a.counts().opened).toBe(1);
    await Bun.sleep(120);
    expect(p.b.counts().accepted).toBe(0);
    expect(p.a.counts().opened).toBe(0);
    expect((await rejection(unread.text()))?.message).toMatch(/cancelled/);
  } finally { p.close(); }
});

test("a quiet stream that is being read is not cut by the credit idle time", async () => {
  let push!: (s: string) => void;
  const p = pair({ b: { limits: { creditIdleMs: 30 } }, handleB: async () => new Response(new ReadableStream({ start(c) { push = (s) => c.enqueue(new TextEncoder().encode(s)); c.enqueue(new TextEncoder().encode("hello")); } })) });
  try {
    const reader = (await p.a.request({})).body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("hello");
    const next = reader.read();
    await Bun.sleep(120); // quiet: B waits for data, not for credit
    push("later");
    expect(new TextDecoder().decode((await next).value)).toBe("later");
    expect(p.b.counts().accepted).toBe(1);
    await reader.cancel();
  } finally { p.close(); }
});

type Frame = string | Uint8Array;
/**
 * Two channel ends whose frames are logged and can be held per direction (`hold.a` keeps what A sends until
 * `release("a")`), so a test sees what one side sent before the other's next frame reached it.
 */
function wired(opts: { a?: ChannelOptions; b?: ChannelOptions; handleA?: Handler; handleB?: Handler } = {}) {
  let a: PackageChannel, b: PackageChannel;
  const sent: Record<"a" | "b", Frame[]> = { a: [], b: [] };
  const held: Record<"a" | "b", Frame[]> = { a: [], b: [] };
  const hold = { a: false, b: false };
  const peak = { a: 0, b: 0 };
  const deliver = (from: "a" | "b", f: Frame) => queueMicrotask(() => (from === "a" ? b : a).receive(f));
  const send = (from: "a" | "b") => (f: Frame) => {
    sent[from].push(f);
    peak.a = Math.max(peak.a, a.pool()); peak.b = Math.max(peak.b, b.pool());
    if (hold[from]) held[from].push(f); else deliver(from, f);
  };
  a = new PackageChannel(send("a"), opts.handleA ?? (async () => new Response("a")), "a", undefined, opts.a);
  b = new PackageChannel(send("b"), opts.handleB ?? (async () => new Response("b")), "b", undefined, opts.b);
  const release = (from: "a" | "b") => { hold[from] = false; for (const f of held[from].splice(0)) deliver(from, f); };
  return { a, b, sent, hold, release, peak, close: () => { a.close(); b.close(); } };
}
const isData = (f: Frame): f is Uint8Array => typeof f !== "string";
const credits = (frames: Frame[]) => frames.filter((f): f is string => typeof f === "string").map((f) => JSON.parse(f) as { kind: string; id: string; n?: number }).filter((m) => m.kind === "credit");
const settle = async () => { for (let i = 0; i < 10; i++) await tick(); };
/** Bytes whose every value appears, so a chunk out of order or re-encoded shows. */
const pattern = (n: number) => new Uint8Array(n).map((_, i) => (i * 31 + (i >> 9)) & 0xff);
const CHUNK = 32 * 1024;
/** A body handed over as one piece, so the writer cuts it into full chunks (a `Response` of bytes may read in smaller pieces). */
const whole = (bytes: Uint8Array) => new Response(new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }));

test("several MiB cross in both directions intact, with more than one chunk in flight per credit frame", async () => {
  const big = pattern(3 * 1024 ** 2 + 5);
  const echo: Handler = async (_m, body) => whole(new Uint8Array(await new Response(body).arrayBuffer()));
  const p = wired({ handleA: echo, handleB: echo });
  try {
    const [up, down] = await Promise.all([p.a.request({}, whole(big).body), p.b.request({}, whole(big).body)]);
    const [x, y] = await Promise.all([up.arrayBuffer(), down.arrayBuffer()]);
    expect(Buffer.from(x).equals(Buffer.from(big))).toBe(true);
    expect(Buffer.from(y).equals(Buffer.from(big))).toBe(true);
    // Each direction carried two bodies of 97 chunks each (a request and an echo), with credit frames far fewer than chunks.
    for (const side of ["a", "b"] as const) {
      expect(p.sent[side].filter(isData).length).toBe(2 * Math.ceil(big.length / CHUNK));
      expect(credits(p.sent[side]).length).toBeLessThan(2 * Math.ceil(big.length / CHUNK) / 4);
    }
    expect(p.a.pool()).toBe(0); expect(p.b.pool()).toBe(0);
  } finally { p.close(); }
});

test("a body chunk is a binary frame: kind, the id's prefix and UUID, then the payload", async () => {
  const p = wired({ handleB: async () => new Response("hello") });
  try {
    const response = await p.a.request({});
    expect(await response.text()).toBe("hello");
    const open = JSON.parse(p.sent.a[0] as string) as { kind: string; id: string };
    const [frame] = p.sent.b.filter(isData);
    expect(frame![0]).toBe(0x01);
    expect(String.fromCharCode(frame![1]!)).toBe("a");
    expect(Buffer.from(frame!.subarray(2, 18)).toString("hex")).toBe(open.id.slice(2).replaceAll("-", ""));
    expect(new TextDecoder().decode(frame!.subarray(18))).toBe("hello");
  } finally { p.close(); }
});

test("a writer sends up to the window per credit and waits; a reader that stops stops it after its grant", async () => {
  const big = pattern(64 * CHUNK);
  const p = wired({ handleB: async () => whole(big) });
  try {
    const reader = (await p.a.request({})).body!.getReader();
    expect((await reader.read()).value!.length).toBe(CHUNK);
    await settle();
    // The first read sent one credit frame of 16; B sent the whole window on it and stopped.
    expect(credits(p.sent.a).map((m) => m.n)).toEqual([16]);
    expect(p.sent.b.filter(isData).length).toBe(16);
    // The reader stopped after one chunk: 15 buffered, 14 of them on the pool; nothing more is granted.
    expect(p.a.pool()).toBe(14);
    // Seven more reads bring it to half the window: one credit of 8, held here, and B sends nothing until it arrives.
    p.hold.a = true;
    for (let i = 0; i < 7; i++) expect((await reader.read()).value!.length).toBe(CHUNK);
    await settle();
    expect(credits(p.sent.a).map((m) => m.n)).toEqual([16, 8]);
    expect(p.sent.b.filter(isData).length).toBe(16);
    p.release("a"); await settle();
    expect(p.sent.b.filter(isData).length).toBe(24);
    // Reading again: once half the window is read, one frame grants it back, never past 16 held.
    let got = 8;
    while (got < 64) { const { value } = await reader.read(); expect(value!.length).toBe(CHUNK); got++; }
    expect((await reader.read()).done).toBe(true);
    let granted = 0;
    for (const m of credits(p.sent.a)) { granted += m.n!; expect(m.n).toBeGreaterThanOrEqual(8); }
    expect(granted).toBeGreaterThanOrEqual(64);
    expect(p.peak.a).toBeLessThanOrEqual(15);
    expect(p.a.pool()).toBe(0);
  } finally { p.close(); }
});

test("with no pool a stream moves on its one credit, one chunk per credit frame", async () => {
  const big = pattern(5 * CHUNK + 1);
  const p = wired({ a: { limits: { windowPool: 0 } }, handleB: async () => whole(big) });
  try {
    const got = new Uint8Array(await (await p.a.request({})).arrayBuffer());
    expect(Buffer.from(got).equals(Buffer.from(big))).toBe(true);
    const sent = credits(p.sent.a);
    // Six chunks, and the credit the reader gave before it learned the body had ended: as before windows.
    expect(sent.map((m) => m.n)).toEqual([1, 1, 1, 1, 1, 1, 1]);
    expect(p.peak.a).toBe(0);
  } finally { p.close(); }
});

test("the shared pool bounds what many readers hold, and comes back on end, cancel and close", async () => {
  const big = pattern(40 * CHUNK);
  const p = wired({ handleB: async (meta) => whole((meta as { small?: boolean }).small ? pattern(3 * CHUNK) : big) });
  const stopped = async (n: number) => {
    const readers = [];
    for (let i = 0; i < n; i++) { const reader = (await p.a.request({})).body!.getReader(); await reader.read(); readers.push(reader); }
    await settle();
    return readers;
  };
  const data = () => p.sent.b.filter(isData).length;
  try {
    // Ten readers each take one chunk and stop: alone each would hold 15 pool credits, the pool has 64.
    const readers = await stopped(10);
    expect(p.a.pool()).toBe(64);
    expect(p.peak.a).toBe(64);
    // On the wire: every chunk B sent was granted; beyond the ten read and each stream's own credit, at most 64.
    expect(data() - 10 - 10).toBeLessThanOrEqual(64);
    // A stream read to its end still gets through on its own credit, and gives back what it took.
    expect((await (await p.a.request({ small: true })).arrayBuffer()).byteLength).toBe(3 * CHUNK);
    await settle();
    expect(p.a.pool()).toBe(64);
    // Cancelling half the readers frees their pool; the others, cut short before, are offered it, within the bound.
    for (const r of readers.splice(0, 5)) await r.cancel();
    await settle();
    expect(p.peak.a).toBe(64);
    expect(p.a.pool()).toBe(64);
    for (const r of readers.splice(0)) await r.cancel();
    await settle();
    expect(p.a.pool()).toBe(0);
    // Closing the channel gives back what open streams hold.
    await stopped(3);
    expect(p.a.pool()).toBe(3 * 14);
    p.a.close();
    expect(p.a.pool()).toBe(0);
  } finally { p.close(); }
});

test("a pool cut short by other readers grows again when they finish", async () => {
  const big = pattern(40 * CHUNK);
  const p = wired({ a: { limits: { windowPool: 20 } }, handleB: async () => whole(big) });
  try {
    const first = (await p.a.request({})).body!.getReader();
    await first.read(); await settle();
    const second = (await p.a.request({})).body!.getReader();
    await second.read(); await settle();
    // The first took 15 of 20 from the pool and returned one by reading; the second gets what is left.
    const secondId = (JSON.parse(p.sent.a.filter((f): f is string => typeof f === "string" && f.includes('"open"'))[1]!) as { id: string }).id;
    const grantedTo = (id: string) => credits(p.sent.a).filter((m) => m.id === id).reduce((n, m) => n + m.n!, 0);
    const cut = grantedTo(secondId);
    expect(cut).toBeLessThan(16);
    expect(p.a.pool()).toBeLessThanOrEqual(20);
    await first.cancel(); await settle();
    // The second reader is not reading, but its window may now be filled from the pool the first gave back.
    // Granted 17 in all: the chunk it read and a full window of 16 held, 15 of them from the pool.
    expect(grantedTo(secondId)).toBe(17);
    expect(p.a.pool()).toBe(15);
    await second.cancel(); await settle();
    expect(p.a.pool()).toBe(0);
  } finally { p.close(); }
});

test("a body nobody reads gets no credit and no data", async () => {
  const p = wired({ handleB: async () => new Response(pattern(10 * CHUNK)) });
  try {
    const response = await p.a.request({});
    await settle();
    expect(credits(p.sent.a)).toEqual([]);
    expect(p.sent.b.filter(isData)).toEqual([]);
    expect(p.a.pool()).toBe(0);
    await response.body!.cancel();
  } finally { p.close(); }
});

/** One channel end whose peer is the test itself: frames it sends are logged, frames are handed to it by hand. */
function lone(opts: { handler?: Handler; limits?: ChannelOptions["limits"] } = {}) {
  const sent: Frame[] = [];
  let closed = false;
  const c = new PackageChannel((f) => sent.push(f), opts.handler ?? (async () => new Response()), "a", () => { closed = true; }, opts.limits ? { limits: opts.limits } : {});
  const binary = (id: string, payload: Uint8Array, kind = 0x01) => {
    const f = new Uint8Array(18 + payload.length);
    f[0] = kind; f[1] = id.charCodeAt(0); f.set(Buffer.from(id.slice(2).replaceAll("-", ""), "hex"), 2); f.set(payload, 18);
    return f;
  };
  return { c, sent, binary, closed: () => closed };
}
/** Opens a request on `lone`'s channel and answers it: the id and the response, whose body nobody has read yet. */
async function answered(l: ReturnType<typeof lone>) {
  const pending = l.c.request({});
  const id = (JSON.parse(l.sent[0] as string) as { id: string }).id;
  l.c.receive(JSON.stringify({ kind: "response", id, status: 200, headers: [] }));
  return { id, response: await pending };
}

test("data without credit closes the channel", async () => {
  const l = lone();
  const { id, response } = await answered(l);
  l.c.receive(l.binary(id, new Uint8Array([1, 2, 3])));
  expect(l.closed()).toBe(true);
  expect((await rejection(response.text()))?.message).toMatch(/without credit/);
});

test("data beyond the credit given closes the channel", async () => {
  const l = lone();
  const { id, response } = await answered(l);
  const reader = response.body!.getReader();
  const first = reader.read();
  await tick();
  const given = credits(l.sent).reduce((n, m) => n + m.n!, 0);
  expect(given).toBe(16);
  for (let i = 0; i < given; i++) l.c.receive(l.binary(id, new Uint8Array([i])));
  expect((await first).value).toEqual(new Uint8Array([0]));
  expect(l.closed()).toBe(false);
  l.c.receive(l.binary(id, new Uint8Array([99])));
  expect(l.closed()).toBe(true);
});

test("credit past the window or with a bad count closes the channel", async () => {
  for (const [frame, why] of [[{ n: 17 }, /beyond the window/], [{ n: 0 }, /invalid stream credit/], [{ n: 1.5 }, /invalid stream credit/], [{}, /invalid stream credit/], [{ n: "4" }, /invalid stream credit/]] as const) {
    const l = lone();
    const pending = l.c.request({}, new Response("body").body);
    const id = (JSON.parse(l.sent[0] as string) as { id: string }).id;
    if ("n" in frame && frame.n === 17) {
      // Sixteen in two frames is the window; one more is past it.
      l.c.receive(JSON.stringify({ kind: "credit", id, n: 10 })); l.c.receive(JSON.stringify({ kind: "credit", id, n: 6 }));
      expect(l.closed()).toBe(false);
      l.c.receive(JSON.stringify({ kind: "credit", id, n: 1 }));
    } else l.c.receive(JSON.stringify({ kind: "credit", id, ...frame }));
    expect(l.closed()).toBe(true);
    expect((await rejection(pending))?.message).toMatch(why);
  }
});

test("a malformed binary frame or the old base64 data frame closes the channel", async () => {
  const cases: [string, (l: ReturnType<typeof lone>, id: string) => void, RegExp][] = [
    ["empty payload", (l, id) => l.c.receive(l.binary(id, new Uint8Array(0))), /invalid body frame/],
    ["too short", (l) => l.c.receive(new Uint8Array(10).fill(1)), /invalid body frame/],
    ["too long", (l, id) => l.c.receive(l.binary(id, new Uint8Array(CHUNK + 1))), /invalid body frame/],
    ["unknown kind", (l, id) => l.c.receive(l.binary(id, new Uint8Array(4), 0x02)), /invalid body frame/],
    ["bad id prefix", (l, id) => l.c.receive(l.binary(`c${id.slice(1)}`, new Uint8Array(4))), /invalid body frame/],
    ["base64 text", (l, id) => l.c.receive(JSON.stringify({ kind: "data", id, data: "AQID" })), /unknown channel frame/],
  ];
  for (const [what, inject, why] of cases) {
    const l = lone();
    const { id, response } = await answered(l);
    const reader = response.body!.getReader();
    const read = reader.read();
    await tick();
    inject(l, id);
    expect(l.closed(), what).toBe(true);
    expect((await rejection(read))?.message, what).toMatch(why);
  }
});
