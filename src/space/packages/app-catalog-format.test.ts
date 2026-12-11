import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { downloadsUrl, parseCatalog, parseDownloads } from "./app-catalog-format.ts";
import { DEFAULT_CATALOG_URL } from "./catalog-sources.ts";
import { keyIdOf } from "./publishers.ts";

function keypair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pub = publicKey.export({ type: "spki", format: "pem" }).toString();
  return { private: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), public: pub, keyId: keyIdOf(pub) };
}

describe("catalog format", () => {
  test("a catalog is checked strictly where it matters and read leniently where it grows", () => {
    const k = keypair();
    const base = () => ({ catalog: 1, publishers: [{ id: "p", name: "P", keyId: k.keyId, publicKey: k.public }], apps: [{ name: "a", publisher: "p", title: "A", description: "a", repo: "https://example.com/a", license: "MIT", future: { anything: true } }] });
    expect(parseCatalog(base()).apps[0]).toMatchObject({ name: "a", title: { en: "A" }, recommended: false, needs: [], online: [] });
    const bad: ((c: ReturnType<typeof base>) => void)[] = [
      (c) => { (c as Record<string, unknown>).catalog = 2; },
      (c) => { c.publishers[0]!.keyId = "0".repeat(64); },
      (c) => { c.apps[0]!.publisher = "nobody"; },
      (c) => { c.apps.push({ ...c.apps[0]! }); },
      (c) => { c.apps[0]!.name = "Bad Name"; },
      (c) => { c.apps[0]!.repo = "http://example.com/a"; },
      (c) => { (c.apps[0] as Record<string, unknown>).latest = { version: "1.0", tag: "v1", package: { url: "a.spaceapp", sha256: "0".repeat(64) }, requires: { spaceApi: 1 } }; },
      (c) => { (c.apps[0] as Record<string, unknown>).latest = { version: "1.0.0", tag: "v1", package: { url: "a.spaceapp", sha256: "XYZ" }, requires: { spaceApi: 1 } }; },
      (c) => { (c.apps[0] as Record<string, unknown>).needs = ["Model!"]; },
    ];
    for (const change of bad) {
      const c = base();
      change(c);
      expect(() => parseCatalog(c)).toThrow();
    }
  });
});

describe("download counts", () => {
  test("downloads.json is read beside the default catalog only, and entries that are not counts are left out", () => {
    expect(downloadsUrl(DEFAULT_CATALOG_URL)).toBe("https://ai-space.me/store/downloads.json");
    expect(downloadsUrl("https://example.com/store/index.json")).toBeUndefined();
    expect(downloadsUrl("file:///ws/catalog.json")).toBeUndefined();
    expect([...parseDownloads({ since: "2026-12-08", updatedAt: "2026-12-08T08:00:00Z", apps: { "ai-todo": 12, zero: 0, neg: -1, half: 1.5, text: "3", "Bad Name": 4, ok: 12000 } })]).toEqual([["ai-todo", 12], ["ok", 12000]]);
    expect(() => parseDownloads({})).toThrow();
    expect(() => parseDownloads([1])).toThrow();
  });
});
