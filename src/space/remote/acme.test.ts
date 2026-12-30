import { expect, test as always } from "bun:test";
import { createPublicKey, X509Certificate } from "node:crypto";
import { newKey, requestCertificate } from "./acme.ts";
import { testAuthority } from "./testing.ts";

// Certificates come from openssl and the entry is a socket file: neither on Windows, where remote access is not offered.
const test = always.skipIf(process.platform === "win32");

const NAMES = ["a.relay.test", "*.a.relay.test"];
const authority = (proofs: () => string[], opts = {}) => testAuthority(() => NAMES, proofs, opts);

test("a certificate is had by DNS proofs, for the key made here", async () => {
  let shown: string[] = []; const seen: string[][] = [];
  const ca = await authority(() => shown, { staleNonce: true });
  const { key, cert } = await requestCertificate({ ...ca, accountKey: newKey(), names: NAMES, prove: async (v) => { shown = v; seen.push(v); }, pollMs: 1, settleMs: 1 });
  const c = new X509Certificate(cert);
  expect(c.checkHost("a.relay.test")).toBeTruthy();
  expect(c.checkHost("app-1.a.relay.test")).toBeTruthy();
  expect(createPublicKey(key).export({ format: "pem", type: "spki" })).toEqual(c.publicKey.export({ format: "pem", type: "spki" }));
  expect(seen.map((v) => v.length)).toEqual([2, 0]);
});

test("a proof found wrong is said in the authority's words, and taken down", async () => {
  const seen: number[] = [];
  const ca = await authority(() => [], { wrongProof: true });
  await expect(requestCertificate({ ...ca, accountKey: newKey(), names: NAMES, prove: async (v) => { seen.push(v.length); }, pollMs: 1, settleMs: 1 })).rejects.toThrow("no TXT record found");
  expect(seen).toEqual([2, 0]);
  expect(ca.asked).not.toContain("/finalize");
});

test("it stops when it is told to", async () => {
  const ca = await authority(() => []);
  const stop = new AbortController();
  const asking = requestCertificate({ ...ca, accountKey: newKey(), names: NAMES, prove: async () => { stop.abort(new Error("off")); }, pollMs: 1, settleMs: 60_000, signal: stop.signal });
  await expect(asking).rejects.toThrow("off");
});
