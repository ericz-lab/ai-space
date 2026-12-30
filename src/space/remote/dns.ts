import { type AddressInfo, createServer, type Server as TcpServer } from "node:net";

/**
 * The relay's own name server (docs/remote.md#names-and-certificates). The domain hands the relay's zone to it (one NS
 * record), and it answers two things: every name in the zone is at the relay's address, and `_acme-challenge.<space>.<zone>`
 * holds the proof that Space asked for, by which a certificate authority gives the Space a certificate for its own names.
 * So no Space and no relay needs a key to the domain.
 */

const A = 1, NS = 2, SOA = 6, TXT = 16, ANY = 255;
const TTL = 300, PROOF_TTL = 5;

export type DnsZone = {
  /** `relay.example.com`, lowercase, no dot at the end. */
  zone: string;
  /** The relay's public IPv4 address. */
  address: string;
  /** The server's own name, as the NS record at the parent says it. */
  nameServer: string;
  /** The TXT values at a name of the zone. */
  proofs: (name: string) => string[];
};

const labels = (name: string): Buffer => Buffer.concat([...name.split(".").filter(Boolean).map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l, "latin1")])), Buffer.from([0])]);
const u16 = (n: number) => Buffer.from([n >> 8, n & 255]);
const u32 = (n: number) => Buffer.from([n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255]);
const record = (name: Buffer, type: number, ttl: number, data: Buffer) => Buffer.concat([name, u16(type), u16(1), u32(ttl), u16(data.length), data]);

/** The answer to one query, or undefined for bytes that are none. */
export function dnsAnswer(query: Uint8Array, z: DnsZone): Buffer | undefined {
  const q = Buffer.from(query);
  if (q.length < 17 || (q[2]! & 0x80) || q.readUInt16BE(4) !== 1) return undefined;
  const names: string[] = [];
  let p = 12;
  for (;;) {
    const length = q[p];
    if (length === undefined || length > 63 || p + 1 + length > q.length) return undefined;
    p++;
    if (length === 0) break;
    names.push(q.toString("latin1", p, p + length)); p += length;
    if (p - 12 > 255) return undefined;
  }
  if (p + 4 > q.length) return undefined;
  const type = q.readUInt16BE(p), cls = q.readUInt16BE(p + 2);
  const question = q.subarray(12, p + 4), asked = q.subarray(12, p);
  const name = names.join(".").toLowerCase();
  const inside = name === z.zone || name.endsWith(`.${z.zone}`);
  const reply = (code: number, answers: Buffer[], authority: Buffer[] = []) => Buffer.concat([
    // The id, "a reply, with authority" and the caller's own opcode and recursion bit, then the counts.
    q.subarray(0, 2), Buffer.from([0x80 | (q[2]! & 0x79) | (inside ? 4 : 0), code]), u16(1), u16(answers.length), u16(authority.length), u16(0), question, ...answers, ...authority,
  ]);
  if ((q[2]! & 0x78) !== 0) return reply(4, []);
  if (!inside || cls !== 1) return reply(5, []);
  const soa = () => record(labels(z.zone), SOA, TTL, Buffer.concat([labels(z.nameServer), labels(`hostmaster.${z.zone}`), ...[1, 3600, 600, 86_400, PROOF_TTL].map(u32)]));
  const out: Buffer[] = [];
  // "Anything you have" gets one small record: a forged sender makes a name server a weapon by large answers.
  if (name === z.zone && (type === SOA || type === ANY)) out.push(soa());
  if (name === z.zone && type === NS) out.push(record(asked, NS, TTL, labels(z.nameServer)));
  if (type === TXT) for (const v of z.proofs(name)) out.push(record(asked, TXT, PROOF_TTL, Buffer.concat([Buffer.from([v.length]), Buffer.from(v, "latin1")])));
  if (type === A && !name.startsWith("_")) out.push(record(asked, A, TTL, Buffer.from(z.address.split(".").map(Number))));
  // Every name exists, so one without the kind asked for is an empty answer, not "no such name".
  return reply(0, out, out.length ? [] : [soa()]);
}

const TCP_MS = 5000, TCP_QUESTIONS = 16;

/** Answers on UDP and TCP at `host:port` until closed. */
export async function serveDns(zone: DnsZone, at: { host: string; port: number }): Promise<{ port: number; close: () => void }> {
  // Port 0 is one free for TCP, which another program may have for UDP: then the next one. Not the other way round:
  // Windows keeps whole rows of TCP ports for itself, and the next ones would be of the same row.
  for (let left = at.port === 0 ? 5 : 0; ; left--) {
    try { return await listen(zone, at); } catch (e) { if (left === 0) throw e; }
  }
}

async function listen(zone: DnsZone, at: { host: string; port: number }): Promise<{ port: number; close: () => void }> {
  const tcp: TcpServer = createServer((c) => {
    let held = Buffer.alloc(0), asked = 0;
    // A resolver asks once or twice and goes. One that keeps asking, or does not read, is ended.
    const late = setTimeout(() => c.destroy(), TCP_MS);
    c.on("close", () => clearTimeout(late));
    c.on("error", () => c.destroy());
    c.on("data", (chunk: Buffer) => {
      held = Buffer.concat([held, chunk]);
      if (held.length > 1024) return c.destroy();
      while (held.length >= 2 && held.length >= 2 + held.readUInt16BE(0)) {
        const size = held.readUInt16BE(0), a = dnsAnswer(held.subarray(2, 2 + size), zone);
        held = held.subarray(2 + size);
        if (!a || ++asked > TCP_QUESTIONS) return c.destroy();
        if (!c.write(Buffer.concat([u16(a.length), a]))) return c.destroy();
      }
    });
  });
  tcp.maxConnections = 50;
  await new Promise<void>((done, fail) => { tcp.once("error", fail); tcp.listen(at.port, at.host, done); });
  const { port } = tcp.address() as AddressInfo;
  try {
    const udp = await Bun.udpSocket({ hostname: at.host, port, socket: { error() { /* a caller that was gone before its answer came */ }, data(socket, data, port, address) { const a = dnsAnswer(data, zone); if (!a) return; try { socket.send(a, port, address); } catch { /* a sender that cannot be answered, such as port 0 */ } } } });
    return { port, close: () => { udp.close(); tcp.close(); } };
  } catch (e) { tcp.close(); throw e; }
}
