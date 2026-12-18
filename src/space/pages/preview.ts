/**
 * The preview's addresses on the Server's own port (docs/pages.md#serving-and-trust). A preview is a
 * sandboxed document, an opaque origin: what it loads (its CSS, images, the next page of it) carries
 * no session cookie. So the address the viewer frames, `/pages/preview/<page>@<version>/`, is the
 * owner's and sends the browser on to `/pages/open/<signature>/<page>@<version>/`, whose signature is
 * the permission for that one version. Everything the page links to stays under it. The signing key
 * lives as long as the process: after a restart the viewer's own address signs again.
 */
import { createHmac, randomBytes } from "node:crypto";
import { tokenEquals } from "../auth/caller.ts";
import type { Handler } from "../http.ts";
import { PREVIEW_BASE, previewId, previewPath, servePreview, type PreviewPath, type PreviewPlace } from "./api.ts";
import { notFound } from "./sites.ts";
import type { Store } from "./store.ts";

export const OPEN_BASE = "/pages/open";

/** A preview of a page on another machine (peers.ts); absent: no other machine's pages here. */
export type PeerPreview = (req: Request, path: PreviewPath & { peer: string }, place: PreviewPlace) => Promise<Response>;

export function previewRoutes({ store, peer }: { store: Store; peer?: PeerPreview }): Record<string, Handler> {
  const key = randomBytes(32);
  const sign = (path: PreviewPath) => createHmac("sha256", key).update(previewId(path)).digest("hex").slice(0, 32);
  return {
    [`${PREVIEW_BASE}/*`]: (req) => {
      const url = new URL(req.url);
      const path = previewPath(url.pathname.slice(PREVIEW_BASE.length + 1));
      if (!path || (req.method !== "GET" && req.method !== "HEAD")) return notFound(req.method);
      return new Response(null, { status: 302, headers: { location: `${OPEN_BASE}/${sign(path)}/${previewId(path)}${path.rest ?? "/"}${url.search}`, "cache-control": "no-store" } });
    },
    [`${OPEN_BASE}/*`]: async (req) => {
      const rest = new URL(req.url).pathname.slice(OPEN_BASE.length + 1);
      const at = rest.indexOf("/");
      const path = previewPath(rest.slice(at + 1));
      const signature = rest.slice(0, Math.max(at, 0));
      if (!path || !tokenEquals(signature, sign(path))) return notFound(req.method);
      const place = { base: `${OPEN_BASE}/${signature}/${previewId(path)}`, tab: req.headers.get("sec-fetch-dest") === "document" };
      const { peer: machine } = path;
      if (machine === undefined) return servePreview(store, req, path, place);
      return peer ? peer(req, { ...path, peer: machine }, place) : notFound(req.method);
    },
  };
}
