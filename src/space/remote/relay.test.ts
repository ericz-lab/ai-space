import { afterEach, expect, test } from "bun:test";
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { connect as connectSocket, createServer as createSocketServer } from "node:net";
import { connect as connectTls } from "node:tls";
import { dnsAnswer, serveDns } from "./dns.ts";
import { type LinkState, RelayLink } from "./link.ts";
import { parseRelay, readLines, sendLine, spaceLabel } from "./protocol.ts";
import { addressKey, networkOf, Relay, type RelayOptions } from "./relay.ts";
import { serverName } from "./sni.ts";
import { Bucket, Held, Meter, splice } from "./splice.ts";
import { WINDOWS } from "../testing.ts";
import { testCertificate } from "./testing.ts";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { duplexPair } from "node:stream";
import { join } from "node:path";

const ZONE = "relay.test";
const tls = await testCertificate([`connect.${ZONE}`]);
const ends: (() => void)[] = [];
afterEach(() => { for (const end of ends.splice(0).reverse()) end(); });

async function relay(over: Partial<RelayOptions> = {}): Promise<Relay> {
  const r = new Relay({ zone: ZONE, listen: { host: "127.0.0.1", port: 0 }, tls, allows: () => true, ...over });
  await r.start(); ends.push(() => r.close());
  return r;
}

/** A Space whose entry says back what it hears. */
async function space(r: Relay, key = generateKeyPairSync("ed25519").privateKey, mute = false, way: { port?: number; proxy?: URL } = {}) {
  const path = join(await mkdtemp(join(tmpdir(), "e-")), "s");
  const entry = createSocketServer({ allowHalfOpen: !mute }, (c) => { c.on("error", () => c.destroy()); if (mute) c.resume(); else c.pipe(c); });
  await new Promise<void>((done, fail) => entry.once("error", (e) => fail(new Error(`no socket file at ${path}: ${e.message}`))).listen(path, done));
  const states: LinkState[] = [];
  const publicDer = createPublicKey(key).export({ format: "der", type: "spki" });
  const link = new RelayLink({ relay: { zone: ZONE, port: 443 }, key, publicDer, entry: () => path, onState: (s) => states.push(s), dial: { host: "127.0.0.1", port: way.port ?? r.port(), ca: tls.cert }, proxy: way.proxy, retryMs: 20 });
  link.start(); ends.push(() => { link.stop(); entry.close(); });
  await until(() => (states.at(-1)?.state ?? "connecting") !== "connecting");
  return { link, states, label: spaceLabel(publicDer), key };
}
// The Windows runner stalls for seconds now and then (.github/workflows/core.yml).
async function until(ok: () => boolean, ms = WINDOWS ? 15_000 : 4000): Promise<void> {
  for (const end = Date.now() + ms; !ok(); await Bun.sleep(5)) if (Date.now() > end) throw new Error(`did not happen in time: ${ok}`);
}
/** What a visitor's TLS begins with, as a client really sends it. */
async function hello(name: string): Promise<Buffer> {
  return await new Promise((done) => {
    const s = createSocketServer((c) => { c.once("data", (d: Buffer) => { done(d); c.destroy(); s.close(); }); c.on("error", () => {}); });
    s.listen(0, "127.0.0.1", () => { connectTls({ host: "127.0.0.1", port: (s.address() as { port: number }).port, servername: name }).on("error", () => {}); });
  });
}
/** Sends `bytes` to the relay and collects what comes back until it closes or `want` bytes are here. */
async function visit(port: number, parts: Uint8Array[], want: number): Promise<Buffer> {
  const got: Buffer[] = []; let size = 0;
  return await new Promise((done, fail) => {
    const finish = () => done(Buffer.concat(got));
    Bun.connect({ hostname: "127.0.0.1", port, socket: { data(s, d) { got.push(Buffer.from(d)); size += d.length; if (size >= want) { s.end(); finish(); } }, close: finish, error: (_s, e) => fail(e) } })
      .then(async (s) => { for (const p of parts) { let at = 0; while (at < p.length) { const n = s.write(p.subarray(at)); at += Math.max(0, n); if (n <= 0) await Bun.sleep(1); if (s.readyState <= 0) return; } await Bun.sleep(2); } }, fail);
  });
}

test("the name of a real ClientHello is read, whole, in pieces and cut over records", async () => {
  const bytes = await hello("ABC.relay.test");
  expect(serverName(bytes)).toBe("abc.relay.test");
  for (const n of [0, 1, 4, 5, 40, bytes.length - 1]) expect(serverName(bytes.subarray(0, n))).toBe("more");
  const body = bytes.subarray(5);
  const record = (b: Buffer) => Buffer.concat([Buffer.from([0x16, 3, 1, b.length >> 8, b.length & 255]), b]);
  expect(serverName(Buffer.concat([record(body.subarray(0, 3)), record(body.subarray(3, 50)), record(body.subarray(50))]))).toBe("abc.relay.test");
  expect(serverName(Buffer.from("GET / HTTP/1.1\r\n\r\n"))).toBeUndefined();
  for (let i = 0; i < 400; i++) { const b = Buffer.from(bytes); b[i % b.length] = (i * 7) & 255; expect(() => serverName(b)).not.toThrow(); }
});

test("a visitor's bytes reach the named Space and come back unchanged, and nobody else's do", async () => {
  const r = await relay(), a = await space(r);
  expect(a.states.at(-1)).toEqual({ state: "connected", host: `${a.label}.${ZONE}`, port: r.port() });
  const big = crypto.getRandomValues(new Uint8Array(60_000));
  for (const name of [`${a.label}.${ZONE}`, `app-0123.${a.label}.${ZONE}`]) {
    const first = await hello(name);
    const sent = Buffer.concat([first, ...Array(20).fill(big)]);
    expect((await visit(r.port(), [first, ...Array(20).fill(big)], sent.length)).equals(sent)).toBe(true);
  }
  expect((await visit(r.port(), [await hello(`${"a".repeat(20)}.${ZONE}`)], 1)).length).toBe(0);
  expect((await visit(r.port(), [await hello("elsewhere.test")], 1)).length).toBe(0);
  expect((await visit(r.port(), [Buffer.from("GET / HTTP/1.1\r\nHost: x\r\n\r\n")], 1)).length).toBe(0);
});

/** A proxy that leads to `to` whatever it is asked for, or says no; `asked` is what it heard. A port nothing listens on stands for a relay a network does not let through. */
async function httpProxy(to?: number): Promise<{ url: URL; asked: string[]; closed: number }> {
  const asked: string[] = [];
  const proxy = createSocketServer({ allowHalfOpen: true }, (c) => {
    c.on("error", () => c.destroy());
    c.once("data", (d) => {
      asked.push(d.toString());
      if (to === undefined) return void c.end("HTTP/1.1 403 Forbidden\r\n\r\nno");
      const up = connectSocket({ host: "127.0.0.1", port: to, allowHalfOpen: true }, () => { c.write("HTTP/1.1 200 Connection established\r\n\r\n"); c.pipe(up); up.pipe(c); });
      up.on("error", () => c.destroy()); c.on("close", () => up.destroy());
    });
  });
  const listen = (s: ReturnType<typeof createSocketServer>) => new Promise<number>((done) => s.listen(0, "127.0.0.1", () => done((s.address() as { port: number }).port)));
  const port = await listen(proxy), none = createSocketServer(), closed = await listen(none);
  await new Promise((done) => none.close(done));
  ends.push(() => proxy.close());
  return { url: new URL(`http://me:p%40ss@127.0.0.1:${port}`), asked, closed };
}

test("where only a proxy leads out, the Space and its visitors go through it", async () => {
  const r = await relay(), p = await httpProxy(r.port()), a = await space(r, undefined, false, { port: p.closed, proxy: p.url });
  expect(a.states.at(-1)).toMatchObject({ state: "connected" });
  expect(p.asked).toEqual([`CONNECT 127.0.0.1:${p.closed} HTTP/1.1\r\nHost: 127.0.0.1:${p.closed}\r\nProxy-Authorization: Basic ${btoa("me:p@ss")}\r\n\r\n`]);
  const big = Buffer.from(crypto.getRandomValues(new Uint8Array(200_000))), first = await hello(`${a.label}.${ZONE}`), sent = Buffer.concat([first, big]);
  expect((await visit(r.port(), [first, big], sent.length)).equals(sent)).toBe(true);
  expect(p.asked).toHaveLength(2);
  await until(() => a.link.open() === 0);
  a.link.stop();
  await until(() => r.labels().length === 0);
});

test("a relay that is reached without the proxy never sees it, and a proxy that says no is not the end", async () => {
  const r = await relay(), p = await httpProxy();
  await space(r, undefined, false, { proxy: p.url });
  expect(p.asked).toEqual([]);
  const tries: string[] = [];
  const link = new RelayLink({ relay: { zone: ZONE, port: 443 }, key: generateKeyPairSync("ed25519").privateKey, publicDer: new Uint8Array(), entry: () => undefined, onState: (s) => tries.push(s.state), dial: { host: "127.0.0.1", port: p.closed }, proxy: p.url, retryMs: 1 });
  link.start(); ends.push(() => link.stop());
  // Refused both ways, it goes on trying them in turns.
  await until(() => p.asked.length >= 2);
  expect(new Set(tries)).toEqual(new Set(["connecting"]));
  link.stop();
  const asked = p.asked.length;
  await Bun.sleep(80);
  expect(p.asked.length).toBe(asked);
});

test("cutting ends the open connections; new ones still come through", async () => {
  const r = await relay(), a = await space(r);
  const first = await hello(`${a.label}.${ZONE}`);
  let closed = false, back = 0;
  const s = await Bun.connect({ hostname: "127.0.0.1", port: r.port(), socket: { data(_s, d) { back += d.length; }, close() { closed = true; } } });
  s.write(first);
  // Open counts from the dial on; only what came back shows that the visitor is through.
  await until(() => back === first.length);
  a.link.cut();
  await until(() => closed);
  expect((await visit(r.port(), [first], first.length)).equals(first)).toBe(true);
});

test("a visitor cut while the Space still dials for it gets nothing, and is let go", async () => {
  const r = await relay({ openMs: 200 }), a = await space(r);
  let closed = false, back = 0;
  const s = await Bun.connect({ hostname: "127.0.0.1", port: r.port(), socket: { data(_s, d) { back += d.length; }, close() { closed = true; } } });
  s.write(await hello(`${a.label}.${ZONE}`));
  while (a.link.open() !== 1) await new Promise((done) => setImmediate(done));
  a.link.cut();
  await until(() => closed);
  expect(back).toBe(0);
});

test("a Space the relay does not allow is told so, and a name cannot be had with another key", async () => {
  const r = await relay({ allows: (label) => label === "nobody" });
  const a = await space(r);
  expect(a.states.at(-1)).toEqual({ state: "refused", reason: "not-allowed" });
  expect(r.labels()).toEqual([]);

  const open = await relay(), b = await space(open);
  const answers: string[] = [];
  const thief = connectTls({ host: "127.0.0.1", port: open.port(), servername: `connect.${ZONE}`, ca: tls.cert });
  thief.on("error", () => {});
  thief.on("data", (d: Buffer) => { answers.push(d.toString()); thief.write(`${JSON.stringify({ sig: Buffer.alloc(64).toString("base64url") })}\n`); });
  thief.write(`${JSON.stringify({ hello: "control", key: createPublicKey(b.key).export({ format: "der", type: "spki" }).toString("base64url") })}\n`);
  await new Promise((done) => thief.once("close", done));
  expect(answers.join("")).not.toContain('"ok"');
  expect(open.labels()).toEqual([b.label]);
});

test("a Space comes back by itself, and its proofs are shown only while it asks for them", async () => {
  const r = await relay(), a = await space(r);
  const proof = "x".repeat(43);
  await a.link.prove([proof]);
  expect(r.proofs(`_acme-challenge.${a.label}.${ZONE}`)).toEqual([proof]);
  expect(r.proofs(`_acme-challenge.${"b".repeat(20)}.${ZONE}`)).toEqual([]);
  await a.link.prove([]);
  expect(r.proofs(`_acme-challenge.${a.label}.${ZONE}`)).toEqual([]);
  const before = a.states.length;
  (r as unknown as { spaces: Map<string, { control: { destroy(): void } }> }).spaces.get(a.label)!.control.destroy();
  await until(() => a.states.length > before && a.states.at(-1)?.state === "connected");
});

test("a token opens one visitor once, and none is taken from a stranger", async () => {
  const r = await relay({ openMs: 200 });
  const s = connectTls({ host: "127.0.0.1", port: r.port(), servername: `connect.${ZONE}`, ca: tls.cert });
  s.on("error", () => {});
  s.write(`${JSON.stringify({ hello: "data", token: "guess" })}\nhello`);
  let got = ""; s.on("data", (d: Buffer) => { got += d.toString(); });
  await new Promise((done) => s.once("close", done));
  expect(got).toBe("");
});

test("the meter lets a burst through and then holds to its rate", () => {
  let now = 0;
  const m = new Meter(1000, 5000, () => now);
  expect(m.take(5000)).toBe(0);
  expect(m.take(1000)).toBe(1000);
  now = 2000;
  expect(m.take(1000)).toBe(0);
});

const query = (name: string, type: number, id = 7) => Buffer.concat([Buffer.from([0, id, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0]), ...name.split(".").map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l)])), Buffer.from([0, 0, type, 0, 1])]);

test("the name server answers for its zone alone and never throws on noise", async () => {
  const zone = { zone: ZONE, address: "192.0.2.7", nameServer: "ns.test", proofs: (n: string) => (n === `_acme-challenge.a.${ZONE}` ? ["one", "two"] : []) };
  const a = dnsAnswer(query(`App.A.${ZONE}`, 1), zone)!;
  expect([a[3]! & 15, a.readUInt16BE(6), [...a.subarray(-4)]]).toEqual([0, 1, [192, 0, 2, 7]]);
  expect(dnsAnswer(query(`_acme-challenge.a.${ZONE}`, 16), zone)!.readUInt16BE(6)).toBe(2);
  const none = dnsAnswer(query(`a.${ZONE}`, 28), zone)!;
  expect([none[3]! & 15, none.readUInt16BE(6), none.readUInt16BE(8)]).toEqual([0, 0, 1]);
  expect(dnsAnswer(query("example.com", 1), zone)![3]! & 15).toBe(5);
  for (let i = 0; i < 500; i++) { const b = crypto.getRandomValues(new Uint8Array(i % 60)); expect(() => dnsAnswer(b, zone)).not.toThrow(); }
  const s = await serveDns(zone, { host: "127.0.0.1", port: 0 });
  ends.push(s.close);
  const { Resolver } = await import("node:dns/promises");
  const resolver = new Resolver(); resolver.setServers([`127.0.0.1:${s.port}`]);
  expect((await resolver.resolveTxt(`_acme-challenge.a.${ZONE}`)).flat().sort()).toEqual(["one", "two"]);
  expect(await resolver.resolve4(`x.y.${ZONE}`)).toEqual(["192.0.2.7"]);
});

test("a relay's address is a domain, with a port or 443", () => {
  expect(parseRelay("Relay.Example.com:8443")).toEqual({ zone: "relay.example.com", port: 8443 });
  expect(parseRelay("relay.example.com")).toEqual({ zone: "relay.example.com", port: 443 });
  for (const bad of ["", "localhost", "https://relay.example.com", "a..b", "a.b:0", "a.b:99999", "a.b/x"]) expect(parseRelay(bad)).toBeUndefined();
});

/** Opens `n` visitors that say their first message and then nothing; how many the relay still holds is `held()`. */
async function knock(r: Relay, name: string, n: number) {
  const bytes = await hello(name); let left = n;
  const all = Array.from({ length: n }, () => { const c = connectSocket({ host: "127.0.0.1", port: r.port() }, () => c.write(bytes)); c.on("error", () => {}); c.on("close", () => { left--; }); c.resume(); return c; });
  ends.push(() => { for (const c of all) c.destroy(); });
  return { all, held: () => left };
}

test("one address holds only its share of a Space, and a visitor that stays silent loses its place", async () => {
  const r = await relay({ openMs: 200, limits: { streamsPerVisitor: 5 } }), a = await space(r, undefined, true);
  const k = await knock(r, `x.${a.label}.${ZONE}`, 12);
  await until(() => k.held() === 5);
  expect(a.link.open()).toBeLessThanOrEqual(5);
  await until(() => k.held() === 0);
  await until(() => a.link.open() === 0);
});

test("knocking and running does not make the Space dial without end", async () => {
  const r = await relay({ limits: { visits: [0, 20] } }), a = await space(r);
  const bytes = await hello(`${a.label}.${ZONE}`);
  let most = 0; const look = setInterval(() => { most = Math.max(most, a.link.open()); }, 1); ends.push(() => clearInterval(look));
  await Promise.all(Array.from({ length: 200 }, () => new Promise<void>((done) => { const c = connectSocket({ host: "127.0.0.1", port: r.port() }, () => c.write(bytes, () => c.destroy())); c.on("error", () => {}); c.on("close", () => done()); })));
  await Bun.sleep(100);
  expect(most).toBeLessThanOrEqual(20);
  await until(() => a.link.open() === 0);
  expect((r as unknown as { waiting: Map<string, unknown> }).waiting.size).toBe(0);
});

test("a caller gone before its answer does not disturb the name server", async () => {
  const s = await serveDns({ zone: ZONE, address: "192.0.2.1", nameServer: "ns.test", proofs: () => [] }, { host: "127.0.0.1", port: 0 }); ends.push(s.close);
  const q = Buffer.concat([Buffer.from([0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0]), ...ZONE.split(".").flatMap((l) => [Buffer.from([l.length]), Buffer.from(l)]), Buffer.from([0, 0, 1, 0, 1])]);
  for (let i = 0; i < 20; i++) { const c = await Bun.udpSocket({}); c.send(q, s.port, "127.0.0.1"); c.close(); }
  await Bun.sleep(30);
  const answered = await new Promise<number>((done) => { void Bun.udpSocket({ socket: { data: (c, d) => { done(d.length); c.close(); } } }).then((c) => c.send(q, s.port, "127.0.0.1")); });
  expect(answered).toBeGreaterThan(q.length);
});

test("a bucket lets a burst through and then its rate", () => {
  let now = 0;
  const b = new Bucket(2, 3, () => now);
  expect([b.take(), b.take(), b.take(), b.take(), b.full]).toEqual([true, true, true, false, false]);
  now = 500; expect([b.take(), b.take()]).toEqual([true, false]);
  now = 9000; expect(b.full).toBe(true);
});

test("the name server ends a caller that asks on and on, and answers \"anything\" with little", async () => {
  const zone = { zone: ZONE, address: "192.0.2.1", nameServer: "ns.test", proofs: () => ["p".repeat(43), "q".repeat(43)] };
  const q = Buffer.concat([Buffer.from([0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0]), ...ZONE.split(".").flatMap((l) => [Buffer.from([l.length]), Buffer.from(l)]), Buffer.from([0, 0, 255, 0, 1])]);
  expect(dnsAnswer(q, zone)!.length).toBeLessThan(q.length * 5);
  const s = await serveDns(zone, { host: "127.0.0.1", port: 0 }); ends.push(s.close);
  let got = 0;
  await new Promise<void>((done) => {
    const c = connectSocket({ host: "127.0.0.1", port: s.port }, () => { const one = Buffer.concat([Buffer.from([0, q.length]), q]); const timer = setInterval(() => c.write(one), 1); c.on("close", () => { clearInterval(timer); done(); }); });
    c.on("error", () => {}); c.on("data", (d) => { got += d.length; });
  });
  expect(got).toBeLessThanOrEqual(16 * 300);
});

test("a side that ended may still read, until nothing comes any more", async () => {
  const [far, a] = duplexPair({ allowHalfOpen: true }), [near, b] = duplexPair({ allowHalfOpen: true });
  let over = false, got = "";
  splice(a, b, { onClose: () => { over = true; }, halfOpenMs: 80 });
  far.on("data", (d) => { got += d; }); far.on("error", () => {}); near.on("error", () => {}); near.resume();
  far.end();
  for (let i = 0; i < 5; i++) { await Bun.sleep(30); near.write("x"); }
  expect([over, got]).toEqual([false, "xxxx".padEnd(got.length, "x")]);
  await until(() => over);
});

/** What the relay says to a Space before and after it comes in, on a connection the test keeps. */
async function control(r: Relay, key = generateKeyPairSync("ed25519").privateKey) {
  const { sign } = await import("node:crypto"), { challengeText } = await import("./protocol.ts");
  const publicDer = createPublicKey(key).export({ format: "der", type: "spki" }), said: Record<string, unknown>[] = [];
  let gone = false;
  const s = connectTls({ host: "127.0.0.1", port: r.port(), servername: `connect.${ZONE}`, ca: tls.cert });
  s.on("error", () => {}); s.on("close", () => { gone = true; }); s.on("end", () => s.destroy());
  s.once("secureConnect", () => sendLine(s, { hello: "control", key: publicDer.toString("base64url") }));
  readLines(s, (m) => { if (typeof m.challenge === "string") sendLine(s, { sig: sign(null, challengeText(`connect.${ZONE}`, m.challenge), key).toString("base64url") }); else said.push(m); });
  ends.push(() => s.destroy());
  await until(() => said.length > 0 || gone);
  return { said, gone: () => gone, tell: (m: Record<string, unknown>) => sendLine(s, m), label: spaceLabel(publicDer), key };
}

test("an open relay takes so many new Spaces from one address, and says why it takes no more", async () => {
  const r = await relay({ allows: undefined, limits: { newPerAddress: 2 } });
  const a = await space(r), b = await space(r), c = await space(r);
  expect([a, b].map((s) => s.states.at(-1)?.state)).toEqual(["connected", "connected"]);
  expect(c.states.at(-1)).toEqual({ state: "refused", reason: "address" });
  // One it knows comes back whatever the day has seen.
  a.link.stop();
  await until(() => r.labels().length === 1);
  expect((await space(r, a.key)).states.at(-1)?.state).toBe("connected");
  expect(r.status().turnedAway).toEqual({ address: 1 });
});

test("an address that holds many Spaces gets no new one in, day after day", async () => {
  const r = await relay({ allows: undefined, limits: { spacesPerAddress: 1 } });
  await space(r);
  // The address behind the relay's own inner connection, not an empty one that everybody would share.
  expect([...(r as unknown as { spaces: Map<string, { from: string }> }).spaces.values()].map((s) => s.from)).toEqual(["127.0.0.1"]);
  expect((await space(r)).states.at(-1)).toEqual({ state: "refused", reason: "address" });
});

test("keys made in bulk are not even looked at after a while", async () => {
  const r = await relay({ allows: undefined, limits: { knocks: [0, 3], newPerAddress: 1 } });
  const all = []; for (let i = 0; i < 5; i++) all.push(await control(r));
  expect(all.map((c) => c.said[0]?.error ?? (c.said[0]?.ok ? "in" : "nothing"))).toEqual(["in", "address", "address", "nothing", "nothing"]);
  expect(r.status().turnedAway["too-often"]).toBe(2);
});

test("a refused Space is not heard again on the same connection", async () => {
  const { sign } = await import("node:crypto"), { challengeText } = await import("./protocol.ts");
  const r = await relay({ allows: undefined, limits: { spaces: 0 } }), key = generateKeyPairSync("ed25519").privateKey;
  const s = connectTls({ host: "127.0.0.1", port: r.port(), servername: `connect.${ZONE}`, ca: tls.cert }), said: Record<string, unknown>[] = [];
  s.allowHalfOpen = true; s.on("error", () => {}); ends.push(() => s.destroy());
  s.once("secureConnect", () => sendLine(s, { hello: "control", key: createPublicKey(key).export({ format: "der", type: "spki" }).toString("base64url") }));
  readLines(s, (m) => {
    if (typeof m.challenge !== "string") return void said.push(m);
    const sig = sign(null, challengeText(`connect.${ZONE}`, m.challenge), key).toString("base64url");
    for (let i = 0; i < 20; i++) sendLine(s, { sig });
  });
  await until(() => said.length > 0);
  await Bun.sleep(50);
  expect([said.map((m) => m.error), r.status().turnedAway]).toEqual([["full"], { full: 1 }]);
});

test("a new Space waits for a certificate the week does not have, and is told until when", async () => {
  const r = await relay({ allows: undefined, limits: { certificatesPerWeek: 1 } });
  const first = await space(r);
  await first.link.prove(["x".repeat(43)]);
  const next = await space(r), state = next.states.at(-1)!;
  expect(state).toEqual({ state: "refused", reason: "wait", at: expect.any(String) });
  const days = (Date.parse((state as { at: string }).at) - Date.now()) / 86_400_000;
  expect(days).toBeGreaterThan(6.9); expect(days).toBeLessThanOrEqual(7);
});

test("a Space whose share of the week went to another is told so when it asks, and its proof is not shown", async () => {
  let now = Date.now();
  const r = await relay({ limits: { certificatesPerWeek: 1 }, now: () => now });
  const late = await space(r);
  now += 25 * 3600_000;
  const quick = await space(r);
  await quick.link.prove(["x".repeat(43)]);
  await expect(late.link.prove(["y".repeat(43)])).rejects.toThrow("no certificate to give this week");
  expect(r.proofs(`_acme-challenge.${late.label}.${ZONE}`)).toEqual([]);
  await late.link.prove([]);
});

test("a Space blocked while it is here is let go with its visitors, and does not come back", async () => {
  const blocked = new Set<string>();
  const r = await relay({ blocks: (l) => blocked.has(l) }), a = await space(r), b = await space(r);
  const k = await knock(r, `${a.label}.${ZONE}`, 2), other = await knock(r, `${b.label}.${ZONE}`, 1);
  await until(() => a.link.open() === 2 && b.link.open() === 1);
  blocked.add(a.label); r.recheck();
  await until(() => k.held() === 0 && a.states.at(-1)?.state === "refused");
  expect(a.states.at(-1)).toEqual({ state: "refused", reason: "blocked" });
  expect([r.labels(), other.held()]).toEqual([[b.label], 1]);
  expect((await space(r, a.key)).states.at(-1)).toEqual({ state: "refused", reason: "blocked" });
});

test("one taken off the list is let go; a list that cannot be read changes nothing for who is here", async () => {
  let list: Set<string> | undefined;
  const key = generateKeyPairSync("ed25519").privateKey, name = spaceLabel(createPublicKey(key).export({ format: "der", type: "spki" }));
  list = new Set([name]);
  const r = await relay({ allows: (l) => list?.has(l) }), a = await space(r, key);
  list = undefined; r.recheck();
  expect(r.labels()).toEqual([name]);
  expect((await space(r)).states.at(-1)).toEqual({ state: "refused", reason: "not-allowed" });
  list = new Set(); r.recheck();
  await until(() => a.states.at(-1)?.state === "refused");
  expect(r.labels()).toEqual([]);
});

test("a Space that used its month up is slowed down, not cut off, and hears of it", async () => {
  const r = await relay({ limits: { bytesPerMonth: 100_000, slowBytesPerSecond: 6_000_000, slowBurstBytes: 1, streamsWhenSlow: 1 } });
  const c = await control(r), a = await space(r);
  const first = await hello(`${a.label}.${ZONE}`), sent = Buffer.concat([first, Buffer.alloc(1_500_000)]);
  // More than one read brings (512 KB at most, on Linux): the pace holds back those after the first.
  const pass = async () => { const from = performance.now(); expect((await visit(r.port(), [sent], sent.length)).length).toBe(sent.length); const took = performance.now() - from; await until(() => r.status().streams.now === 0); return took; };
  await pass();
  const slowed = await pass();
  expect(slowed).toBeGreaterThan(150);
  const mine = r.status().each.find((e) => e.label === a.label)!;
  expect([mine.slow, mine.bytes >= sent.length * 4]).toEqual([true, true]);
  // One visitor at a time is let through now.
  const k = await knock(r, `${a.label}.${ZONE}`, 3);
  await until(() => k.held() === 1);
  (r as unknown as { ping(): void }).ping();
  await until(() => c.said.some((m) => m.ping));
  expect(c.said.find((m) => m.ping)!.use).toEqual({ bytes: 0, of: 100_000, slow: false, until: expect.stringMatching(/-01T00:00:00\.000Z$/) });
});

test("hanging up and coming back gives a Space nothing it had used up", async () => {
  const r = await relay({ limits: { visitsPerSpace: [0, 2] } }), a = await space(r);
  const bytes = await hello(`${a.label}.${ZONE}`);
  for (let i = 0; i < 2; i++) expect((await visit(r.port(), [bytes], bytes.length)).length).toBe(bytes.length);
  a.link.stop();
  const again = await space(r, a.key);
  expect(again.states.at(-1)?.state).toBe("connected");
  expect((await visit(r.port(), [bytes], 1)).length).toBe(0);
});

test("the relay as a whole takes so many visitors, and so many connections", async () => {
  const r = await relay({ limits: { streams: 2 } }), a = await space(r), b = await space(r);
  const one = await knock(r, `${a.label}.${ZONE}`, 2);
  await until(() => r.status().streams.now === 2);
  const two = await knock(r, `${b.label}.${ZONE}`, 1);
  await until(() => two.held() === 0);
  expect([one.held(), r.status().turnedAway["relay-busy"]]).toEqual([2, 1]);
  const small = await relay({ limits: { connections: 1 } });
  const c = await knock(small, `x.${ZONE}`, 3);
  await until(() => c.held() <= 1);
  expect(small.status().turnedAway["relay-busy"]).toBeGreaterThanOrEqual(1);
});

test("a relay that holds too much memory lets no visitor in, and Spaces still", async () => {
  const r = await relay({ limits: { memoryBytes: 1 } }), a = await space(r);
  (r as unknown as { look(): void }).look();
  const bytes = await hello(`${a.label}.${ZONE}`);
  expect((await visit(r.port(), [bytes], 1)).length).toBe(0);
  expect(r.status().turnedAway).toEqual({ "relay-busy": 1 });
  expect((await space(r)).states.at(-1)?.state).toBe("connected");
});

test("a Space is visited from so many networks a day", async () => {
  let now = Date.now();
  const r = await relay({ limits: { networksPerDay: 1 }, now: () => now }), a = await space(r);
  const bytes = await hello(`${a.label}.${ZONE}`), come = async () => (await visit(r.port(), [bytes], bytes.length)).length > 0;
  const seen = (r as unknown as { traffic: Map<string, { networks: Set<string> }> }).traffic.get(a.label)!.networks;
  seen.add("198.51.100");
  expect(await come()).toBe(false);
  expect(r.status().turnedAway["too-many-networks"]).toBe(1);
  now += 86_400_000;
  expect(await come()).toBe(true);
  // The one it knows is let in however many there are.
  seen.add("198.51.100");
  expect(await come()).toBe(true);
  expect(r.status().each[0]!.networksToday).toBe(2);
});

test("an address is counted by its line, a visitor's network by the wider one", () => {
  expect([addressKey("203.0.113.9"), addressKey("::ffff:203.0.113.9"), addressKey("2001:db8:1:2:aaaa::1"), addressKey("2001:db8::1")]).toEqual(["203.0.113.9", "203.0.113.9", "2001:db8:1:2::", "2001:db8:0:0::"]);
  expect([networkOf("203.0.113.9"), networkOf("2001:db8:1:2::")]).toEqual(["203.0.113", "2001:db8:1::"]);
});

test("what nobody reads is bounded: past the limit the one that stood still longest goes, and so does one that never moves", () => {
  let now = 0;
  const h = new Held(100, () => now), gone: string[] = [];
  const add = (name: string, bytes: number) => { const by = {}; h.add(by, () => bytes, () => gone.push(name)); return by; };
  add("a", 40); now = 1000; const b = add("b", 40);
  expect([gone, h.bytes]).toEqual([[], 80]);
  add("c", 40);
  expect([gone, h.bytes]).toEqual([["a"], 80]);
  h.drop(b); expect(h.bytes).toBe(40);
  let grown = 10; h.add({}, () => grown, () => gone.push("d"));
  grown = 30; h.recount();
  expect([gone, h.bytes]).toEqual([["a"], 70]);
  now = 61_000; h.sweep(60_000);
  expect([gone, h.bytes]).toEqual([["a", "c", "d"], 0]);
});

test("a visitor that does not read is let go once the relay holds too much for it", async () => {
  const r = await relay({ limits: { heldBytes: 200_000 } }), path = join(await mkdtemp(join(tmpdir(), "e-")), "s");
  const entry = createSocketServer((c) => { c.on("error", () => c.destroy()); c.once("data", () => c.write(Buffer.alloc(30_000_000))); });
  await new Promise<void>((done) => entry.listen(path, done));
  const key = generateKeyPairSync("ed25519").privateKey, publicDer = createPublicKey(key).export({ format: "der", type: "spki" });
  const link = new RelayLink({ relay: { zone: ZONE, port: 443 }, key, publicDer, entry: () => path, onState: () => {}, dial: { host: "127.0.0.1", port: r.port(), ca: tls.cert } });
  link.start(); ends.push(() => { link.stop(); entry.close(); });
  await until(() => r.labels().length === 1);
  const bytes = await hello(`${spaceLabel(publicDer)}.${ZONE}`), s = connectSocket({ host: "127.0.0.1", port: r.port() }, () => s.write(bytes));
  s.on("error", () => {}); s.once("data", () => s.pause()); ends.push(() => s.destroy());
  await until(() => r.status().streams.now === 1);
  await until(() => r.status().streams.now === 0);
  expect(r.status().heldBytes).toBeLessThanOrEqual(200_000);
});
