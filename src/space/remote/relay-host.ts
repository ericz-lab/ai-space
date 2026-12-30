import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { decode, object, string } from "../decode.ts";
import { writeFileAtomic } from "../host-fs.ts";
import { type AcmeOptions, newKey, requestCertificate } from "./acme.ts";
import { serveDns } from "./dns.ts";
import { CONNECT_LABEL } from "./protocol.ts";
import { Relay } from "./relay.ts";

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
  log: (line: string) => void;
  acme?: Pick<AcmeOptions, "directory" | "fetch" | "pollMs" | "settleMs">;
};

const certificateFile = object({ zone: string, key: string, cert: string });
const LOOK_MS = 6 * 3600_000;
const RETRY_MS = 30 * 60_000;

/** The names in an allow file: one a line, `#` begins a comment. A file that is not there allows nobody. */
export function allowedIn(file: string): (label: string) => boolean {
  return (label) => {
    try { return label !== "" && readFileSync(file, "utf8").split("\n").some((l) => l.replace(/#.*/, "").trim() === label); } catch { return false; }
  };
}

export async function hostRelay(o: RelayHostOptions): Promise<{ relay: Relay; dnsPort: number; close: () => void }> {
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
  relay = new Relay({ zone: o.zone, listen: o.listen, publicPort: o.publicPort, tls, allows: o.allowFile ? allowedIn(o.allowFile) : () => true, log: o.log });
  await relay.start();
  o.log(`[relay] listening on ${o.listen.host}:${relay.port()}, ${o.allowFile ? `for the spaces in ${o.allowFile}` : "for every space"}`);
  let timer: ReturnType<typeof setTimeout>;
  const renew = async () => {
    let next = LOOK_MS;
    if (left(tls!.cert) < 1 / 3) {
      try { tls = await request(); await relay!.setCertificate(tls); } catch (e) { next = RETRY_MS; o.log(`[relay] the certificate was not renewed: ${(e as Error).message}`); }
    }
    timer = setTimeout(() => void renew(), next);
  };
  timer = setTimeout(() => void renew(), 1000);
  return { relay, dnsPort: dns.port, close: () => { clearTimeout(timer); relay!.close(); dns.close(); } };
}
