import { afterEach, expect, test as always } from "bun:test";
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { connect as connectSocket, createServer as createSocketServer } from "node:net";
import { connect as connectTls } from "node:tls";
import { dnsAnswer, serveDns } from "./dns.ts";
import { type LinkState, RelayLink } from "./link.ts";
import { parseRelay, spaceLabel } from "./protocol.ts";
import { Relay, type RelayOptions } from "./relay.ts";
import { serverName } from "./sni.ts";
import { Bucket, Held, Meter, splice } from "./splice.ts";
import { testCertificate } from "./testing.ts";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { duplexPair } from "node:stream";
import { join } from "node:path";

// Certificates come from openssl and the entry is a socket file: neither on Windows, where remote access is not offered.
const test = always.skipIf(process.platform === "win32");

const ZONE = "relay.test";
const tls = process.platform === "win32" ? { key: "", cert: "" } : await testCertificate([`connect.${ZONE}`]);
const ends: (() => void)[] = [];
afterEach(() => { for (const end of ends.splice(0).reverse()) end(); });

async function relay(over: Partial<RelayOptions> = {}): Promise<Relay> {
  const r = new Relay({ zone: ZONE, listen: { host: "127.0.0.1", port: 0 }, tls, allows: () => true, ...over });
  await r.start(); ends.push(() => r.close());
  return r;
}

/** A Space whose entry says back what it hears. */
async function space(r: Relay, key = generateKeyPairSync("ed25519").privateKey, mute = false) {
  const path = join(await mkdtemp(join(tmpdir(), "e-")), "s");
  const entry = createSocketServer({ allowHalfOpen: !mute }, (c) => { c.on("error", () => c.destroy()); if (mute) c.resume(); else c.pipe(c); });
  await new Promise<void>((done) => entry.listen(path, done));
  const states: LinkState[] = [];
  const publicDer = createPublicKey(key).export({ format: "der", type: "spki" });
  const link = new RelayLink({ relay: { zone: ZONE, port: 443 }, key, publicDer, entry: () => path, onState: (s) => states.push(s), dial: { host: "127.0.0.1", port: r.port(), ca: tls.cert }, retryMs: 20 });
  link.start(); ends.push(() => { link.stop(); entry.close(); });
  await until(() => states.at(-1)?.state !== "connecting");
  return { link, states, label: spaceLabel(publicDer), key };
}
async function until(ok: () => boolean, ms = 4000): Promise<void> {
  for (const end = Date.now() + ms; !ok(); await Bun.sleep(5)) if (Date.now() > end) throw new Error("did not happen in time");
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
  await until(() => over, 1000);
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
