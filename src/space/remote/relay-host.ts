import { X509Certificate } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { chmod, mkdir, rm } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { decode, object, string } from "../decode.ts";
import { writeFileAtomic } from "../host-fs.ts";
import { type AcmeOptions, newKey, requestCertificate } from "./acme.ts";
import { serveDns } from "./dns.ts";
import { CONNECT_LABEL } from "./protocol.ts";
import { Relay, type RelayLimits } from "./relay.ts";
import { Bucket } from "./splice.ts";

/** Running a relay on a server (docs/remote.md#running-a-relay): its name server, its own certificate and the relay. */
export type RelayHostOptions = {
  zone: string;
  address: string;
  nameServer: string;
  listen: { host: string; port: number };
  publicPort: number;
  dns: { host: string; port: number };
  /** Where its account key and certificate are kept. */
  dir: string;
  /** A file of the Spaces' names that may connect, one a line, read each time; undefined lets every Space in. */
  allowFile?: string;
  /** A file of the Spaces that may not, written the same way; a change counts within seconds, also for those connected. */
  blockFile?: string;
  limits?: Partial<RelayLimits>;
  log: (line: string) => void;
  acme?: Pick<AcmeOptions, "directory" | "fetch" | "pollMs" | "settleMs">;
};

const certificateFile = object({ zone: string, key: string, cert: string });
const LOOK_MS = 6 * 3600_000;
const RETRY_MS = 30 * 60_000;

const RECHECK_MS = 5000;
/** The socket `space relay status` reads, in the relay's own directory: whoever may open that may see it. */
export const STATUS_SOCKET = "status.sock";

/**
 * Whether a name is in a list file: one a line, `#` begins a comment. The file is read again when it changed; undefined
 * while it cannot be read, so an editor that is just writing it changes nothing.
 */
export function listedIn(file: string): (label: string) => boolean | undefined {
  let read = "", names = new Set<string>();
  return (label) => {
    try {
      const { mtimeMs, size, ino } = statSync(file), now = `${mtimeMs} ${size} ${ino}`;
      if (now !== read) { names = new Set(readFileSync(file, "utf8").split("\n").map((l) => l.replace(/#.*/, "").trim()).filter(Boolean)); read = now; }
      return names.has(label);
    } catch { return undefined; }
  };
}

/** Writes 60 lines at once and one a minute after that, and says how many it left out: strangers make a relay talk, and its disk is small. */
export function quietLog(log: (line: string) => void, now: () => number = Date.now): (line: string) => void {
  const may = new Bucket(1 / 60, 60, now);
  let left = 0;
  return (line) => {
    if (!may.take()) { left++; return; }
    if (left) log(`[relay] ${left} lines left out`);
    left = 0; log(line);
  };
}

/** Tells who opens the socket how the relay stands, as one line of JSON. */
async function serveStatus(path: string, relay: Relay): Promise<Server> {
  await rm(path, { force: true });
  const server = createServer((c) => { c.on("error", () => c.destroy()); c.end(`${JSON.stringify(relay.status())}\n`); });
  await new Promise<void>((done, fail) => { server.once("error", fail); server.listen(path, done); });
  await chmod(path, 0o600);
  return server;
}

export async function hostRelay(options: RelayHostOptions): Promise<{ relay: Relay; dnsPort: number; close: () => Promise<void> }> {
  const o = { ...options, log: quietLog(options.log) };
  await mkdir(o.dir, { recursive: true, mode: 0o700 });
  const connectHost = `${CONNECT_LABEL}.${o.zone}`;
  let own: string[] = [], relay: Relay | undefined;
  const dns = await serveDns({ zone: o.zone, address: o.address, nameServer: o.nameServer, proofs: (name) => (name === `_acme-challenge.${connectHost}` ? own : relay?.proofs(name) ?? []) }, o.dns);
  o.log(`[relay] name server for ${o.zone} at ${o.dns.host}:${dns.port}`);

  const path = join(o.dir, "certificate.json"), accountPath = join(o.dir, "account.pem");
  const saved = async () => {
    try { const c = decode(await Bun.file(path).text(), certificateFile, path); return c.zone === o.zone ? c : undefined; } catch { return undefined; }
  };
  const request = async () => {
    if (!(await Bun.file(accountPath).exists())) await writeFileAtomic(accountPath, newKey(), { mode: 0o600 });
    const got = await requestCertificate({ accountKey: await Bun.file(accountPath).text(), names: [connectHost], prove: async (v) => { own = v; }, ...o.acme });
    await writeFileAtomic(path, JSON.stringify({ zone: o.zone, ...got }), { mode: 0o600 });
    o.log(`[relay] certificate for ${connectHost} until ${new X509Certificate(got.cert).validTo}`);
    return got;
  };
  const left = (cert: string) => { const c = new X509Certificate(cert), to = Date.parse(c.validTo); return (to - Date.now()) / (to - Date.parse(c.validFrom)); };

  let tls: { key: string; cert: string } | undefined = await saved();
  try { if (!tls || left(tls.cert) <= 0) tls = await request(); } catch (e) { dns.close(); throw e; }
  const blocked = o.blockFile ? listedIn(o.blockFile) : undefined;
  if (blocked && blocked("") === undefined) o.log(`[relay] ${o.blockFile} cannot be read: no space is blocked until it can`);
  let status: Server | undefined;
  try {
    relay = new Relay({
      zone: o.zone, listen: o.listen, publicPort: o.publicPort, tls, log: o.log, register: join(o.dir, "spaces.json"),
      ...(o.limits ? { limits: o.limits } : {}), ...(o.allowFile ? { allows: listedIn(o.allowFile) } : {}), ...(blocked ? { blocks: (l: string) => blocked(l) === true } : {}),
    });
    await relay.start();
    // A named pipe has no file permissions to keep it to this user, so there is no status on Windows.
    if (process.platform !== "win32") status = await serveStatus(join(o.dir, STATUS_SOCKET), relay);
  } catch (e) { dns.close(); await relay?.close(); throw e; }
  o.log(`[relay] listening on ${o.listen.host}:${relay.port()}, ${o.allowFile ? `for the spaces in ${o.allowFile}` : "for every space"}${o.blockFile ? `, but those in ${o.blockFile}` : ""}`);
  const look = setInterval(() => relay!.recheck(), RECHECK_MS);
  let timer: ReturnType<typeof setTimeout>;
  const renew = async () => {
    let next = LOOK_MS;
    if (left(tls!.cert) < 1 / 3) {
      try { tls = await request(); await relay!.setCertificate(tls); } catch (e) { next = RETRY_MS; o.log(`[relay] the certificate was not renewed: ${(e as Error).message}`); }
    }
    timer = setTimeout(() => void renew(), next);
  };
  timer = setTimeout(() => void renew(), 1000);
  return { relay, dnsPort: dns.port, close: async () => { clearTimeout(timer); clearInterval(look); status?.close(); dns.close(); await relay!.close(); } };
}
