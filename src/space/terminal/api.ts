import type { Server, WebSocketHandler } from "bun";
import type { PeerHub } from "../peers/hub.ts";
import { type TerminalService, type Ticket, TooManySessions, type WsAttachment, type WsData } from "./service.ts";
import { callerName, sameOrigin } from "../auth/caller.ts";
import { bodyFields } from "../decode.ts";
import { error, json } from "../http.ts";

export { sameOrigin };

/** Through the hub's mirror (/api/peer/terminal/…). A Develop session is of this machine's own panel only: its shell and its CLI are not opened there. */
const mirrored = (req: Request): boolean => new URL(req.url).pathname.startsWith("/api/peer/");

/**
 * HTTP surface of the terminal, shaped as a Bun.serve `routes` table, plus
 * the one `websocket` handler the server needs.
 *
 *   GET    /api/terminal                       status, the machines a terminal can open on, open and recent sessions
 *   POST   /api/terminal/sessions              { cols, rows, develop?, keep? } → { id, ticket, expiresIn }; header x-terminal-passphrase when one is set;
 *                                              `develop` (a Develop session's id) starts the shell in that session's directory;
 *                                              `keep: true` also answers { resume, keepMs }: the key that takes the session up again after a lost connection
 *   POST   /api/terminal/sessions/:id/resume   { key, offset?, cols?, rows? } → { id, ticket, expiresIn }, with the same checks as opening one
 *   DELETE /api/terminal/sessions/:id          end a session
 *   GET    /api/terminal/ws?ticket=            the session's socket: binary frames are keystrokes and output,
 *                                              text frames are JSON control ({type:"resize"}, {type:"exit"}, …)
 *
 *   GET    /api/peers/:peer/terminal           ┐ the same on a peer machine: forwarded to its /api/peer/terminal/…
 *   POST   /api/peers/:peer/terminal/sessions  │ with the hub's bearer token; the socket is bridged frame by frame
 *   POST   /api/peers/:peer/terminal/sessions/:id/resume │
 *   DELETE /api/peers/:peer/terminal/sessions/:id │
 *   GET    /api/peers/:peer/terminal/ws        ┘
 *
 * Like the other panel routes these carry no bearer token (docs/panel.md);
 * what they add is a same-origin check on every request that opens, takes up or ends a
 * session, so a page on another site that a logged-in operator visits cannot
 * open a shell through their browser, and the one-time ticket, so the socket
 * carries no standing credential. docs/terminal.md has the whole boundary.
 */

export type TerminalApiOptions = {
  service: TerminalService;
  /** What this machine is called in the machine list (SPACE_NAME). */
  name: string;
  /** Peer machines whose terminals this panel can open. */
  hub?: PeerHub;
  /**
   * A Develop session's directory, resolved by the Develop service from the session's id
   * (docs/develop.md#terminal); null for no such session or a directory that is gone. The one way a
   * session starts somewhere other than the workspace root: the browser names a session, never a path.
   */
  developCwd?: (session: number) => Promise<string | null>;
  // Develop: chat or CLI (docs/develop.md#chat-or-cli)
  /**
   * The session's runtime CLI instead of a shell (`cli: true` beside `develop`): the Develop side
   * makes it ready (no chat turn running, the live process stopped, a snapshot, the launcher) and
   * says the command; or why not. The browser still names only the session.
   */
  developCli?: (session: number) => Promise<DevelopCliStart | { ok: false; status: number; error: string }>;
};

/** A Develop session's CLI, ready to start in a terminal session. */
export type DevelopCliStart = {
  ok: true;
  cwd: string;
  cmd: string[];
  /** The terminal session it runs in. */
  started(terminal: string): void;
  onEnd(reason: string, code: number | null): void;
  /** No terminal session was made (the cap): undo the preparation. */
  cancel(): void;
};

const numberOf = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);

type Req = Request & { params: Record<string, string> };
type Handler = (req: Req, server: Server<WsData>) => Response | undefined | Promise<Response | undefined>;
type Routes = Record<string, Handler | Partial<Record<"GET" | "POST" | "DELETE", Handler>>>;

export type MachineView = {
  name: string;
  /** Set for a peer machine; the routes are then under /api/peers/<peer>/terminal. */
  peer?: string;
  /** Whether that machine offers a terminal at all. */
  enabled: boolean;
  health: "ok" | "down";
};

const FORWARD_TIMEOUT_MS = 8_000;
export const PASSPHRASE_HEADER = "x-terminal-passphrase";
const MAX_QUEUE = 256;
const PING_MS = 25_000;

export function createTerminalRoutes(opts: TerminalApiOptions): Routes {
  const { service, hub } = opts;

  const guarded =
    (h: Handler): Handler =>
    async (req, server) => {
      if (!sameOrigin(req)) return error(403, "cross-origin request refused");
      try {
        return await h(req, server);
      } catch (e) {
        if (e instanceof TooManySessions) return error(429, e.message);
        return error(400, (e as Error).message ?? String(e));
      }
    };

  /** What stands in front of a shell, a new one or one taken up again: the terminal is on here, and the passphrase. */
  const refusal = (req: Request): Response | undefined => {
    if (!service.enabled) return error(404, service.config.enabled ? "no pseudo-terminal available on this machine (needs Bun.Terminal or python3)" : "terminal is not enabled (SPACE_TERMINAL_ENABLED)");
    const pass = service.checkPassphrase(req.headers.get(PASSPHRASE_HEADER));
    if (pass === "required") return error(401, "passphrase required");
    if (pass === "wrong") return error(401, "passphrase wrong");
    if (pass === "locked") return error(429, "too many wrong passphrases; try again in a minute");
    return undefined;
  };

  const machines = (): MachineView[] => [
    { name: opts.name, enabled: service.enabled, health: "ok" },
    ...(hub?.status().map((s) => ({ name: s.name, peer: s.name, enabled: hub.get(s.name)?.snapshot?.terminal === true, health: s.health })) ?? []),
  ];

  const routes: Routes = {
    "/api/terminal": {
      GET: () => json({ ok: true, ...service.status(), machines: machines(), sessions: service.list(), recent: service.recent() }),
    },

    "/api/terminal/sessions": {
      POST: guarded(async (req) => {
        const refused = refusal(req);
        if (refused) return refused;
        const body = (await bodyFields(req)) ?? {};
        const asked = {
          cols: numberOf(body.cols),
          rows: numberOf(body.rows),
          agent: req.headers.get("user-agent") ?? "",
          // Only a client that can come back asks for it: for any other a lost connection ends the shell.
          ...(body.keep === true ? { keep: { caller: callerName(req) } } : {}),
        };
        let cwd: string | undefined;
        // Develop: chat or CLI
        if (body.cli !== undefined) {
          if (body.cli !== true || typeof body.develop !== "number" || !Number.isSafeInteger(body.develop) || body.develop <= 0) return error(400, "cli needs develop: a Develop session's id");
          if (!opts.developCli || mirrored(req)) return error(404, "the Develop page's CLI is not served here");
          const cli = await opts.developCli(body.develop);
          if (!cli.ok) return error(cli.status, cli.error);
          let t: Ticket;
          try {
            t = service.create({ ...asked, cwd: cli.cwd, cmd: cli.cmd, onEnd: cli.onEnd });
          } catch (e) {
            cli.cancel();
            throw e;
          }
          cli.started(t.id);
          return json({ ok: true, ...t });
        }
        if (body.develop !== undefined) {
          if (typeof body.develop !== "number" || !Number.isSafeInteger(body.develop) || body.develop <= 0) return error(400, "develop must be a Develop session's id");
          const dir = opts.developCwd && !mirrored(req) ? await opts.developCwd(body.develop) : null;
          if (!dir) return error(404, `no Develop session #${body.develop} with a directory on this machine`);
          cwd = dir;
        }
        return json({ ok: true, ...service.create({ ...asked, ...(cwd ? { cwd } : {}) }) });
      }),
    },

    "/api/terminal/sessions/:id/resume": {
      POST: guarded(async (req) => {
        const refused = refusal(req);
        if (refused) return refused;
        const body = (await bodyFields(req)) ?? {};
        const t = service.resume(req.params.id ?? "", { key: typeof body.key === "string" ? body.key : "", caller: callerName(req), offset: numberOf(body.offset), cols: numberOf(body.cols), rows: numberOf(body.rows) });
        // One answer for a session that is not there, a wrong key and another caller.
        return t ? json({ ok: true, ...t }) : error(404, "no such session to take up again");
      }),
    },

    "/api/terminal/sessions/:id": {
      DELETE: guarded((req) => (service.kill(req.params.id ?? "") ? json({ ok: true }) : error(404, "no such session"))),
    },

    "/api/terminal/ws": {
      GET: guarded((req, server) => {
        const ticket = new URL(req.url).searchParams.get("ticket") ?? "";
        const s = ticket ? service.redeem(ticket) : undefined;
        if (!s) return error(401, "ticket is unknown, used or expired");
        const attachment = service.attachment(s.id, s.resume);
        if (server.upgrade(req, { data: { attachment } })) return undefined;
        if (!s.resume) service.kill(s.id, "upgrade failed");
        return error(400, "expected a websocket upgrade");
      }),
    },
  };

  if (!hub) return routes;

  const clientOf = (name: string | undefined) => (name ? hub.get(name) : undefined);

  /** Forward to the same path on the peer with `/api/peers/<peer>` replaced by `/api/peer`, the passphrase header along. */
  const proxy =
    (timeoutMs?: number): Handler =>
    async (req) => {
      const client = clientOf(req.params.peer);
      if (!client) return error(404, `unknown peer: ${req.params.peer}`);
      const u = new URL(req.url);
      const path = u.pathname.replace(/^\/api\/peers\/[^/]+/, "/api/peer") + u.search;
      const pass = req.headers.get(PASSPHRASE_HEADER);
      try {
        return await client.forward(req, path, { ...(timeoutMs ? { timeoutMs } : {}), ...(pass ? { headers: { [PASSPHRASE_HEADER]: pass } } : {}) });
      } catch (e) {
        return error(502, `peer ${client.name} unreachable: ${String((e as Error).message ?? e).slice(0, 200)}`);
      }
    };

  routes["/api/peers/:peer/terminal"] = { GET: proxy(FORWARD_TIMEOUT_MS) };
  routes["/api/peers/:peer/terminal/sessions"] = { POST: guarded(proxy(FORWARD_TIMEOUT_MS)) };
  routes["/api/peers/:peer/terminal/sessions/:id/resume"] = { POST: guarded(proxy(FORWARD_TIMEOUT_MS)) };
  routes["/api/peers/:peer/terminal/sessions/:id"] = { DELETE: guarded(proxy(FORWARD_TIMEOUT_MS)) };
  routes["/api/peers/:peer/terminal/ws"] = {
    GET: guarded((req, server) => {
      const client = clientOf(req.params.peer);
      if (!client) return error(404, `unknown peer: ${req.params.peer}`);
      const ticket = new URL(req.url).searchParams.get("ticket") ?? "";
      if (!ticket) return error(401, "ticket is required");
      // Over HTTPS with the hub's token, or over the peer's package connection (peers/client.ts `socket`).
      const attachment = bridgeTo(() => client.socket(`/api/peer/terminal/ws?ticket=${encodeURIComponent(ticket)}`), `peer ${client.name}`);
      if (server.upgrade(req, { data: { attachment } })) return undefined;
      return error(400, "expected a websocket upgrade");
    }),
  };
  return routes;
}

/** The server's `websocket` option: every terminal socket delegates to the attachment it was upgraded with. */
export const terminalWebSocket: WebSocketHandler<WsData> = {
  open: (ws) => {
    // A ping every 25 s: a tunnel's edge drops a socket idle for ~100 s, and a shell showing a prompt is idle.
    ws.data.pinger = setInterval(() => {
      try {
        ws.ping();
      } catch {
        /* closed */
      }
    }, PING_MS);
    ws.data.attachment.open(ws);
  },
  message: (ws, m) => ws.data.attachment.message(ws, m),
  close: (ws, code, reason) => {
    clearInterval(ws.data.pinger);
    ws.data.attachment.close(ws, code, reason);
  },
  drain: (ws) => ws.data.attachment.drain?.(ws),
  ping: (ws) => ws.data.attachment.alive?.(ws),
  pong: (ws) => ws.data.attachment.alive?.(ws),
  // Keystrokes are small; a paste is bounded so a client cannot hold megabytes in the server.
  maxPayloadLength: 1024 * 1024,
  // Bun's own idle cut, well above the ping period; the session's idle limit is the service's.
  idleTimeout: 960,
};

/**
 * A browser socket on the hub bridged to a session socket on the peer: frames
 * pass through unchanged in both directions, the peer's close code and reason
 * reach the browser, and the browser leaving closes the peer side. The peer app
 * proxy (docs/peers.md) bridges an app's own socket the same way, on both sides;
 * `target` names the far end in the close reason ("peer david", "app media").
 */
export function bridge(url: string, headers: Record<string, string>, target: string): WsAttachment {
  return bridgeTo(() => new WebSocket(url, { headers } as unknown as string[]), target);
}

/** `bridge` to a socket `open` makes: a WebSocket, or a peer's socket over a package connection (peers/client.ts `socket`). */
export function bridgeTo(open: () => WebSocket, target: string): WsAttachment {
  let up: WebSocket | undefined;
  let queue: (string | Uint8Array)[] = [];
  return {
    open(ws) {
      let opened = false;
      let failure = "";
      try {
        up = open();
      } catch (e) {
        ws.close(4002, `${target} unreachable: ${(e as Error).message}`.slice(0, 120));
        return;
      }
      up.binaryType = "arraybuffer";
      up.onopen = () => {
        opened = true;
        for (const m of queue) up!.send(m);
        queue = [];
      };
      up.onmessage = (e) => {
        if (ws.readyState !== 1) return;
        ws.send(typeof e.data === "string" ? e.data : new Uint8Array(e.data as ArrayBuffer));
      };
      up.onclose = (e) => {
        if (ws.readyState !== 1) return;
        // Only 1000 and 3000-4999 may be sent; anything else (a dropped connection, a 401) becomes 4002 with the reason.
        const code = e.code === 1000 || (e.code >= 3000 && e.code <= 4999) ? e.code : 4002;
        const why = e.reason || failure;
        const reason = opened ? e.reason || "peer closed" : `${target} refused the socket${why ? ` (${why})` : ""}`;
        ws.close(code, reason.slice(0, 120));
      };
      // onclose follows. Bun 1.3 put the cause of a socket that never opened in the close reason; Bun 1.4 leaves
      // the reason empty and says it only here ("WebSocket connection to '…' failed: Expected 101 status code: 404").
      up.onerror = (e) => {
        const m = String((e as ErrorEvent).message ?? "");
        if (!opened && m) failure = m.replace(/^WebSocket connection to .* failed: /, "");
      };
    },
    message(_ws, m) {
      const frame = typeof m === "string" ? m : new Uint8Array(m.buffer, m.byteOffset, m.byteLength);
      if (up?.readyState === 1) up.send(frame);
      else if (queue.length < MAX_QUEUE) queue.push(frame);
    },
    close() {
      queue = [];
      try {
        up?.close(1000, "client left");
      } catch {
        /* already closed */
      }
    },
  };
}

/** Whether a request asks for a WebSocket. */
export const wantsWebSocket = (req: Request): boolean => req.headers.get("upgrade")?.toLowerCase() === "websocket";
