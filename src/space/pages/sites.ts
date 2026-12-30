/**
 * The public side, on its own port: it only reads, never reaches the admin API and sends no
 * cookies. A page answers at `/p/<name>/` (path mode, no DNS needed) and, when a domain is
 * configured, also at `<name>.<domain>` (subdomain mode).
 */
import type { Config } from "./config.ts";
import { kindOf } from "./kinds/index.ts";
import { shellHtml } from "./shell.ts";
import type { RootContext } from "./kinds/types.ts";
import type { FileEntry, Files, Site, Store } from "./store.ts";

export function siteName(host: string | null, domain: string): string | null | "apex" {
  if (!host || !domain) return null;
  const h = host.toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  if (h === domain) return "apex";
  if (!h.endsWith(`.${domain}`)) return null;
  const label = h.slice(0, -domain.length - 1);
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label) ? label : null;
}

export const BASE_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
};

/** A small bilingual notice page for misses; never a listing of pages. */
export function plain(status: number, en: string, zh: string, method: string): Response {
  const body = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${status}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:15px/1.6 -apple-system,system-ui,"PingFang SC",sans-serif;color:#6b6b6b;background:#f3f3f3}
@media(prefers-color-scheme:dark){body{background:#121212;color:#8e8e8a}}b{display:block;font-size:44px;font-weight:300;opacity:.5}</style>
<div style="text-align:center"><b>${status}</b>${en}<br>${zh}</div>`;
  return new Response(method === "HEAD" ? null : body, {
    status,
    headers: { ...BASE_HEADERS, "content-type": "text/html;charset=utf-8", "cache-control": "no-cache", "x-robots-tag": "noindex" },
  });
}

export const notFound = (method: string) => plain(404, "No such page", "没有这个页面", method);

/** Which file answers a path inside a page (`/`, `/about`), or a redirect to the folder form. */
export function resolve(files: Files, site: Pick<Site, "spa">, pathname: string):
  | { file: string; status: number }
  | { redirect: string }
  | null {
  let p: string;
  try {
    p = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const parts = p.split("/").filter((s) => s !== "" && s !== ".");
  if (parts.includes("..")) return null;
  const path = parts.join("/");
  const dir = p.endsWith("/") || path === "";
  if (dir) {
    const index = path ? `${path}/index.html` : "index.html";
    if (files[index]) return { file: index, status: 200 };
  } else {
    if (files[path]) return { file: path, status: 200 };
    if (files[`${path}.html`]) return { file: `${path}.html`, status: 200 };
    if (files[`${path}/index.html`]) return { redirect: `/${path}/` };
  }
  const last = parts[parts.length - 1] ?? "";
  if (site.spa && !/\.[a-z0-9]{1,8}$/i.test(last)) return { file: "index.html", status: 200 };
  if (files["404.html"]) return { file: "404.html", status: 404 };
  return null;
}

/** `/p/<name>/rest` -> name and rest; `/p/<name>` -> name with no rest (wants the slash). */
export function splitPagePath(pathname: string, prefix: string): { name: string; rest: string | null } | null {
  if (!pathname.startsWith(prefix)) return null;
  const tail = pathname.slice(prefix.length);
  const slash = tail.indexOf("/");
  const name = slash < 0 ? tail : tail.slice(0, slash);
  if (!name) return null;
  return { name, rest: slash < 0 ? null : tail.slice(slash) };
}

/**
 * A page written for a site root asks for `/style.css`. In path mode that misses; when the
 * request comes from inside a page (its Referer is under `<prefix><name>/`), send it there.
 */
export function rescue(req: Request, prefixRe: RegExp): string | null {
  const ref = req.headers.get("referer");
  if (!ref) return null;
  let refUrl: URL;
  try {
    refUrl = new URL(ref);
  } catch {
    return null;
  }
  const url = new URL(req.url);
  if (refUrl.host !== (req.headers.get("host") ?? url.host)) return null;
  const m = prefixRe.exec(refUrl.pathname);
  if (!m) return null;
  return `${m[0].replace(/\/$/, "")}${url.pathname}${url.search}`;
}

export type Serve = {
  store: Store;
  site: Site;
  files: Files;
  file: string;
  status: number;
  req: Request;
  headers?: Record<string, string>;
  /** Rewrites HTML and CSS bodies (the preview injects the selection overlay and fixes root links). */
  rewrite?: (text: string, kind: "html" | "css") => string;
};

/**
 * The part of a file a request asks for (`Range`), its end not included: how a player reads a video, and
 * Safari plays none from a server that does not answer it. Null: the whole file (no range, several at
 * once, not one in bytes, or for another version of the file, `If-Range`); "none": past its end.
 */
function rangeOf(req: Request, size: number, etag: string): { start: number; end: number } | "none" | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get("range")?.trim() ?? "");
  if (!m || req.method !== "GET" || (!m[1] && !m[2])) return null;
  const only = req.headers.get("if-range");
  if (only !== null && only !== etag) return null;
  if (!m[1]) return Number(m[2]) && size ? { start: Math.max(0, size - Number(m[2])), end: size } : "none";
  const start = Number(m[1]);
  const last = m[2] ? Number(m[2]) : size - 1;
  if (m[2] && last < start) return null;
  return start < size ? { start, end: Math.min(last + 1, size) } : "none";
}

export async function serveFile(s: Serve): Promise<Response> {
  const method = s.req.method;
  const entry = s.files[s.file] as FileEntry;
  const isHtml = entry.type.startsWith("text/html");
  const kind = isHtml ? "html" : entry.type.startsWith("text/css") ? "css" : null;
  const etag = s.rewrite ? `"${entry.sha}-p1"` : `"${entry.sha}"`;
  const headers: Record<string, string> = {
    ...BASE_HEADERS,
    "content-type": entry.type,
    etag,
    "cache-control": isHtml ? "no-cache" : "public, max-age=300",
    ...s.headers,
  };
  if (s.site.visibility === "unlisted") headers["x-robots-tag"] = "noindex, nofollow";
  if (s.status === 200 && s.req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
  // Text the preview rewrites has another length than the stored file.
  const parts = s.status === 200 && !(kind && s.rewrite);
  if (parts) headers["accept-ranges"] = "bytes";
  const range = parts ? rangeOf(s.req, entry.size, etag) : null;
  if (range === "none") return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${entry.size}` } });
  let bytes = range ? await s.store.objects.part(entry.sha, range.start, range.end) : await s.store.objects.get(entry.sha);
  if (!bytes) {
    console.error(`[pages] missing object ${entry.sha} for ${s.site.name}/${s.file}`);
    return plain(502, "This file is not available right now", "这个文件暂时不可用", method);
  }
  if (kind && s.rewrite) bytes = new TextEncoder().encode(s.rewrite(new TextDecoder().decode(bytes), kind));
  headers["content-length"] = String(bytes.byteLength);
  if (range) headers["content-range"] = `bytes ${range.start}-${range.end - 1}/${entry.size}`;
  return new Response(method === "HEAD" ? null : (bytes as Uint8Array<ArrayBuffer>), { status: range ? 206 : s.status, headers });
}

/** Paths under a page that belong to its kind (`/_k/...`); uploads may not use them (store.ts). */
export const KIND_PREFIX = "/_k/";

/**
 * What the page's kind answers itself: the root `/` when it has a viewer of its own (a design's
 * canvas), and every path under `/_k/` (a board alone, a derived file). Null: not the kind's
 * (the files answer). A `/_k/` path the kind does not answer is 404. `headers` are added to the
 * kind's responses (the preview's sandbox).
 */
export async function serveKindPath(store: Store, site: Site, files: Files, req: Request, rest: string, preview: boolean, headers: Record<string, string> = {}): Promise<Response | null> {
  const extra = rest.startsWith(KIND_PREFIX) || rest === "/_k";
  if (rest !== "/" && !extra) return null;
  const kind = kindOf((p) => p in files);
  const own = (h: Record<string, string>) => {
    const out: Record<string, string> = { ...BASE_HEADERS, "cache-control": "no-cache", ...h, ...headers };
    if (site.visibility === "unlisted") out["x-robots-tag"] = "noindex, nofollow";
    return out;
  };
  const ctx: RootContext = {
    store, site, files, req, preview,
    readFile: async (path) => (files[path] ? await store.objects.get(files[path]!.sha) : null),
    notice: (status, en, zh) => plain(status, en, zh, req.method),
    page: async (input) => new Response(req.method === "HEAD" ? null : await shellHtml(input), { headers: own({ "content-type": "text/html; charset=utf-8" }) }),
    send: (body, type, h = {}) => new Response(req.method === "HEAD" ? null : (body as BodyInit), { headers: own({ "content-type": type, ...h }) }),
  };
  if (!extra) return kind?.serveRoot ? kind.serveRoot(ctx) : null;
  let path: string;
  try {
    path = decodeURIComponent(rest.slice(KIND_PREFIX.length));
  } catch {
    return notFound(req.method);
  }
  return (kind?.serveExtra && rest.startsWith(KIND_PREFIX) ? await kind.serveExtra({ ...ctx, path }) : null) ?? notFound(req.method);
}

const PATH_PREFIX = "/p/";
const PATH_RE = /^\/p\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\//;

export function siteHandler(store: Store, config: Pick<Config, "domain">) {
  return async (req: Request): Promise<Response> => {
    const method = req.method;
    if (method !== "GET" && method !== "HEAD") {
      return new Response("method not allowed", { status: 405, headers: { ...BASE_HEADERS, allow: "GET, HEAD" } });
    }
    const url = new URL(req.url);
    let name: string;
    let rest: string;
    let base: string;
    const sub = siteName(req.headers.get("host"), config.domain);
    if (sub && sub !== "apex") {
      name = sub;
      rest = url.pathname;
      base = "";
    } else {
      const split = splitPagePath(url.pathname, PATH_PREFIX);
      if (!split) {
        const to = rescue(req, PATH_RE);
        if (to) return new Response(null, { status: 307, headers: { ...BASE_HEADERS, location: to } });
        return notFound(method);
      }
      name = split.name;
      base = `${PATH_PREFIX}${name}`;
      if (split.rest === null) return new Response(null, { status: 301, headers: { ...BASE_HEADERS, location: `${base}/${url.search}` } });
      rest = split.rest;
    }
    const found = store.files(name);
    if (!found) return notFound(method);
    const own = await serveKindPath(store, found.site, found.files, req, rest, false);
    if (own) return own;
    const hit = resolve(found.files, found.site, rest);
    if (!hit) return notFound(method);
    if ("redirect" in hit) return new Response(null, { status: 301, headers: { ...BASE_HEADERS, location: base + hit.redirect + url.search } });
    return serveFile({ store, site: found.site, files: found.files, file: hit.file, status: hit.status, req });
  };
}
