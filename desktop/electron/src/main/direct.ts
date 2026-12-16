/**
 * The client's check that a Space's direct origin is this computer (docs/electron-desktop.md#apps-of-this-computer).
 * A panel asks it through `window.__panelHost.direct.confirm(targets)` (src/renderer/panel/settings-host.tsx), one
 * probe url per Space, and gets back the ids of the Spaces that are this computer, with no permission prompt of
 * Chromium's: the main process asks, not the panel's page.
 *
 * A target is confirmed only when its hostname resolves to loopback addresses alone (127.0.0.0/8, ::1), which is
 * what makes it this computer and keeps a remote panel from using the client to reach any other host, and then
 * `GET <origin>/_space/direct` (no credentials, no redirect followed, a 3-second limit, a small body) answers that
 * Space's id. An answer holds five minutes per connection, Space and origin. Each confirmed url gives the client a
 * direct site (its host without the first label, its port): a link on it opens in the client, not the browser
 * (src/shared/open.ts `isDirectUrl`). Pure: the DNS lookup, fetch and clock are given.
 */
import type { DirectSite } from "../shared/open.ts";

export type DirectCheckOptions = {
  /** Every address of a hostname (`dns.lookup(host, { all: true })`). */
  lookup(host: string): Promise<string[]>;
  fetch(url: string, init: RequestInit): Promise<Response>;
  now?: () => number;
  log?: (line: string) => void;
  timeoutMs?: number;
};

export const MAX_TARGETS = 16;
export const ANSWER_TTL_MS = 5 * 60_000;
export const PROBE_PATH = "/_space/direct";
const TIMEOUT_MS = 3000;
const BODY_MAX = 4096;
const CACHE_MAX = 256;
const SPACE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** A loopback address: IPv4 127.0.0.0/8, or IPv6 ::1. */
export function isLoopbackAddress(a: string): boolean {
  const v4 = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(a);
  if (v4) return v4.slice(1).every((n) => Number(n) <= 255);
  const s = a.toLowerCase();
  if (s === "::1") return true;
  const parts = s.split(":");
  return parts.length === 8 && parts.slice(0, 7).every((p) => /^0{1,4}$/.test(p)) && /^0{0,3}1$/.test(parts[7]!);
}

/** A target as the panel sent it, checked: a short Space id and an https url with a name (not an address) of three labels or more. */
export function parseTarget(raw: unknown): { space: string; url: URL } | null {
  if (!raw || typeof raw !== "object") return null;
  const space = "space" in raw ? raw.space : undefined;
  const url = "url" in raw ? raw.url : undefined;
  if (typeof space !== "string" || !SPACE_ID.test(space) || typeof url !== "string" || url.length > 2048) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || !u.hostname) return null;
  const host = u.hostname.toLowerCase();
  if (host.startsWith("[") || /^[\d.]+$/.test(host) || host.split(".").filter(Boolean).length < 3) return null;
  return { space, url: u };
}

/** The direct site a confirmed url stands for: its host without the first label, its port (443 when none). */
export function siteOf(url: URL): DirectSite {
  return { domain: url.hostname.toLowerCase().split(".").slice(1).join("."), port: url.port ? Number(url.port) : 443 };
}

/** The body, up to `max` bytes; null past that. */
async function readCapped(r: Response, max: number): Promise<string | null> {
  const declared = Number(r.headers.get("content-length") ?? "");
  if (declared > max) return null;
  if (!r.body) return "";
  const reader = r.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      void reader.cancel().catch(() => {});
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

type Answer = { at: number; ok: Promise<boolean> };

export class DirectCheck {
  private readonly answers = new Map<string, Answer>();
  /** Per connection: the confirmed direct sites, by the origin that confirmed them. */
  private readonly confirmed = new Map<string, Map<string, DirectSite>>();
  private readonly now: () => number;
  private readonly timeoutMs: number;

  constructor(private readonly o: DirectCheckOptions) {
    this.now = o.now ?? Date.now;
    this.timeoutMs = o.timeoutMs ?? TIMEOUT_MS;
  }

  /** The ids of the Spaces among `targets` whose direct site is this computer; anything malformed or failing is left out. */
  async confirm(connId: string, targets: unknown): Promise<string[]> {
    if (!Array.isArray(targets)) return [];
    const list = targets
      .slice(0, MAX_TARGETS)
      .map(parseTarget)
      .filter((t) => t !== null);
    const results = await Promise.all(list.map(async (t) => ((await this.answer(connId, t.space, t.url)) ? t.space : null)));
    return [...new Set(results.filter((s) => s !== null))];
  }

  /** The direct sites confirmed through a connection's panel. */
  sites(connId: string): DirectSite[] {
    return [...(this.confirmed.get(connId.toLowerCase())?.values() ?? [])];
  }

  /** The connection was removed: its answers and sites are gone. */
  forget(connId: string): void {
    const key = connId.toLowerCase();
    this.confirmed.delete(key);
    for (const k of [...this.answers.keys()]) if (k.startsWith(`${key}\n`)) this.answers.delete(k);
  }

  private answer(connId: string, space: string, url: URL): Promise<boolean> {
    const conn = connId.toLowerCase();
    const key = `${conn}\n${space}\n${url.origin}`;
    const had = this.answers.get(key);
    if (had && this.now() - had.at < ANSWER_TTL_MS) return had.ok;
    const ok = this.check(space, url).then((yes) => {
      const sites = this.confirmed.get(conn) ?? new Map<string, DirectSite>();
      if (yes) sites.set(url.origin, siteOf(url));
      else sites.delete(url.origin);
      if (sites.size) this.confirmed.set(conn, sites);
      else this.confirmed.delete(conn);
      return yes;
    });
    this.answers.delete(key);
    this.answers.set(key, { at: this.now(), ok });
    while (this.answers.size > CACHE_MAX) this.answers.delete(this.answers.keys().next().value!);
    return ok;
  }

  private async check(space: string, url: URL): Promise<boolean> {
    const signal = AbortSignal.timeout(this.timeoutMs);
    const fail = (why: string) => (this.o.log?.(`direct: ${space} at ${url.origin} not confirmed: ${why}`), false);
    try {
      const timedOut = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error("timed out")), { once: true }));
      timedOut.catch(() => {});
      const addresses = await Promise.race([this.o.lookup(url.hostname), timedOut]);
      if (!addresses.length) return fail("no address");
      const away = addresses.find((a) => !isLoopbackAddress(a));
      if (away !== undefined) return fail("the name is not loopback alone");
      const r = await Promise.race([this.o.fetch(`${url.origin}${PROBE_PATH}`, { method: "GET", redirect: "manual", credentials: "omit", headers: { accept: "application/json" }, signal }), timedOut]);
      if (r.status !== 200) return fail(`HTTP ${r.status}`);
      const text = await Promise.race([readCapped(r, BODY_MAX), timedOut]);
      if (text === null) return fail("answer too large");
      const body: unknown = JSON.parse(text);
      const id = body && typeof body === "object" && "spaceId" in body ? body.spaceId : undefined;
      return id === space ? true : fail("another Space answered");
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  }
}
