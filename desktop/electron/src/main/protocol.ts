/**
 * The `aispace-ui:` scheme (src/shared/scheme.ts): the shell's files on `shell`, the settings view's on `settings`, and on
 * `space-<id>` the panel's bundled files and, for every other path, the Space's own answer through
 * its session (src/main/proxy.ts). Registered as a standard, secure scheme with fetch and streaming,
 * so the panel's `fetch` and `EventSource` work as on its own origin in a browser.
 */
import { protocol, session } from "electron";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import { connOfUrl, SCHEME, SETTINGS_HOST, SHELL_HOST } from "../shared/scheme.ts";
import { WS_PATH } from "../shared/ws-wire.ts";
import { proxy } from "./proxy.ts";
import { cookieHeader } from "./space-socket.ts";
import type { Space } from "./spaces.ts";
import type { SocketBridge } from "./ws-bridge.ts";

export function registerScheme(): void {
  protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true, codeCache: true } }]);
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".json": "application/json",
  ".woff2": "font/woff2",
};

/** A file of a folder by its path below it, never above it. */
export async function serveFile(root: string, path: string): Promise<Response | undefined> {
  const clean = normalize(join(root, decodeURIComponent(path || "index.html")));
  if (clean !== root && !clean.startsWith(root + sep)) return undefined;
  try {
    const body = await readFile(clean);
    return new Response(body, { headers: { "content-type": TYPES[extname(clean)] ?? "application/octet-stream", "cache-control": "no-cache" } });
  } catch {
    return undefined;
  }
}

export type ProtocolOptions = {
  rendererDir: string;
  space: (connId: string) => Space | undefined;
  onSignIn: (connId: string) => void;
  onUnreachable: (connId: string) => void;
  onWrite: (connId: string) => void;
  /** The panel's WebSockets (`/_desktop/ws…`), opened on the Space (src/main/ws-bridge.ts). */
  sockets: SocketBridge;
  /** Each request of a Space's origin, its path (a driven flow counts what an action asked the Space for). */
  onRequest?: (connId: string, path: string) => void;
};

/** The Cookie header a Space's session sends to `url` (HttpOnly ones included: this is the main process). */
export async function sessionCookies(space: Space, url: string): Promise<string> {
  return cookieHeader(await space.session.cookies.get({ url }));
}

export function handleScheme(o: ProtocolOptions): void {
  const own: Record<string, string> = { [SHELL_HOST]: join(o.rendererDir, "shell"), [SETTINGS_HOST]: join(o.rendererDir, "settings") };
  const panelDir = join(o.rendererDir, "panel");
  session.defaultSession.protocol.handle(SCHEME, async (req) => {
    const u = new URL(req.url);
    const dir = own[u.host];
    if (dir) {
      if (req.method !== "GET") return new Response(null, { status: 405 });
      return (await serveFile(dir, u.pathname.replace(/^\/+/, ""))) ?? new Response("not found", { status: 404 });
    }
    const connId = connOfUrl(req.url);
    const space = connId ? o.space(connId) : undefined;
    if (!space) return new Response("no such Space", { status: 404 });
    o.onRequest?.(space.conn.id, u.pathname + u.search);
    if (u.pathname === WS_PATH || u.pathname.startsWith(`${WS_PATH}/`))
      return o.sockets.handle(req, {
        connId: space.conn.id,
        space: space.conn.url,
        cookies: (url) => sessionCookies(space, url),
        userAgent: space.session.getUserAgent(),
        onFailed: () => space.monitor.nudge(),
      });
    return proxy(req, {
      space: space.conn.url,
      fetch: space.fetch,
      stream: space.stream,
      cache: space.cache,
      files: (path) => serveFile(panelDir, path || "panel.html"),
      onSignIn: () => o.onSignIn(space.conn.id),
      onUnreachable: () => o.onUnreachable(space.conn.id),
      onWrite: () => o.onWrite(space.conn.id),
    });
  });
}
