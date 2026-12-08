import type { Server } from "bun";
import type { PeerHub } from "../peers/hub.ts";
import { bridgeTo, sameOrigin } from "../terminal/api.ts";
import type { WsData } from "../terminal/service.ts";
import { type DesktopService, TooManyDesktops } from "./service.ts";

/**
 * HTTP surface of the desktop (docs/desktop.md#routes), shaped as a Bun.serve `routes` table. The
 * socket uses the terminal's `websocket` handler: every socket delegates to the attachment it was
 * upgraded with.
 *
 *   GET    /api/desktop                    status, `here` (the panel asking is on this machine), the machines, open and recent sessions
 *   POST   /api/desktop/sessions           { quality?, display? | window? } → { id, ticket, expiresIn, modes, quality }; header x-desktop-passphrase when one is set
 *   DELETE /api/desktop/sessions/:id       end a session
 *   GET    /api/desktop/ws?ticket=         the session's socket
 *
 *   GET    /api/peers/:peer/desktop        ┐ the same on a peer machine: forwarded to its /api/peer/desktop/…,
 *   POST   /api/peers/:peer/desktop/sessions │ the socket bridged frame by frame over the peer's connection
 *   DELETE /api/peers/:peer/desktop/sessions/:id │
 *   GET    /api/peers/:peer/desktop/ws     ┘
 *
 * Same-origin on every request that opens or ends a session and on the upgrade; the socket carries no
 * standing credential, only the one-time ticket (docs/terminal.md#trust-boundary).
 */

export const DESKTOP_PASSPHRASE_HEADER = "x-desktop-passphrase";
/** Set by this space's peer routes (serve.ts) on a session asked for through a hub: the path is the channel. */
export const DESKTOP_PATH_HEADER = "x-desktop-path";
const FORWARD_TIMEOUT_MS = 8_000;

type Req = Request & { params: Record<string, string> };
type Handler = (req: Req, server: Server<WsData>) => Response | undefined | Promise<Response | undefined>;
type Routes = Record<string, Handler | Partial<Record<"GET" | "POST" | "DELETE", Handler>>>;

/** How a peer's screen travels from here: over the mesh, direct or relayed, or through a public origin. */
export type DesktopLink = "mesh-direct" | "mesh-relay" | "hub";

export type DesktopMachine = { name: string; peer?: string; enabled: boolean; health: "ok" | "down"; link?: DesktopLink };

export type DesktopApiOptions = {
  service: DesktopService;
  name: string;
  hub?: PeerHub;
  /** How a peer is reached (mesh/link.ts `createLinkOf`), undefined when not known; absent without a mesh. */
  link?: (peerName: string) => DesktopLink | undefined;
  /**
   * The request comes from a person's panel on this very machine (hosts.ts `localViewer`, the rule that
   * opens apps on loopback): the screen it would view is the one it is shown on. Absent: never.
   */
  localViewer?: (req: Request, server: unknown) => boolean;
};

export function createDesktopRoutes(opts: DesktopApiOptions): Routes {
  const { service, hub } = opts;

  const guarded =
    (h: Handler): Handler =>
    async (req, server) => {
      if (!sameOrigin(req)) return error(403, "cross-origin request refused");
      try {
        return await h(req, server);
      } catch (e) {
        if (e instanceof TooManyDesktops) return error(429, e.message);
        return error(400, (e as Error).message ?? String(e));
      }
    };

  const machines = (): DesktopMachine[] => [
    { name: opts.name, enabled: service.enabled, health: "ok" },
    ...(hub?.status().map((s): DesktopMachine => {
      const link = opts.link?.(s.name);
      return { name: s.name, peer: s.name, enabled: hub.get(s.name)?.snapshot?.desktop === true, health: s.health, ...(link ? { link } : {}) };
    }) ?? []),
  ];

  const routes: Routes = {
    "/api/desktop": {
      GET: async (req, server) => {
        await service.ready();
        // `here`: this machine's card is the screen the panel is on, so connecting would show it inside itself.
        const here = opts.localViewer?.(req, server) === true;
        return json({ ok: true, ...service.status(), here, machines: machines(), sessions: service.list(), recent: service.recent() });
      },
    },
    "/api/desktop/sessions": {
      POST: guarded(async (req) => {
        await service.ready();
        if (!service.enabled) {
          const st = service.status();
          return error(404, service.configured ? `no desktop session can open on this machine: ${st.missing.join("; ") || "nothing to offer"}` : "desktop is not enabled (SPACE_DESKTOP_ENABLED)");
        }
        const pass = service.checkPassphrase(req.headers.get(DESKTOP_PASSPHRASE_HEADER));
        if (pass === "required") return error(401, "passphrase required");
        if (pass === "wrong") return error(401, "passphrase wrong");
        if (pass === "locked") return error(429, "too many wrong passphrases; try again in a minute");
        const body = await jsonBody(req);
        const t = service.create({ path: req.headers.get(DESKTOP_PATH_HEADER) === "channel" ? "channel" : "local", agent: req.headers.get("user-agent") ?? "", quality: body.quality, display: body.display, window: body.window });
        return json({ ok: true, ...t });
      }),
    },
    "/api/desktop/sessions/:id": {
      DELETE: guarded((req) => (service.kill(req.params.id ?? "") ? json({ ok: true }) : error(404, "no such session"))),
    },
    "/api/desktop/ws": {
      GET: guarded((req, server) => {
        const ticket = new URL(req.url).searchParams.get("ticket") ?? "";
        const s = ticket ? service.redeem(ticket) : undefined;
        if (!s) return error(401, "ticket is unknown, used or expired");
        const attachment = service.attachment(s.id);
        if (server.upgrade(req, { data: { attachment } })) return undefined;
        service.kill(s.id, "upgrade failed");
        return error(400, "expected a websocket upgrade");
      }),
    },
  };

  if (!hub) return routes;

  const clientOf = (name: string | undefined) => (name ? hub.get(name) : undefined);
  const proxy =
    (timeoutMs: number): Handler =>
    async (req) => {
      const client = clientOf(req.params.peer);
      if (!client) return error(404, `unknown peer: ${req.params.peer}`);
      const u = new URL(req.url);
      const path = u.pathname.replace(/^\/api\/peers\/[^/]+/, "/api/peer") + u.search;
      const pass = req.headers.get(DESKTOP_PASSPHRASE_HEADER);
      try {
        return await client.forward(req, path, { timeoutMs, ...(pass ? { headers: { [DESKTOP_PASSPHRASE_HEADER]: pass } } : {}) });
      } catch (e) {
        return error(502, `peer ${client.name} unreachable: ${String((e as Error).message ?? e).slice(0, 200)}`);
      }
    };

  routes["/api/peers/:peer/desktop"] = { GET: proxy(FORWARD_TIMEOUT_MS) };
  routes["/api/peers/:peer/desktop/sessions"] = { POST: guarded(proxy(FORWARD_TIMEOUT_MS)) };
  routes["/api/peers/:peer/desktop/sessions/:id"] = { DELETE: guarded(proxy(FORWARD_TIMEOUT_MS)) };
  routes["/api/peers/:peer/desktop/ws"] = {
    GET: guarded((req, server) => {
      const client = clientOf(req.params.peer);
      if (!client) return error(404, `unknown peer: ${req.params.peer}`);
      const ticket = new URL(req.url).searchParams.get("ticket") ?? "";
      if (!ticket) return error(401, "ticket is required");
      const attachment = bridgeTo(() => client.socket(`/api/peer/desktop/ws?ticket=${encodeURIComponent(ticket)}`), `peer ${client.name}`);
      if (server.upgrade(req, { data: { attachment } })) return undefined;
      return error(400, "expected a websocket upgrade");
    }),
  };
  return routes;
}

/** The request's JSON object, or an empty one: the body is optional and an older viewer sends `{}` or nothing. */
async function jsonBody(req: Request): Promise<Record<string, unknown>> {
  try {
    const text = (await req.text()).slice(0, 4096);
    const v = text.trim() ? (JSON.parse(text) as unknown) : {};
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

function error(status: number, message: string): Response {
  return json({ ok: false, error: message }, status);
}
