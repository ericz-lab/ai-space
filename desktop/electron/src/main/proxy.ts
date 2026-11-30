/**
 * The web panel's requests, answered by its Space (docs/electron-desktop.md#the-panel-inside-the-window).
 * The panel (src/web) runs on `aispace-ui://space-<id>/` and asks its own origin for everything,
 * as it does in a browser; this turns each request into the same request to the Space, sent
 * through that Space's own session (its cookies, the client's user agent), and the answer back:
 *
 * - `/`, any query, is the panel's page; `/_desktop/…` its bundled files (`files`), and
 *   `/backdrops/<name>.html` the bundled backdrops (the panel's own, read into from its page).
 * - A write carries the Space's own origin as `Origin`, as the panel's page does in a browser.
 * - A redirect is not followed. One to the Space's own origin comes back as a redirect to the same
 *   path here; one anywhere else (an access layer's sign-in) means "sign in": the panel gets a 401
 *   and `onSignIn` tells the window, which shows the Space's own sign-in.
 * - A page of the Space (an embedded widget) gets a sandbox CSP without `allow-same-origin`: it
 *   runs in a frame of the panel's origin and must not act as the panel (nor reach the panel
 *   frame's bridge, src/renderer/panel/frame-bridge.ts).
 * - The catalogue routes and pictures are kept (`cache`), and answered from there when the Space
 *   cannot be reached, marked `X-Desktop-Last-Known: <ms>`, so the panel shows what it last had.
 * - A stream that stays open as long as its page (an `EventSource`, `…/watch`, a run's `…/events`;
 *   `longStream`) goes through `stream` when given: Chromium keeps at most six HTTP/1.1 connections
 *   to one host per session, shared with the app tabs, and the panel holds one for each of its pages
 *   following something (the screens' watch, each chat or Orders page following a run), so with a
 *   few of those and an app's own streams the next requests would wait for ever.
 *
 * No Electron here: `fetch` is the Space session's (src/main/spaces.ts), a test's otherwise.
 */
import { origin, sameOrigin } from "../core/url.ts";
import { writeChangesLive } from "../shared/live.ts";
import { PANEL_FILES } from "../shared/scheme.ts";

export type ProxyFetch = (url: string, init: RequestInit) => Promise<Response>;

export type CachedAnswer = { at: number; status: number; type: string; body: Uint8Array };
export interface ProxyCache {
  get(key: string): Promise<CachedAnswer | undefined>;
  put(key: string, answer: CachedAnswer): Promise<void>;
}

export type ProxyTarget = {
  /** The Space's panel URL. */
  space: string;
  fetch: ProxyFetch;
  /** The fetch for a long-lived stream (`longStream`), outside the session's connection pool; `fetch` without one. */
  stream?: ProxyFetch;
  /** The panel's page and its bundled files, by path under /_desktop/ ("" for the page). */
  files: (path: string) => Promise<Response | undefined>;
  cache?: ProxyCache;
  onSignIn?: () => void;
  onUnreachable?: (error: string) => void;
  /** A write the Space accepted (a sign-in in the panel's own card, a change): the client looks again. */
  onWrite?: (path: string) => void;
  now?: () => number;
};

/** Routes whose last answer the panel can be shown again offline (what its launcher draws from). */
export const CACHED_ROUTES = ["/api/apps", "/api/agents", "/api/widgets", "/api/panel/layout", "/api/peers", "/api/router", "/api/space", "/api/app-catalog"];
const MAX_CACHED = 4 * 1024 * 1024;
/** The panel's own backdrop pages (src/web/public/backdrops/), answered from its bundle. */
const BACKDROP = /^\/backdrops\/[a-z0-9-]{1,40}\.html$/;

const DROP_REQUEST = new Set(["host", "origin", "referer", "cookie", "connection", "content-length", "user-agent", "accept-encoding"]);
const DROP_RESPONSE = new Set(["set-cookie", "content-encoding", "content-length", "transfer-encoding", "connection", "strict-transport-security", "alt-svc"]);

/** A request whose answer stays open as long as its page: an event stream, a watch, a run's events. */
export function longStream(method: string, pathname: string, accept: string | null): boolean {
  if (method !== "GET") return false;
  return /\btext\/event-stream\b/i.test(accept ?? "") || /^\/api\/.*\/(?:watch|runs\/[^/]+\/events)$/.test(pathname);
}

export const isCacheable = (path: string, type: string) => CACHED_ROUTES.includes(path.split("?")[0]!) || /^image\//i.test(type);

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra } });
}

export async function proxy(req: Request, target: ProxyTarget): Promise<Response> {
  const u = new URL(req.url);
  const path = u.pathname + u.search;
  const now = target.now ?? Date.now;
  if (req.method === "GET" && (u.pathname === "/" || u.pathname === "/index.html")) return (await target.files("")) ?? new Response("missing", { status: 500 });
  // The panel's backdrops (src/web/App.tsx `Backdrop`, a frame the panel reads into) are its own files, bundled with it.
  if (BACKDROP.test(u.pathname)) {
    if (req.method !== "GET") return new Response(null, { status: 405 });
    return (await target.files(u.pathname.slice(1))) ?? new Response("not found", { status: 404 });
  }
  if (u.pathname.startsWith(PANEL_FILES)) {
    if (req.method !== "GET") return new Response(null, { status: 405 });
    return (await target.files(u.pathname.slice(PANEL_FILES.length))) ?? new Response("not found", { status: 404 });
  }

  const base = origin(target.space) ?? target.space.replace(/\/+$/, "");
  const url = base + path;
  const headers = new Headers();
  req.headers.forEach((v, k) => {
    if (!DROP_REQUEST.has(k.toLowerCase()) && !k.toLowerCase().startsWith("sec-")) headers.set(k, v);
  });
  const write = req.method !== "GET" && req.method !== "HEAD";
  if (write) headers.set("Origin", base);
  const body = write ? await req.arrayBuffer() : undefined;

  let res: Response;
  try {
    const send = target.stream && longStream(req.method, u.pathname, req.headers.get("accept")) ? target.stream : target.fetch;
    res = await send(url, { method: req.method, headers, ...(body && body.byteLength ? { body } : {}), redirect: "manual" });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    target.onUnreachable?.(error);
    if (req.method === "GET" && target.cache) {
      const hit = await target.cache.get(path).catch(() => undefined);
      if (hit) return new Response(hit.body as Uint8Array<ArrayBuffer>, { status: hit.status, headers: { "content-type": hit.type, "x-desktop-last-known": String(hit.at), "cache-control": "no-store" } });
    }
    return json(502, { error: `cannot reach the Space: ${error}` });
  }

  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get("location") ?? "";
    let to: URL | undefined;
    try {
      to = location ? new URL(location, url) : undefined;
    } catch {}
    if (to && sameOrigin(to.href, base)) return new Response(null, { status: res.status, headers: { location: to.pathname + to.search + to.hash } });
    target.onSignIn?.();
    return json(401, { error: "sign in required" });
  }
  if (res.status === 401 || res.status === 403) target.onSignIn?.();
  else if (write && res.status < 300 && writeChangesLive(u.pathname)) target.onWrite?.(u.pathname);

  const out = new Headers();
  res.headers.forEach((v, k) => {
    if (!DROP_RESPONSE.has(k.toLowerCase())) out.set(k, v);
  });
  const type = res.headers.get("content-type") ?? "";
  // A page of the Space shown in a frame of the panel's origin runs sandboxed: scripts, but never a
  // top-level navigation or a popup, and never as that origin (its storage, its parent page and,
  // in the Settings tab, the client's bridge stay out of its reach).
  if (/^text\/html/i.test(type)) out.set("content-security-policy", "sandbox allow-scripts allow-forms");

  if (req.method === "GET" && res.status === 200 && target.cache && isCacheable(path, type)) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength <= MAX_CACHED) void target.cache.put(path, { at: now(), status: 200, type, body: bytes }).catch(() => {});
    return new Response(bytes, { status: res.status, statusText: res.statusText, headers: out });
  }
  return new Response(req.method === "HEAD" || res.status === 204 || res.status === 304 ? null : res.body, { status: res.status, statusText: res.statusText, headers: out });
}
