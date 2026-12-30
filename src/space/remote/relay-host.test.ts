import { expect, test as always } from "bun:test";
import { mkdtemp, stat } from "node:fs/promises";
import { Resolver } from "node:dns/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostRelay, listedIn, quietLog, STATUS_SOCKET } from "./relay-host.ts";
import { testAuthority } from "./testing.ts";

// Certificates come from openssl and the entry is a socket file: neither on Windows, where remote access is not offered.
const test = always.skipIf(process.platform === "win32");

test("a relay gets its own certificate by its own name server, keeps it, and serves", async () => {
  const dir = await mkdtemp(join(tmpdir(), "h-")), zone = "relay.test";
  let dnsPort = 0; let proofs: string[] = [];
  const ca = await testAuthority(() => [`connect.${zone}`], () => proofs);
  const o = {
    zone, address: "192.0.2.7", nameServer: "ns.test", listen: { host: "127.0.0.1", port: 0 }, publicPort: 8443, dns: { host: "127.0.0.1", port: 0 }, dir, log: (l: string) => { dnsPort ||= Number(/name server .*:(\d+)$/.exec(l)?.[1] ?? 0); },
    acme: { directory: ca.directory, pollMs: 1, settleMs: 1, fetch: async (url: string, init?: RequestInit) => {
      // The authority looks the proof up as a real one does, by DNS.
      if (url.includes("/try/")) { const r = new Resolver(); r.setServers([`127.0.0.1:${dnsPort}`]); proofs = (await r.resolveTxt(`_acme-challenge.connect.${zone}`)).flat(); }
      return ca.fetch(url, init);
    } },
  };
  const first = await hostRelay(o);
  const at = await fetch(`https://127.0.0.1:${first.relay.port()}/`, { tls: { ca: ca.ca, serverName: `connect.${zone}` } } as RequestInit).then(() => "answered", (e) => (e as Error).message);
  expect(at).not.toMatch(/certificate/i);
  await first.close();
  const again = await hostRelay({ ...o, acme: { fetch: () => Promise.reject(new Error("asked again")) } });
  // Its status is for whoever may open the socket: this user.
  expect((await stat(join(dir, STATUS_SOCKET))).mode & 0o777).toBe(0o600);
  await again.close();
});

test("a list is read again when it changed, and one that is not there says nothing", async () => {
  const file = join(await mkdtemp(join(tmpdir(), "a-")), "spaces.txt");
  const allows = listedIn(file);
  expect(allows("a")).toBeUndefined();
  await Bun.write(file, "# mine\nabc # the Mac\n\n");
  expect([allows("abc"), allows("ab"), allows("")]).toEqual([true, false, false]);
});

test("strangers cannot make the relay fill the disk with its log", () => {
  let now = 0; const lines: string[] = [];
  const log = quietLog((l) => lines.push(l), () => now);
  for (let i = 0; i < 1000; i++) log(`${i}`);
  expect([lines.length, lines.at(-1)]).toEqual([60, "59"]);
  now = 61_000; log("later");
  expect(lines.slice(60)).toEqual(["[relay] 940 lines left out", "later"]);
});
