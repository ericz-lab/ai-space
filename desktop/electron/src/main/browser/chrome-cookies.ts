/**
 * The sign-ins of a Chrome profile on this Mac, read for the person to bring into the client's browser
 * (docs/browser.md#sign-ins-from-chrome). Chrome's files are only read, from a copy that is deleted at
 * once. The key is in the person's Keychain, and macOS asks them before handing it out; without it the
 * names of the sites can be read, the cookies' values cannot. No Electron here.
 */
import { createDecipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type ChromeProfile = { dir: string; name: string };
export type ChromeSite = { site: string; cookies: number };
/** As Electron's `session.cookies.set` takes one. */
export type Cookie = { url: string; name: string; value: string; domain?: string; path: string; secure: boolean; httpOnly: boolean; sameSite: "unspecified" | "no_restriction" | "lax" | "strict"; expirationDate?: number };

/** `denied`: macOS keeps other apps from Chrome's folder; `absent`: no Chrome, or no such profile; `format`: not as known here. */
export class ChromeError extends Error {
  constructor(readonly why: "denied" | "absent" | "format") {
    super(`Chrome's profile: ${why}`);
  }
}

const isDir = (d: string) => /^(Default|Profile \d+)$/.test(d);

const failed = (e: unknown): ChromeError => {
  if (e instanceof ChromeError) return e;
  const code = (e as { code?: string }).code;
  return new ChromeError(code === "EPERM" || code === "EACCES" ? "denied" : code === "ENOENT" ? "absent" : "format");
};

const within = (v: unknown, key: string): unknown => (v && typeof v === "object" ? Object.getOwnPropertyDescriptor(v, key)?.value : undefined);

export async function chromeProfiles(root: string): Promise<ChromeProfile[]> {
  try {
    const state: unknown = JSON.parse(await readFile(join(root, "Local State"), "utf8"));
    return Object.entries(within(within(state, "profile"), "info_cache") ?? {}).flatMap(([dir, p]) => {
      const name = within(p, "name");
      return isDir(dir) ? [{ dir, name: typeof name === "string" && name ? name : dir }] : [];
    });
  } catch (e) {
    throw failed(e);
  }
}

/** The site a host belongs to: its last two labels, or three under a country's `com.cn`, `co.uk`. */
export function siteOf(host: string): string {
  const h = host.replace(/^\./, "");
  if (/^[\d.]+$/.test(h) || h.includes(":")) return h;
  const l = h.split(".");
  const three = l.length > 2 && l.at(-1)!.length === 2 && /^(com|co|net|org|gov|edu|ac|or|ne|go)$/.test(l.at(-2)!);
  return l.slice(three ? -3 : -2).join(".");
}

/** Runs `read` on a copy of the profile's cookies: Chrome keeps its own open and locked. */
async function onCopy<T>(root: string, dir: string, read: (db: DatabaseSync, version: number) => T): Promise<T> {
  if (!isDir(dir)) throw new ChromeError("absent");
  let tmp = "";
  try {
    const places = [join(root, dir, "Network", "Cookies"), join(root, dir, "Cookies")];
    const newer = await stat(places[0]!).then(() => true, (e: { code?: string }) => { if (e.code === "ENOENT") return false; throw e; });
    const from = newer ? places[0]! : places[1]!;
    tmp = await mkdtemp(join(tmpdir(), "space-cookies-"));
    const copy = join(tmp, "Cookies");
    await copyFile(from, copy);
    for (const more of ["-wal", "-journal"]) await copyFile(from + more, copy + more).catch((e: { code?: string }) => { if (e.code !== "ENOENT") throw e; });
    const db = new DatabaseSync(copy);
    try {
      return read(db, Number(db.prepare("SELECT value FROM meta WHERE key = 'version'").get()?.value));
    } finally {
      db.close();
    }
  } catch (e) {
    throw failed(e);
  } finally {
    if (tmp) await rm(tmp, { recursive: true, force: true });
  }
}

/** What can be brought over: not a cookie that belongs to one site inside another (Electron cannot set those), nor one that is over. */
const LIVE = "top_frame_site_key = '' AND (has_expires = 0 OR expires_utc / 1000000 - 11644473600 > unixepoch())";

/** The sites a profile has cookies of, by name; no value is read. */
export function chromeSites(root: string, dir: string): Promise<ChromeSite[]> {
  return onCopy(root, dir, (db) => {
    const sites = new Map<string, number>();
    for (const r of db.prepare(`SELECT host_key AS host, count(*) AS n FROM cookies WHERE ${LIVE} GROUP BY host_key`).all()) {
      const site = siteOf(String(r.host));
      sites.set(site, (sites.get(site) ?? 0) + Number(r.n));
    }
    return [...sites].map(([site, cookies]) => ({ site, cookies })).sort((a, b) => a.site.localeCompare(b.site));
  });
}

/** Chrome's key from the password it keeps in the Keychain. */
export const chromeKey = (password: string): Buffer => pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1");

/** A cookie's value; undefined when the key does not fit it. From version 24 the host's hash is before it, which proves it. */
export function openValue(sealed: Uint8Array, key: Buffer, host: string, version: number): string | undefined {
  if (Buffer.from(sealed.subarray(0, 3)).toString("latin1") !== "v10") return undefined;
  try {
    const d = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, " "));
    const plain = Buffer.concat([d.update(sealed.subarray(3)), d.final()]);
    if (version < 24) return plain.toString("utf8");
    return plain.subarray(0, 32).equals(createHash("sha256").update(host).digest()) ? plain.subarray(32).toString("utf8") : undefined;
  } catch {
    return undefined;
  }
}

const SAME_SITE: Record<number, Cookie["sameSite"]> = { 0: "no_restriction", 1: "lax", 2: "strict" };

/** The cookies of the named sites, and how many could not be opened. */
export function chromeCookies(root: string, dir: string, sites: readonly string[], key: Buffer): Promise<{ cookies: Cookie[]; unread: number }> {
  const wanted = new Set(sites);
  return onCopy(root, dir, (db, version) => {
    const cookies: Cookie[] = [];
    let unread = 0;
    const rows = db.prepare(`SELECT host_key AS host, name, value, encrypted_value AS sealed, path, is_secure AS secure, is_httponly AS http, samesite, has_expires AS ends, expires_utc / 1000000 - 11644473600 AS expires FROM cookies WHERE ${LIVE}`);
    for (const r of rows.iterate()) {
      const host = String(r.host);
      if (!wanted.has(siteOf(host))) continue;
      const sealed = r.sealed instanceof Uint8Array ? r.sealed : new Uint8Array();
      const value = sealed.length ? openValue(sealed, key, host, version) : String(r.value);
      if (value === undefined) {
        unread++;
        continue;
      }
      const path = String(r.path);
      cookies.push({
        url: `${r.secure ? "https" : "http"}://${host.replace(/^\./, "")}${path}`,
        name: String(r.name),
        value,
        // Without a dot it is that one host's, which is said by naming no domain.
        ...(host.startsWith(".") ? { domain: host } : {}),
        path,
        secure: r.secure === 1,
        httpOnly: r.http === 1,
        sameSite: SAME_SITE[Number(r.samesite)] ?? "unspecified",
        ...(r.ends ? { expirationDate: Number(r.expires) } : {}),
      });
    }
    return { cookies, unread };
  });
}
