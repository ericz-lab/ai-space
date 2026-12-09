import { bodyFields } from "../decode.ts";
import type { PreviewService } from "./preview.ts";
import { CHECK_PATH } from "./preview-protocol.ts";
import { DevelopError } from "./service.ts";

/**
 * The Preview tab's routes (docs/develop.md#preview). Under the session, the owner's only like the
 * page's other routes (an app's token or any other credential: 403):
 *
 *   GET  /api/develop/sessions/:id/preview                   { address, app: { name, title, url } | null, spacePorts }
 *   PUT  /api/develop/sessions/:id/preview                   { address: string | null } → { address }: kept for the session
 *   POST /api/develop/sessions/:id/preview/token             { origin } → { token, expiresAt }: for the frame, bound to that origin
 *   GET  /api/develop/sessions/:id/preview/probe?url=&origin= { frame: allowed | refused | unknown, by?, value?, url, status?, error? }
 *
 * And one public route, which a page in the frame asks on the origin its script came from (through
 * the router for an app, or the Space's own address):
 *
 *   GET  /_space/preview/check?token=                        { ok: true, origin } | 404 { ok: false }
 *
 * It answers any origin (`Access-Control-Allow-Origin: *`): the token is the secret, and all it tells
 * is which panel origin the token was made for.
 */

type Handler = (req: Request & { params: Record<string, string> }, server?: unknown) => Response | Promise<Response>;
type Routes = Record<string, Partial<Record<"GET" | "POST" | "PUT", Handler>>>;

export type DevelopPreviewApiOptions = {
  preview: PreviewService;
  /** `null` for the owner; anything else is refused. Absent: everyone is the owner. */
  callerApp?: (req: Request) => Promise<string | null>;
  /** A viewer at this machine (hosts.ts `localViewer`), who is given an app's loopback address. */
  localViewer?: (req: Request, server: unknown) => boolean;
};

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ ok: status < 400, ...(body as object) }), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });
}
const error = (status: number, message: string) => json({ error: message }, status);

const idOf = (raw: string | undefined): number => {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) throw new DevelopError(400, `not an id: ${raw}`);
  return id;
};

export function createDevelopPreviewRoutes(opts: DevelopPreviewApiOptions): Routes {
  const { preview } = opts;
  const owner =
    (h: (req: Request & { params: Record<string, string> }, id: number, server: unknown) => Response | Promise<Response>): Handler =>
    async (req, server) => {
      if (opts.callerApp && (await opts.callerApp(req)) !== null) return error(403, "the Develop page is the owner's");
      try {
        return await h(req, idOf(req.params.id), server);
      } catch (e) {
        if (e instanceof DevelopError) return error(e.status, e.message);
        return error(500, (e as Error).message || String(e));
      }
    };
  const body = async (req: Request) => {
    const b = await bodyFields(req);
    if (!b) throw new DevelopError(400, "body must be a JSON object");
    return b;
  };

  return {
    "/api/develop/sessions/:id/preview": {
      GET: owner(async (req, id, server) => json(await preview.view(id, opts.localViewer?.(req, server) === true))),
      PUT: owner(async (req, id) => {
        const b = await body(req);
        if (b.address !== null && typeof b.address !== "string") return error(400, "address must be a string or null");
        return json({ address: preview.setAddress(id, b.address) });
      }),
    },
    "/api/develop/sessions/:id/preview/token": {
      POST: owner(async (req, id) => {
        const b = await body(req);
        const origin = typeof b.origin === "string" ? b.origin : "";
        // A browser's write names its own origin; the token is bound to that one, whatever the body says.
        const sent = req.headers.get("origin");
        if (sent && sent !== "null" && sent !== origin) return error(400, "origin must be the page's own origin");
        return json(preview.issue(id, origin), 201);
      }),
    },
    "/api/develop/sessions/:id/preview/probe": {
      GET: owner(async (req, id) => {
        const q = new URL(req.url).searchParams;
        const url = q.get("url") ?? "";
        if (!url) return error(400, "url is required");
        return json(await preview.probe(id, url, q.get("origin") ?? ""));
      }),
    },
  };
}

/** The frame's check of a token, public (docs/develop.md#preview). */
export function createPreviewCheckRoutes(preview: PreviewService): Routes {
  const cors = { "access-control-allow-origin": "*" };
  return {
    [CHECK_PATH]: {
      GET: (req) => {
        const origin = preview.check(new URL(req.url).searchParams.get("token") ?? "");
        return origin ? json({ origin }, 200, cors) : json({}, 404, cors);
      },
    },
  };
}
