import { afterAll, beforeAll, expect, test } from "bun:test";
import { createCipheriv, createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { chromeCookies, chromeKey, chromeProfiles, chromeSites, openValue, siteOf } from "./chrome-cookies.ts";

/** A made-up Chrome folder, written as Chrome writes one: nobody's real profile is read. */
let root = "";
const key = chromeKey("made-up password");
const LATER = 13_500_000_000n * 1_000_000n; // 2028, in microseconds since 1601

function seal(host: string, value: string, by = key): Buffer {
  const c = createCipheriv("aes-128-cbc", by, Buffer.alloc(16, " "));
  return Buffer.concat([Buffer.from("v10"), c.update(Buffer.concat([createHash("sha256").update(host).digest(), Buffer.from(value)])), c.final()]);
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "made-up-chrome-"));
  await mkdir(join(root, "Default", "Network"), { recursive: true });
  await Bun.write(join(root, "Local State"), JSON.stringify({ profile: { info_cache: { Default: { name: "Work" }, "Profile 1": {}, "../x": { name: "no" } } } }));
  const db = new DatabaseSync(join(root, "Default", "Network", "Cookies"));
  db.exec("CREATE TABLE meta(key TEXT, value TEXT); INSERT INTO meta VALUES('version','24'); CREATE TABLE cookies(host_key TEXT, top_frame_site_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, has_expires INTEGER, samesite INTEGER)");
  const put = (host: string, name: string, o: { top?: string; expires?: bigint; by?: Buffer; same?: number } = {}) =>
    db.prepare("INSERT INTO cookies VALUES(?,?,?,'',?,'/',?,1,1,?,?)").run(host, o.top ?? "", name, seal(host, `值-${name}`, o.by), o.expires ?? LATER, o.expires === 0n ? 0 : 1, o.same ?? 1);
  put(".shop.com.cn", "session", { same: 0 });
  put("www.shop.com.cn", "__Host-id", { expires: 0n });
  put(".shop.com.cn", "over", { expires: 11_644_473_700n * 1_000_000n });
  put(".shop.com.cn", "inside", { top: "https://other.example" });
  put(".shop.com.cn", "other-key", { by: chromeKey("another") });
  put(".bank.example", "secret");
  db.close();
});

afterAll(() => rm(root, { recursive: true, force: true }));

test("profiles by name, and the sites of one without any key", async () => {
  expect(await chromeProfiles(root)).toEqual([{ dir: "Default", name: "Work" }, { dir: "Profile 1", name: "Profile 1" }]);
  expect(await chromeSites(root, "Default")).toEqual([{ site: "bank.example", cookies: 1 }, { site: "shop.com.cn", cookies: 3 }]);
});

test("only the chosen sites' cookies come, as they were; one the key does not fit is counted", async () => {
  const { cookies, unread } = await chromeCookies(root, "Default", ["shop.com.cn"], key);
  expect(unread).toBe(1);
  expect(cookies).toEqual([
    { url: "https://shop.com.cn/", name: "session", value: "值-session", domain: ".shop.com.cn", path: "/", secure: true, httpOnly: true, sameSite: "no_restriction", expirationDate: 13_500_000_000 - 11_644_473_600 },
    { url: "https://www.shop.com.cn/", name: "__Host-id", value: "值-__Host-id", path: "/", secure: true, httpOnly: true, sameSite: "lax" },
  ]);
  // A value moved to another host, or another scheme, is not taken.
  expect(openValue(seal("a.example", "x"), key, "b.example", 24)).toBeUndefined();
  expect(openValue(Buffer.from("v20whatever"), key, "a.example", 24)).toBeUndefined();
  expect((await readdir(tmpdir())).filter((f) => f.startsWith("space-cookies-"))).toEqual([]);
});

test("a site is what a person calls one", () => {
  expect([".www.example.com", "a.b.co.uk", "x.com", "creator.xiaohongshu.com", "127.0.0.1", "localhost"].map(siteOf)).toEqual(["example.com", "b.co.uk", "x.com", "xiaohongshu.com", "127.0.0.1", "localhost"]);
});

test("no Chrome, no such profile, a folder macOS keeps closed: each is told apart", async () => {
  const why = (p: Promise<unknown>) => p.then(() => "", (e: { why?: string }) => e.why);
  expect(await why(chromeProfiles(join(root, "none")))).toBe("absent");
  expect(await why(chromeSites(root, "../Default"))).toBe("absent");
  if (process.platform === "win32" || process.getuid?.() === 0) return;
  await chmod(join(root, "Local State"), 0);
  expect(await why(chromeProfiles(root))).toBe("denied");
});
