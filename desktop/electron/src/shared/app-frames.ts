/**
 * Apps on another site inside the shell (docs/electron-desktop.md#apps-of-other-machines). A browser gives a frame on
 * another site no sign-in cookie, so the shell shows such an app in a tab. This client gives the frame what the app's own
 * tab has (src/main/app-frames.ts) and tells the page for which origins, and which of them wait for a sign-in
 * (src/web/shell/client-frames.ts reads it). Pure.
 */
import { type Entry, pageUrl } from "../core/catalogue.ts";
import { framedInShell } from "./open.ts";

const FRAMES_ATTR = "data-client-frames";
export type ShellFrames = { open: string[]; signIn: string[] };

/** Written only when it changed: the page follows the attribute. */
export const framesScript = (f: ShellFrames) => `(() => { const r = document.documentElement, v = ${JSON.stringify(JSON.stringify(f))}; if (r.getAttribute("${FRAMES_ATTR}") !== v) r.setAttribute("${FRAMES_ATTR}", v); })()`;

/** The origins of a Space's own apps that a browser would not frame there: https on another site. Never a website added by its link, nor a package, whose frame has a session of its own. */
export function helpedOrigins(apps: readonly Entry[], space: string, lang: string): string[] {
  const out = new Set<string>();
  for (const a of apps) {
    const url = a.site ? undefined : pageUrl(a.link, space, lang);
    if (url && /^https:/i.test(url) && new URL(url).origin !== new URL(space).origin && !framedInShell(url, space)) out.add(new URL(url).origin);
  }
  return [...out].sort();
}

/** The request filter for them: pages and sockets. */
export const framePatterns = (origins: readonly string[]) => origins.flatMap((o) => [`${o}/*`, `${o.replace(/^https/, "wss")}/*`]);

/** The origin of an address, a socket's as its page's. */
export const pageOrigin = (url: string) => (URL.canParse(url) ? new URL(url.replace(/^ws/i, "http")).origin : "");

/** What a frame is, as far as these rules go (Electron's `WebFrameMain`). */
export type FrameLike = { origin: string; parent: FrameLike | null };

/** Whether `frame` is a page of the app at `origin` that the shell itself shows: it, and every frame between it and the shell's page `main`, are of that origin. */
export function isAppFrame(frame: FrameLike | null | undefined, main: FrameLike, origin: string): boolean {
  let f = frame;
  for (; f && f.parent; f = f.parent) {
    if (f.origin !== origin) return false;
    if (f.parent === main) return true;
  }
  return false;
}

/**
 * Whether a request to an app counts as the app's own tab's would: one its page in the shell makes, or the load of a frame
 * the shell (or that page) holds. A frame's load by another method than GET only from the app itself, as `SameSite=Lax` has it.
 */
export function asOwnTab(r: { url: string; method: string; type: string; from?: string }, frame: FrameLike | null | undefined, main: FrameLike): boolean {
  const app = pageOrigin(r.url);
  if (r.type !== "subFrame") return isAppFrame(frame, main, app);
  if (r.method !== "GET" && r.from !== app) return false;
  return !!frame?.parent && (frame.parent === main || isAppFrame(frame.parent, main, app));
}

/** The `Cookie` header with the jar's cookies the browser left out; what it sent itself stays. */
export function withCookies(sent: string | undefined, jar: readonly { name: string; value: string }[]): string {
  const had = (sent ?? "").split(/;\s*/).filter(Boolean);
  const names = new Set(had.map((c) => c.split("=")[0]));
  return [...had, ...jar.filter((c) => !names.has(c.name)).map((c) => `${c.name}=${c.value}`)].join("; ");
}

/** A cookie as the session's jar takes it (Electron's `CookiesSetDetails`); `gone`: the answer takes it away. */
export type JarCookie = { url: string; name: string; value: string; domain?: string; path?: string; secure: boolean; httpOnly: boolean; expirationDate?: number; sameSite: "unspecified" | "lax" | "strict"; gone: boolean };

/**
 * A `Set-Cookie` line that the browser does not keep from a frame on another site, read so that the client can keep it
 * with its own limits: it still goes to no other site's page. Null for `SameSite=None`, which the browser keeps itself.
 */
export function readSetCookie(line: string, url: string, now: number): JarCookie | null {
  const [pair = "", ...rest] = line.split(";");
  const eq = pair.indexOf("=");
  if (eq < 1) return null;
  const at = new Map(rest.map((x) => [(x.split("=")[0] ?? "").trim().toLowerCase(), x.includes("=") ? x.slice(x.indexOf("=") + 1).trim() : ""] as const));
  const same = at.get("samesite")?.toLowerCase();
  if (same === "none") return null;
  const domain = at.get("domain"), path = at.get("path"), age = at.get("max-age"), expires = Date.parse(at.get("expires") ?? "");
  // `Max-Age` counts before `Expires`.
  const until = age !== undefined && /^-?\d+$/.test(age) ? now / 1000 + Number(age) : Number.isNaN(expires) ? undefined : expires / 1000;
  return {
    url,
    name: pair.slice(0, eq).trim(),
    value: pair.slice(eq + 1).trim(),
    ...(domain ? { domain } : {}),
    ...(path?.startsWith("/") ? { path } : {}),
    secure: at.has("secure"),
    httpOnly: at.has("httponly"),
    ...(until === undefined ? {} : { expirationDate: until }),
    sameSite: same === "lax" || same === "strict" ? same : "unspecified",
    gone: until !== undefined && until <= now / 1000,
  };
}

/** Where an answer leads away from the app: an access layer's sign-in. Null for any other. */
export function leadsAway(status: number, location: string | undefined, url: string): string | null {
  if (status < 300 || status > 399 || !location || !URL.canParse(location, url)) return null;
  const to = new URL(location, url);
  return to.origin === new URL(url).origin ? null : to.href;
}
