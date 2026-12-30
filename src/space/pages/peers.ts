/**
 * Pages of other machines on a hub (docs/pages.md#pages-on-other-machines): read only, always read from
 * the machine that has them, nothing copied here. The lists and a page's data go through the peers'
 * own routes (`/api/peers/:peer/pages/...`, peers/api.ts); here are the machines a hub can list pages
 * of, and the preview, whose links are written by the peer with the address the browser sees.
 */
import { json, type Handler } from "../http.ts";
import { PREVIEW_CSP, previewPath, servePreview } from "./api.ts";
import type { PeerPreview } from "./preview.ts";
import { notFound, plain } from "./sites.ts";
import type { Store } from "./store.ts";

/** What pages need of the peer hub (peers/hub.ts). */
export type PagesPeers = {
  names(): string[];
  get(name: string): PagesPeer | undefined;
};
type PagesPeer = {
  health(): "ok" | "down";
  snapshot?: { pages?: boolean };
  request(path: string, init: RequestInit & { headers?: Record<string, string> }): Promise<Response>;
};

/** The preview's address as the browser sees it, from the hub; and that it is a browser tab of its own. */
export const BASE_HEADER = "x-pages-base";
export const TAB_HEADER = "x-pages-tab";
/** The only bases a peer writes into a page: a hub's signed address of that very version. */
const BASE = /^\/pages\/open\/[0-9a-f]{32}\/[a-z0-9][a-z0-9._-]{0,63}\/([a-z0-9-]{1,63}@\d{1,9})$/;

const PEER_PREVIEW = "/api/peer/pages/preview";
const PREVIEW_TIMEOUT_MS = 60_000;

/** The peer side: a page's version for a hub, with the hub's address in its links. */
export function peerPreviewHandler(store: Store): Handler {
  return async (req) => {
    const path = previewPath(new URL(req.url).pathname.slice(PEER_PREVIEW.length + 1));
    const base = req.headers.get(BASE_HEADER) ?? "";
    if (!path || path.peer || BASE.exec(base)?.[1] !== `${path.name}@${path.num}`) return json({ ok: false, error: "bad_request" }, 400);
    return servePreview(store, req, path, { base, tab: req.headers.get(TAB_HEADER) === "1" });
  };
}

/**
 * The hub side. What the peer answers is shown on this Server's origin, so the sandbox is set here,
 * whatever the peer sent; a redirect is followed only inside the page.
 */
export function peerPreview(peers: PagesPeers): PeerPreview {
  return async (req, path, { base, tab }) => {
    const method = req.method;
    if (method !== "GET" && method !== "HEAD") return notFound(method);
    const client = peers.get(path.peer);
    if (!client) return notFound(method);
    const search = new URL(req.url).search;
    const range = req.headers.get("range");
    let up: Response;
    try {
      up = await client.request(`${PEER_PREVIEW}/${path.name}@${path.num}${path.rest ?? "/"}${search}`, {
        headers: { accept: "*/*", [BASE_HEADER]: base, ...(tab ? { [TAB_HEADER]: "1" } : {}), ...(range ? { range } : {}) },
        signal: AbortSignal.any([req.signal, AbortSignal.timeout(PREVIEW_TIMEOUT_MS)]),
        redirect: "manual",
      });
    } catch (e) {
      console.error(`[pages] preview of ${path.peer}/${path.name}: ${(e as Error).message}`);
      return sandboxed(plain(502, `${path.peer} is not answering right now`, `${path.peer} 现在没有回应`, method));
    }
    const type = up.headers.get("content-type") ?? "application/octet-stream";
    const location = up.headers.get("location");
    if (up.status >= 300 && up.status < 400) {
      await up.body?.cancel().catch(() => {});
      return location?.startsWith(`${base}/`) ? new Response(null, { status: up.status, headers: { location } }) : notFound(method);
    }
    // The peer's own refusal (no scope, an older version) is JSON, not a page.
    if (up.status === 401 || up.status === 403) {
      await up.body?.cancel().catch(() => {});
      return sandboxed(plain(403, `${path.peer} does not share its pages with this machine`, `${path.peer} 没有向这台机器开放页面`, method));
    }
    return sandboxed(new Response(method === "HEAD" ? null : up.body, { status: up.status, headers: { "content-type": type, ...partOf(up) } }));
  };
}

/** What says which part of a file an answer is (sites.ts `rangeOf`), for a player; none from an older peer, which sends the whole. */
function partOf(up: Response): Record<string, string> {
  const range = up.headers.get("content-range") ?? "";
  const at = /^bytes (\d+)-(\d+)\/\d+$/.exec(range);
  return {
    ...(up.headers.get("accept-ranges") === "bytes" ? { "accept-ranges": "bytes" } : {}),
    ...(range ? { "content-range": range } : {}),
    ...(at ? { "content-length": String(Number(at[2]) - Number(at[1]) + 1) } : {}),
  };
}

function sandboxed(res: Response): Response {
  const headers = new Headers(res.headers);
  headers.set("content-security-policy", PREVIEW_CSP);
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-robots-tag", "noindex");
  headers.set("cache-control", "no-cache");
  return new Response(res.body, { status: res.status, headers });
}

/** `GET /api/pages/machines`: the other machines, and whether their pages can be asked for (`old`: a version without them). */
export function machinesHandler(peers: PagesPeers | undefined): Handler {
  return () => {
    const machines = (peers?.names() ?? []).flatMap((name) => {
      const c = peers?.get(name);
      return c ? [{ name, state: c.health() !== "ok" ? "offline" : c.snapshot?.pages ? "ok" : "old" }] : [];
    });
    return json({ ok: true, machines });
  };
}
