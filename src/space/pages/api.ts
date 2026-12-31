/**
 * Pages' routes on the Server's own port (docs/pages.md#as-built): the API, the sandboxed preview with
 * the selection overlay, and the conversation about each page. A browser write from another origin,
 * a sandboxed preview (`Origin: null`) included, is refused here as well as by the Server's own
 * guard. Errors are codes (errors.ts).
 */
import { messageView, threadView, type Conversations, type LiveEvent } from "./chat.ts";
import { isAbsolute, join } from "node:path";
import { siteUrl, type Config } from "./config.ts";
import { assertExportFolder, copiesOf, dropCopy, exportVersion } from "./export.ts";
import { importBoards } from "./import-boards.ts";
import { importWpages } from "./import.ts";
import { PageError } from "./errors.ts";
import { kindById } from "./kinds/index.ts";
import type { Warning } from "./kinds/types.ts";
import { cleanOrigin, SESSION_ID } from "./origin.ts";
import { injectOverlay, OVERLAY_JS, OVERLAY_PATH } from "./overlay.ts";
import { PREVIEW_SANDBOX } from "./sandbox.ts";
import { BASE_HEADERS, notFound, resolve, serveFile, serveKindPath } from "./sites.ts";
import type { Site, Store, Upload, Visibility } from "./store.ts";
import { isZip, readZip, ZipError } from "./zip.ts";
import { json, type Handler, type RouteRequest as Req } from "../http.ts";

/** A JSON body that is an object, else null (the route answers bad_request). */
const jsonObject = (raw: unknown): Record<string, unknown> | null => (raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null);

export const fail = (e: PageError) => json({ ok: false, error: e.code, ...(e.detail ? { detail: e.detail } : {}) }, e.status);

function view(site: Site, config: Config) {
  return { ...site, url: siteUrl(config, site.name), createdAt: new Date(site.createdAt).toISOString(), updatedAt: new Date(site.updatedAt).toISOString() };
}

function flag(v: string | null | undefined): boolean | undefined {
  if (v === null || v === undefined || v === "") return undefined;
  return v === "1" || v === "true" || v === "on" || v === "yes";
}

/** The files of an upload: multipart (`file` parts, each with a `path` part), a zip, or one HTML file. */
export async function readUpload(req: Request, limits: { maxBytes: number; maxFiles: number }) {
  const type = req.headers.get("content-type") ?? "";
  const q = new URL(req.url).searchParams;
  const fields = new Map<string, string>();
  for (const [k, v] of q) fields.set(k, v);
  let uploads: Upload[] = [];
  let hint = req.headers.get("x-filename") ?? q.get("filename") ?? "";
  const len = Number(req.headers.get("content-length") ?? 0);
  if (len > limits.maxBytes + 1024 * 1024) throw new PageError("too_large", 413);
  if (type.startsWith("multipart/form-data")) {
    const form = await req.formData().catch(() => {
      throw new PageError("bad_upload");
    });
    const files = form.getAll("file").filter((f): f is File => typeof f !== "string");
    const paths = form.getAll("path").map(String);
    for (const [k, v] of form) if (typeof v === "string" && k !== "path") fields.set(k, v);
    let total = 0;
    for (const [i, f] of files.entries()) {
      total += f.size;
      if (total > limits.maxBytes) throw new PageError("too_large", 413);
      uploads.push({ path: paths[i] || f.name, bytes: new Uint8Array(await f.arrayBuffer()) });
    }
    if (!hint) {
      const p = uploads[0]?.path ?? "";
      hint = p.includes("/") ? p.split("/")[0]! : p;
    }
  } else {
    const bytes = new Uint8Array(await req.arrayBuffer());
    if (bytes.byteLength > limits.maxBytes) throw new PageError("too_large", 413);
    if (isZip(bytes)) uploads = [{ path: "upload.zip", bytes }];
    else if (type.startsWith("text/html") || /\.html?$/i.test(hint)) uploads = [{ path: "index.html", bytes }];
    else throw new PageError("bad_upload");
  }
  if (uploads.length === 1 && isZip(uploads[0]!.bytes)) {
    try {
      uploads = readZip(uploads[0]!.bytes, limits);
    } catch (e) {
      if (e instanceof ZipError) throw new PageError(/limit/.test(e.message) ? "too_large" : "zip_invalid", 400, e.message);
      throw e;
    }
  }
  if (uploads.length > limits.maxFiles) throw new PageError("too_many_files", 400, `${uploads.length} > ${limits.maxFiles}`);
  return { uploads, fields, hint: hint.replace(/\.zip$/i, "") };
}

function visibility(v: string | undefined): Visibility | undefined {
  if (v === undefined || v === "") return undefined;
  if (v === "public" || v === "unlisted") return v;
  throw new PageError("bad_request", 400, "visibility");
}

/** A write from a browser must come from this page's own origin. */
export function refuseCrossOrigin(req: Request): PageError | null {
  if (req.method === "GET" || req.method === "HEAD") return null;
  if (req.headers.get("sec-fetch-site") === "cross-site") return new PageError("cross_origin", 403);
  const origin = req.headers.get("origin");
  if (!origin) return null;
  if (origin === "null") return new PageError("cross_origin", 403);
  try {
    if (new URL(origin).host === (req.headers.get("host") ?? new URL(req.url).host)) return null;
  } catch {
    // unreadable origin
  }
  return new PageError("cross_origin", 403);
}

/** `wpagesData`: the wpages app's data directory, where `space pages import wpages` reads by default. */
export type Deps = { store: Store; config: Config; chat: Conversations; heartbeatMs?: number; wpagesData?: string };

export function apiRoutes({ store, config, chat, heartbeatMs = 25_000, wpagesData }: Deps): Record<string, Handler | Record<string, Handler>> {
  const limits = { maxBytes: config.maxSiteBytes, maxFiles: config.maxFiles };
  const wrap = (h: Handler): Handler => async (req) => {
    try {
      const refused = refuseCrossOrigin(req);
      if (refused) return fail(refused);
      return await h(req);
    } catch (e) {
      if (e instanceof PageError) return fail(e);
      console.error("[pages]", e);
      return fail(new PageError("internal", 500));
    }
  };
  const gcLater = () => void store.gc().catch((e) => console.error("[pages] gc", e));
  const must = (name: string) => {
    const site = store.get(name);
    if (!site) throw new PageError("not_found", 404, name);
    return site;
  };

  const publish = async (req: Req, name?: string) => {
    const { uploads, fields, hint } = await readUpload(req, limits);
    let warnings: Warning[] = [];
    // What someone changed by hand is not in the publisher's folder: say so, and where it still is.
    const target = (name ?? fields.get("name"))?.trim().toLowerCase(); // as `checkName` reads it
    const before = target && store.get(target) ? store.versions(target).find((v) => v.current) : undefined;
    const site = await store.publish({
      warnings: (w) => (warnings = w),
      name: name ?? (fields.get("name") || undefined),
      hint: fields.get("hint") || hint,
      uploads,
      visibility: visibility(fields.get("visibility")),
      spa: flag(fields.get("spa")),
      note: fields.get("note"),
      origin: cleanOrigin(fields.get("origin")),
    });
    if (before?.edited) {
      warnings = [...warnings, { code: "edited_by_hand", text: `version ${before.num} was changed by hand in W-Pages and this version replaces it; its files: space pages export ${site.name} --version ${before.num}` }];
    }
    gcLater();
    return json({ ok: true, site: view(site, config), warnings }, 201);
  };

  /** The page's live feed for its viewer: every message change and every new version, as server-sent events. */
  const live = (name: string): Response => {
    const enc = new TextEncoder();
    let off: (() => void) | null = null;
    let beat: ReturnType<typeof setInterval> | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const write = (chunk: string) => {
          try {
            controller.enqueue(enc.encode(chunk));
          } catch {
            clearInterval(beat);
            off?.();
          }
        };
        const send = (ev: unknown) => write(`data: ${JSON.stringify(ev)}\n\n`);
        write(": live\n\n");
        beat = setInterval(() => write(": keepalive\n\n"), heartbeatMs);
        off = chat.subscribe(name, (ev: LiveEvent) => {
          if (ev.type === "site") {
            const site = store.get(name);
            send(site ? { type: "site", site: view(site, config) } : { type: "gone", name });
          } else send(ev);
        });
      },
      cancel() {
        clearInterval(beat);
        off?.();
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" } });
  };

  return {
    "/api/pages/config": wrap(() =>
      json({
        ok: true,
        mode: config.domain ? "subdomain" : "path",
        domain: config.domain,
        example: siteUrl(config, "name"),
        maxSiteBytes: config.maxSiteBytes,
        port: config.sitePort,
        workDir: config.workDir,
        space: chat.available,
      })),
    "/api/pages/sites": {
      GET: wrap(() => json({ ok: true, sites: store.list().map((s) => view(s, config)) })),
      POST: wrap((req) => publish(req)),
    },
    "/api/pages/published": wrap((req) => {
      const q = new URL(req.url).searchParams, session = q.get("session") ?? "", since = Number(q.get("since") ?? NaN);
      if (!SESSION_ID.test(session) || !Number.isFinite(since)) throw new PageError("bad_request", 400, "session: a conversation's id; since: a time in ms");
      return json({ ok: true, names: store.publishedBy(session, since) });
    }),
    "/api/pages/sites/:name": {
      GET: wrap((req) => json({ ok: true, site: view(must(req.params.name!), config) })),
      PUT: wrap((req) => publish(req, req.params.name!)),
      PATCH: wrap(async (req) => {
        const b = jsonObject(await req.json().catch(() => null));
        if (!b || typeof b !== "object") throw new PageError("bad_request", 400, "JSON object");
        const site = store.update(req.params.name!, {
          visibility: visibility(b.visibility as string | undefined),
          spa: typeof b.spa === "boolean" ? b.spa : undefined,
          current: typeof b.current === "number" ? b.current : undefined,
        });
        return json({ ok: true, site: view(site, config) });
      }),
      // The folders its comments were given go too; `kept`: those with work in them that no version has.
      DELETE: wrap(async (req) => {
        const name = req.params.name!;
        must(name);
        const { published, kept } = await copiesOf(store, name, config.workDir, store.messages(name).find((m) => m.status === "running")?.id);
        store.remove(name);
        await Promise.all(published.map(dropCopy));
        gcLater();
        return json({ ok: true, kept });
      }),
    },
    "/api/pages/sites/:name/versions": {
      GET: wrap((req) => {
        const versions = store.versions(req.params.name!);
        return json({ ok: true, versions: versions.map((v) => ({ ...v, createdAt: new Date(v.createdAt).toISOString() })) });
      }),
    },
    "/api/pages/sites/:name/chat": {
      GET: wrap((req) => {
        const name = req.params.name!;
        must(name);
        return json({ ok: true, messages: store.messages(name).map(messageView), threads: store.threads(name).map(threadView), conversation: chat.describe(name) });
      }),
      POST: wrap(async (req) => {
        const name = req.params.name!;
        must(name);
        const b = jsonObject(await req.json().catch(() => null));
        if (!b || typeof b !== "object") throw new PageError("bad_request", 400, "JSON object");
        const m = await chat.send(name, { text: b.text, chips: b.chips, thread: b.thread, page: b.page });
        return json({ ok: true, message: messageView(m) }, 202);
      }),
    },
    "/api/pages/sites/:name/chat/stop": {
      POST: wrap(async (req) => {
        must(req.params.name!);
        const m = await chat.stop(req.params.name!);
        return json({ ok: true, stopped: !!m });
      }),
    },
    "/api/pages/sites/:name/threads/:id": {
      PATCH: wrap(async (req) => {
        const name = req.params.name!;
        must(name);
        const b = jsonObject(await req.json().catch(() => null));
        if (!b || typeof b.resolved !== "boolean") throw new PageError("bad_request", 400, "{ resolved: boolean }");
        return json({ ok: true, thread: threadView(chat.resolve(name, Number(req.params.id), b.resolved)) });
      }),
      DELETE: wrap((req) => {
        const name = req.params.name!;
        must(name);
        chat.deleteThread(name, Number(req.params.id));
        return json({ ok: true });
      }),
    },
    // What the viewer needs to show a version of this page's kind (`data` is the kind's; null for a plain page).
    "/api/pages/sites/:name/view": {
      GET: wrap(async (req) => {
        must(req.params.name!);
        const v = new URL(req.url).searchParams.get("v");
        const found = store.files(req.params.name!, v ? Number(v) : undefined);
        if (!found) throw new PageError("version_not_found", 404, v ?? "");
        const versions = store.versions(req.params.name!);
        const kind = kindById(versions.find((x) => x.num === found.num)?.kind ?? "page");
        const readFile = async (path: string) => (found.files[path] ? await store.objects.get(found.files[path]!.sha) : null);
        return json({ ok: true, version: found.num, kind: kind.id, data: kind.viewData ? await kind.viewData({ store, files: found.files, readFile }) : null });
      }),
    },
    // Hand edits from the viewer: the kind's own file replaced (`base`: its sha as it was read), pictures added.
    "/api/pages/sites/:name/edit": {
      POST: wrap(async (req) => {
        const site = must(req.params.name!);
        const { uploads, fields } = await readUpload(req, limits);
        const kind = kindById(site.kind);
        if (!kind.editable || !uploads.some((u) => u.path === kind.marker)) throw new PageError("bad_request", 400, `${kind.name}: nothing to edit by hand`);
        const r = await store.edit(site.name, { file: kind.marker, base: fields.get("base") ?? "", uploads, apart: fields.get("apart") === "1" });
        gcLater();
        return json({ ok: true, site: view(r.site, config), rev: r.rev });
      }),
    },
    // A version's files as a folder: the working copy under the work directory by default (docs/pages.md#the-command).
    "/api/pages/sites/:name/export": {
      POST: wrap(async (req) => {
        const name = req.params.name!;
        must(name);
        const b = (await req.json().catch(() => ({}))) as unknown;
        const f = b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
        if (f.version !== undefined && (typeof f.version !== "number" || !Number.isInteger(f.version))) throw new PageError("bad_request", 400, "version: an integer");
        if (f.to !== undefined && (typeof f.to !== "string" || !isAbsolute(f.to))) throw new PageError("bad_request", 400, "to: an absolute path");
        const dir = typeof f.to === "string" ? f.to : join(config.workDir, name);
        await assertExportFolder(dir, config.workDir);
        const r = await exportVersion(store, name, dir, typeof f.version === "number" ? f.version : undefined);
        return json({ ok: true, dir, ...r });
      }),
    },
    // `space pages import wpages` (import.ts) and `import whiteboard` (import-boards.ts); `from` is a path on this machine.
    "/api/pages/import": {
      POST: wrap(async (req) => {
        const b = (await req.json().catch(() => ({}))) as unknown;
        const f = b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
        if (f.app !== "wpages" && f.app !== "whiteboard") throw new PageError("bad_request", 400, "app: wpages or whiteboard");
        if (f.from !== undefined && (typeof f.from !== "string" || !isAbsolute(f.from))) throw new PageError("bad_request", 400, "from: an absolute path");
        if (f.app === "whiteboard") {
          if (typeof f.from !== "string") throw new PageError("bad_request", 400, "from: the app's data directory, or its main.db");
          return json({ ok: true, report: await importBoards({ store, config, from: f.from, dryRun: f.dryRun === true }) });
        }
        const from = typeof f.from === "string" ? f.from : wpagesData;
        if (!from) throw new PageError("bad_request", 400, "from: the app's data directory");
        const report = await store.exclusive(() => importWpages({ store, config, from, dryRun: f.dryRun === true }));
        if (!report.dryRun) gcLater();
        return json({ ok: true, report });
      }),
    },
    "/api/pages/sites/:name/live": {
      GET: wrap((req) => {
        must(req.params.name!);
        return live(req.params.name!);
      }),
    },
    [OVERLAY_PATH]: () =>
      new Response(OVERLAY_JS, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" } }),
  };
}

/** Where the viewer's preview and its overlay are served, on the Server's own port. */
export const PREVIEW_BASE = "/pages/preview";
export const PREVIEW_CSP = `sandbox ${PREVIEW_SANDBOX}`;

/** `<name>@<version>/<path>`, or `<peer>/<name>@<version>/<path>` for a page on another machine (peers.ts). */
const PREVIEW_TAIL = /^(?:([a-z0-9][a-z0-9._-]{0,63})\/)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)@(\d{1,9})(\/.*)?$/;
export type PreviewPath = { peer?: string; name: string; num: number; rest?: string };

export function previewPath(tail: string): PreviewPath | null {
  const m = PREVIEW_TAIL.exec(tail);
  return m ? { ...(m[1] ? { peer: m[1] } : {}), name: m[2]!, num: Number(m[3]), ...(m[4] === undefined ? {} : { rest: m[4] }) } : null;
}

/** The page version a preview path is about, without the path inside it. */
export const previewId = (p: PreviewPath) => `${p.peer ? `${p.peer}/` : ""}${p.name}@${p.num}`;

/**
 * A sandboxed document is an opaque origin and sends no Referer, so the rescue that serves a
 * page's root-relative links (`/style.css`) on the pages listener cannot work in the preview. The
 * preview rewrites them in HTML attributes and CSS `url()` instead. Links built by scripts at run
 * time are not rewritten.
 */
export function rootLinks(text: string, prefix: string): string {
  return text
    .replace(/(\s(?:href|src|action|poster|data)\s*=\s*["']?)\/(?![/\\])/gi, `$1${prefix}/`)
    .replace(/(url\(\s*["']?)\/(?![/\\])/gi, `$1${prefix}/`);
}

/**
 * Where a preview is shown: `base` is the address of the version's root as the browser sees it (its
 * links are written with it), `tab` a browser tab of its own rather than the viewer's frame: the
 * page as published, with no overlay and the kind's full viewer.
 */
export type PreviewPlace = { base: string; tab?: boolean };

/**
 * One file of a page's version as the viewer frames it: any version, with the selection overlay in
 * every HTML file. The response is sandboxed into an opaque origin, so the page's own scripts cannot
 * use the Server's API. The pages listener never gets the overlay.
 */
export async function servePreview(store: Store, req: Request, path: PreviewPath, { base, tab = false }: PreviewPlace): Promise<Response> {
  const method = req.method;
  const { search } = new URL(req.url);
  if (method !== "GET" && method !== "HEAD") return notFound(method);
  if (path.rest === undefined) return new Response(null, { status: 301, headers: { location: `${base}/${search}` } });
  const found = store.files(path.name, path.num);
  if (!found) return notFound(method);
  // A kind reads the page's address from the request, which must be the one the browser sees.
  const seen = new Request(new URL(`${base}${path.rest}${search}`, req.url), { method, headers: req.headers });
  const own = await serveKindPath(store, found.site, found.files, seen, path.rest, !tab, { "content-security-policy": PREVIEW_CSP, "x-robots-tag": "noindex" });
  if (own) return own;
  const hit = resolve(found.files, found.site, path.rest);
  if (!hit) return notFound(method);
  if ("redirect" in hit) return new Response(null, { status: 301, headers: { ...BASE_HEADERS, location: `${base}${hit.redirect}${search}` } });
  return serveFile({
    store, site: found.site, files: found.files, file: hit.file, status: hit.status, req,
    headers: { "content-security-policy": PREVIEW_CSP, "cache-control": "no-cache", "x-robots-tag": "noindex" },
    // The frame's page has the overlay and the tab's has not, at one address: a tag that said the same let a browser show the tab's copy in the frame.
    variant: tab ? "tab" : "frame",
    rewrite: (text, kind) => {
      const fixed = rootLinks(text, base);
      return kind === "html" && !tab ? injectOverlay(fixed, OVERLAY_PATH) : fixed;
    },
  });
}

/** `GET /pages/preview/<name>@<version>/*` of this machine's pages, without the signed address (preview.ts). */
export function previewHandler(store: Store) {
  return async (req: Request): Promise<Response> => {
    const path = previewPath(new URL(req.url).pathname.slice(PREVIEW_BASE.length + 1));
    if (!path || path.peer) return notFound(req.method);
    return servePreview(store, req, path, { base: `${PREVIEW_BASE}/${previewId(path)}` });
  };
}
