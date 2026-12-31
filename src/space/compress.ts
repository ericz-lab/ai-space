import { promisify } from "node:util";
import { gzip as gzipCallback } from "node:zlib";

/**
 * Answers sent compressed (docs/panel.md#compressed-answers): the page's own files, packed once
 * (web/bundle.ts), and the larger JSON reads the panel makes, packed as they are answered.
 *
 * Only what is named here: a stream of events, an app's proxied answer, a picture and a part of a file
 * (`Range`) go out as they are. A compressed answer tells by its length whether something in it repeats,
 * so nothing is packed for a request another site's page began, nor in an answer that repeats what was asked.
 */

/** Below this an answer fits the packets it goes in anyway. */
const MIN_BYTES = 1024;
/** Above this the work is done beside the event loop, so a long transcript holds up no stream. */
const ASIDE_BYTES = 32 * 1024;
const gzipAside = promisify(gzipCallback);

/** Whether the request takes `encoding` (`gzip;q=0` says no). */
export function accepts(req: Request, encoding: "gzip" | "br"): boolean {
  const named = (req.headers.get("accept-encoding") ?? "").split(",").map((part) => part.trim().split(/\s*;\s*/)).find(([name]) => name?.toLowerCase() === encoding);
  return !!named && !named.slice(1).some((p) => /^q=0(\.0*)?$/i.test(p));
}

/** Begun by a page of another site or of another name under this one; a request that does not say is a client's, or an old browser's. */
const fromElsewhere = (req: Request): boolean => ["cross-site", "same-site"].includes(req.headers.get("sec-fetch-site") ?? "");

/** `vary` names the header an answer was chosen by, so a cache keeps the forms apart. */
export function varies(headers: Headers): Headers {
  const vary = headers.get("vary");
  if (!vary) headers.set("vary", "Accept-Encoding");
  else if (vary !== "*" && !/\baccept-encoding\b/i.test(vary)) headers.set("vary", `${vary}, Accept-Encoding`);
  return headers;
}

/** The answer gzipped where the request takes that and the answer is a whole JSON text worth it; read whole for it, so never a stream. */
export async function gzipped(req: Request, res: Response): Promise<Response> {
  if (res.status !== 200 || !res.body || res.headers.has("content-encoding") || !/\bjson\b/i.test(res.headers.get("content-type") ?? "")) return res;
  const headers = varies(new Headers(res.headers));
  if (req.method !== "GET" || req.headers.has("range") || fromElsewhere(req) || !accepts(req, "gzip")) return new Response(res.body, { status: 200, headers });
  const body = new Uint8Array(await res.arrayBuffer());
  if (body.byteLength < MIN_BYTES) return new Response(body, { status: 200, headers });
  headers.set("content-encoding", "gzip");
  headers.delete("content-length");
  return new Response(body.byteLength < ASIDE_BYTES ? Bun.gzipSync(body) : new Uint8Array(await gzipAside(body)), { status: 200, headers });
}

/**
 * The panel's reads that grow with the Space: its lists, a conversation, and what a dashboard draws. None of them
 * repeats a parameter of its request beside what it reads, and searches are left out.
 */
const PACKED = [
  "/api/agents", "/api/agents/runs", "/api/agents/:app/:agent/runs", "/api/agents/:app/:agent/sessions", "/api/agents/:app/:agent/sessions/:sid",
  "/api/peers/:peer/agents/runs", "/api/peers/:peer/agents/:app/:agent/runs", "/api/peers/:peer/agents/:app/:agent/sessions", "/api/peers/:peer/agents/:app/:agent/sessions/:sid",
  "/api/apps", "/api/services", "/api/widgets", "/api/components", "/api/dashboards", "/api/interface", "/api/conversations", "/api/work",
  "/api/conversations/:id/transcript",
  "/api/develop/projects", "/api/develop/sessions", "/api/develop/sessions/:id/transcript",
  "/api/panel/layout", "/api/tasks", "/api/ops", "/api/app-catalog", "/api/model/inventory",
] as const;

/** `routes` with those reads compressed. */
export function packReads<T extends Record<string, unknown>>(routes: T, keys: readonly string[] = PACKED): T {
  const out: Record<string, unknown> = { ...routes };
  for (const key of keys) {
    const table = out[key];
    if (!table || typeof table !== "object" || !("GET" in table) || typeof table.GET !== "function") throw new Error(`no read to compress at ${key}`);
    const read = table.GET;
    out[key] = { ...table, GET: async (req: Request, server: unknown) => {
      const res: unknown = await read(req, server);
      return res instanceof Response ? gzipped(req, res) : res;
    } };
  }
  return out as T;
}
