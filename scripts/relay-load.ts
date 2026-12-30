#!/usr/bin/env bun
/**
 * What a relay costs (docs/remote.md#what-one-machine-holds): starts one in a process of its own, joins Spaces to it,
 * opens visitors' connections, and prints the relay's memory at each step, per idle Space and per open connection.
 *
 *   bun scripts/relay-load.ts [--spaces 200] [--streams 600] [--stalled 200] [--megabytes 200]
 *
 * Everything is on this machine; nothing outside it is asked. It takes about ten seconds. `openssl` makes the
 * certificate.
 */
import { $ } from "bun";
import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as connectTls, type TLSSocket } from "node:tls";
import { parseArgs } from "node:util";
import { challengeText, readLines, sendLine, spaceLabel } from "../src/space/remote/protocol.ts";
import { Relay, RELAY_LIMITS } from "../src/space/remote/relay.ts";

const ZONE = "relay.test", CONNECT = `connect.${ZONE}`, MB = 1024 * 1024;
type Cost = { rss: number; cpuMs: number };

if (process.argv[2] === "--relay") {
  const dir = process.argv[3]!;
  const relay = new Relay({
    zone: ZONE, listen: { host: "127.0.0.1", port: 0 }, allows: () => true,
    tls: { key: await Bun.file(join(dir, "k")).text(), cert: await Bun.file(join(dir, "c")).text() },
    // One address plays everybody, so what bounds an address is out of the way, and so is the pace. What visitors that do not read may hold stays.
    limits: { spaces: 1e5, certificatesPerWeek: 1e5, streams: 1e5, connections: 1e5, streamsPerSpace: 1e5, streamsPerVisitor: 1e5, streamsPerAddress: 1e6, arrivals: [1e6, 1e6], visits: [1e6, 1e6], visitsPerSpace: [1e6, 1e6], knocks: [1e6, 1e6], bytesPerSecond: 1e12, burstBytes: 1e12, lineBytesPerSecond: 1e12 },
  });
  await relay.start();
  process.on("message", () => { Bun.gc(true); const c = process.cpuUsage(); process.send!({ rss: process.memoryUsage.rss(), cpuMs: (c.user + c.system) / 1000 } satisfies Cost); });
  process.send!({ port: relay.port() });
} else await drive();

async function drive(): Promise<void> {
  const { values } = parseArgs({ args: process.argv.slice(2), options: { spaces: { type: "string", default: "200" }, streams: { type: "string", default: "600" }, stalled: { type: "string", default: "200" }, megabytes: { type: "string", default: "200" } } });
  const want = { spaces: Number(values.spaces), streams: Number(values.streams), stalled: Number(values.stalled), megabytes: Number(values.megabytes) };
  const dir = await mkdtemp(join(tmpdir(), "relay-load-"));
  await $`openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout ${dir}/k -out ${dir}/c -days 2 -subj /CN=load -addext subjectAltName=DNS:${CONNECT}`.quiet();
  const ca = await Bun.file(join(dir, "c")).text();
  let port = 0, answer: ((c: Cost) => void) | undefined;
  const child = Bun.spawn([process.execPath, import.meta.path, "--relay", dir], { stdio: ["ignore", "inherit", "inherit"], ipc: (m: { port: number } | Cost) => { if ("port" in m) port = m.port; else answer?.(m); } });
  const cost = async (): Promise<Cost> => { await Bun.sleep(700); return await new Promise((done) => { answer = done; child.send("cost"); }); };
  const all: Socket[] = [];
  try {
    while (!port) await Bun.sleep(20);
    const empty = await cost();
    show("empty", empty);

    const labels: string[] = [];
    let quiet = false;
    const dial = (): TLSSocket => { const s = connectTls({ host: "127.0.0.1", port, servername: CONNECT, ca }); s.on("error", () => s.destroy()); s.setNoDelay(true); all.push(s); return s; };
    await inTurns(want.spaces, 20, async () => {
      const key = generateKeyPairSync("ed25519").privateKey, der = createPublicKey(key).export({ format: "der", type: "spki" });
      const s = dial();
      s.once("secureConnect", () => sendLine(s, { hello: "control", key: der.toString("base64url") }));
      await new Promise<void>((done) => readLines(s, (m) => {
        if (typeof m.challenge === "string") sendLine(s, { sig: sign(null, challengeText(CONNECT, m.challenge), key).toString("base64url") });
        else if (m.ok) { labels.push(spaceLabel(der)); done(); }
        else if (m.ping) sendLine(s, { pong: 1 });
        else if (typeof m.open === "string") {
          // The Space's end says back what it hears, or sends and sends to a visitor that does not read.
          const d = dial(), token = m.open;
          d.once("secureConnect", () => { sendLine(d, { hello: "data", token }); if (quiet) { d.write(Buffer.alloc(8 * MB)); d.resume(); } else d.pipe(d); });
        }
      }));
    });
    const idle = await cost();
    show(`${want.spaces} idle Spaces`, idle, `${kb((idle.rss - empty.rss) / want.spaces)} a Space`);

    const hellos = new Map<string, Buffer>();
    const visit = async (i: number, read: boolean): Promise<Socket> => {
      const name = `${labels[i % labels.length]}.${ZONE}`;
      if (!hellos.has(name)) hellos.set(name, await hello(name));
      const bytes = hellos.get(name)!, s = connect({ host: "127.0.0.1", port });
      s.on("error", () => s.destroy()); all.push(s);
      s.write(bytes);
      if (!read) { s.once("data", () => s.pause()); await Bun.sleep(5); return s; }
      await new Promise<void>((done) => { let got = 0; s.on("data", (d) => { got += d.length; if (got >= bytes.length) done(); }); });
      return s;
    };
    const visitors = await inTurns(want.streams, 20, (i) => visit(i, true));
    const opened = await cost();
    show(`${want.streams} open connections`, opened, `${kb((opened.rss - idle.rss) / want.streams)} a connection, ${((opened.cpuMs - idle.cpuMs) / want.streams).toFixed(1)} ms of processor to open one`);

    const from = performance.now(), size = 256 * 1024, times = Math.ceil((want.megabytes * MB) / size / 10);
    await Promise.all(visitors.slice(0, 10).map(async (s) => {
      let due = size * times;
      const back = new Promise<void>((done) => s.on("data", (d) => { due -= d.length; if (due <= 0) done(); }));
      const chunk = Buffer.alloc(size);
      for (let i = 0; i < times; i++) if (!s.write(chunk)) await new Promise((done) => s.once("drain", done));
      await back;
    }));
    const seconds = (performance.now() - from) / 1000, moved = await cost();
    show(`${want.megabytes} MB there and back`, moved, `${((want.megabytes * 2) / seconds).toFixed(0)} MB/s, ${((moved.cpuMs - opened.cpuMs) / (want.megabytes * 2) * 1024 / 1000).toFixed(1)} s of processor for 1 GB`);

    quiet = true;
    await inTurns(want.stalled, 20, (i) => visit(i, false));
    const stalled = await cost();
    show(`${want.stalled} visitors that do not read`, stalled, `${((stalled.rss - moved.rss) / MB).toFixed(0)} MB for all; the relay lets the oldest go past ${RELAY_LIMITS.heldBytes / MB} MB`);
  } finally {
    for (const s of all) s.destroy();
    child.kill();
    await rm(dir, { recursive: true, force: true });
  }
}

/** Runs `n` jobs, `width` at a time. */
async function inTurns<T>(n: number, width: number, job: (i: number) => Promise<T>): Promise<T[]> {
  const out: T[] = []; let next = 0;
  await Promise.all(Array.from({ length: width }, async () => { while (next < n) { const i = next++; out[i] = await job(i); } }));
  return out;
}
/** What a visitor's TLS begins with, as a client really sends it. */
async function hello(name: string): Promise<Buffer> {
  return await new Promise((done) => {
    const s = createServer((c) => { c.once("data", (d: Buffer) => { done(d); c.destroy(); s.close(); }); c.on("error", () => {}); });
    s.listen(0, "127.0.0.1", () => { connectTls({ host: "127.0.0.1", port: (s.address() as { port: number }).port, servername: name }).on("error", () => {}); });
  });
}
function kb(n: number): string { return `${(n / 1024).toFixed(0)} KB`; }
function show(what: string, c: Cost, more = ""): void { console.log(`${what.padEnd(36)} ${(c.rss / MB).toFixed(0).padStart(5)} MB  ${more}`); }
