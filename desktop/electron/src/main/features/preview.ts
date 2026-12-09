/**
 * The Develop page's Preview tab drawn by the client (docs/electron-desktop.md#the-develop-preview):
 * the `preview.*` calls of a Space's panel frame, relayed by the window's page with that frame's
 * Space (src/renderer/shell/frame-bridge.ts), answered by src/main/preview-views.ts; its events go
 * back the same way, to that Space's panel frame only.
 */
import { join } from "node:path";
import { app, nativeTheme } from "electron";
import { NATIVE_COMMANDS, type NativeCommand, type NativeEvent, type NativeLog, type NativeShot, type NativeView, isSessionId, parsePlace } from "../../../../../src/space/develop/preview-native.ts";
import type { Feature } from "../ctx.ts";
import type { Result } from "../../shared/ipc.ts";
import { isString } from "../ipc.ts";
import { PreviewViews, readPickScript } from "../preview-views.ts";

type Shell = "clear" | "covered" | "hidden";

declare module "../../shared/ipc.ts" {
  interface Invokes {
    /** The panel's Preview tab in this client: `doc` is its document (another one forgets that Space's views). */
    "preview.hello": (conn: string, doc: number) => Result<{ v: 1 }>;
    /** The session's view, made when it has none; `spacePorts` the Space's own ports (GET …/preview). */
    "preview.show": (conn: string, session: number, o: { spacePorts?: number[] }) => Result<NativeView>;
    /** Where the view goes (the window page's CSS pixels), and what the window's page has over it. */
    "preview.place": (conn: string, session: number, place: unknown, shell: Shell) => void;
    "preview.go": (conn: string, session: number, address: string, typed: boolean) => Result<{ url: string }>;
    "preview.command": (conn: string, session: number, command: NativeCommand) => void;
    "preview.pick": (conn: string, session: number, on: boolean) => Result<true>;
    "preview.capture": (conn: string, session: number, selector: string | null) => Result<NativeShot>;
    "preview.logs": (conn: string, session: number) => Result<{ page: string; logs: NativeLog[] }>;
    "preview.clearLogs": (conn: string, session: number) => void;
    "preview.frozen": (conn: string, session: number) => void;
    "preview.drop": (conn: string, session: number) => void;
  }
  interface Events {
    preview: { conn: string; event: NativeEvent };
  }
}

/** Chromium's own user agent: a previewed page sees a browser, not the client. */
function plainUserAgent(): string {
  return app.userAgentFallback
    .split(" ")
    .filter((p) => !/^(Electron|ai-space-desktop|AI Space|AISpace\w*)\//i.test(p))
    .join(" ");
}

export const previewFeature: Feature = {
  name: "preview",
  register(ctx) {
    const views = new PreviewViews({
      log: ctx.log,
      // The client's rule for a link leaving a page: an app's tab of the Space, else the system browser.
      openExternal: (url) => ctx.nav.openUrl(url),
      background: () => (nativeTheme.shouldUseDarkColors ? "#1c1c1e" : "#ffffff"),
      quiet: !!ctx.flags.screenshot,
      pickScript: () => readPickScript(join(app.getAppPath(), "dist", "preview-pick.js")),
      win: () => ctx.windows.main(),
      gates: (conn) => {
        const win = ctx.windows.main();
        const s = ctx.state.get();
        return {
          selected: !!s.selected && s.selected.toLowerCase() === conn.toLowerCase(),
          appInFront: ctx.tabs.covering,
          windowShown: !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized(),
        };
      },
      push: (conn, event) => {
        const win = ctx.windows.main();
        if (win && !win.isDestroyed()) win.webContents.send("preview", { conn, event });
      },
      userAgent: plainUserAgent,
    });
    previewViews = views;
    const space = (conn: unknown) => (typeof conn === "string" ? ctx.spaces.get(conn) : undefined);
    const ok = <T>(data: T): Result<T> => ({ ok: true, data });
    const bad = (error: string): Result<never> => ({ ok: false, error });

    ctx.ipc.handle("preview.hello", (_e, conn, doc) => {
      if (!space(conn) || typeof doc !== "number" || !Number.isFinite(doc)) return bad("no Space");
      views.hello(conn, doc);
      return ok({ v: 1 as const });
    });
    ctx.ipc.handle("preview.show", (_e, conn, session, o) => {
      const sp = space(conn);
      if (!sp || !isSessionId(session)) return bad("no session");
      const ports = Array.isArray(o?.spacePorts) ? o.spacePorts.filter((p): p is number => Number.isInteger(p) && p > 0 && p < 65536).slice(0, 32) : [];
      return ok(views.show(sp.conn.id, session, { url: sp.conn.url, ports }));
    });
    ctx.ipc.handle("preview.place", (_e, conn, session, raw, shell) => {
      const sp = space(conn);
      const place = parsePlace(raw);
      if (!sp || !isSessionId(session) || !place) return;
      views.place(sp.conn.id, session, place, shell === "covered" || shell === "hidden" ? shell : "clear");
    });
    ctx.ipc.handle("preview.go", (_e, conn, session, address, typed) => {
      const sp = space(conn);
      if (!sp || !isSessionId(session) || !isString(address, 2100)) return bad("invalid");
      const c = views.go(sp.conn.id, session, address, typed === true);
      return c.ok ? ok({ url: c.url }) : bad(c.reason);
    });
    ctx.ipc.handle("preview.command", (_e, conn, session, command) => {
      const sp = space(conn);
      if (sp && isSessionId(session) && NATIVE_COMMANDS.includes(command)) views.command(sp.conn.id, session, command);
    });
    ctx.ipc.handle("preview.pick", async (_e, conn, session, on) => {
      const sp = space(conn);
      if (!sp || !isSessionId(session)) return bad("no session");
      return (await views.pick(sp.conn.id, session, on === true)) ? ok(true as const) : bad("not shown");
    });
    ctx.ipc.handle("preview.capture", async (_e, conn, session, selector) => {
      const sp = space(conn);
      if (!sp || !isSessionId(session) || (selector !== null && !isString(selector, 300))) return bad("invalid");
      const shot = await views.capture(sp.conn.id, session, selector);
      return shot ? ok(shot) : bad("no picture");
    });
    ctx.ipc.handle("preview.logs", (_e, conn, session) => {
      const sp = space(conn);
      return sp && isSessionId(session) ? ok(views.logs(sp.conn.id, session)) : bad("no session");
    });
    ctx.ipc.handle("preview.clearLogs", (_e, conn, session) => {
      const sp = space(conn);
      if (sp && isSessionId(session)) views.clearLogs(sp.conn.id, session);
    });
    ctx.ipc.handle("preview.frozen", (_e, conn, session) => {
      const sp = space(conn);
      if (sp && isSessionId(session)) views.frozenDrawn(sp.conn.id, session);
    });
    ctx.ipc.handle("preview.drop", (_e, conn, session) => {
      const sp = space(conn);
      if (sp && isSessionId(session)) views.drop(sp.conn.id, session);
    });

    // The Space on show, an app's tab in front, the route: every view's gates again.
    ctx.state.onChange(() => views.refresh());
    // A Space removed: its views close and its preview data goes.
    ctx.connections.onChange(() => {
      const ids = new Set(ctx.connections.all().map((c) => c.id.toLowerCase()));
      for (const v of views.list()) if (!ids.has(v.conn.toLowerCase())) views.forget(v.conn, true);
    });
  },
};

/** The views, for a driven flow (src/main/preview-drive.ts). */
export let previewViews: PreviewViews | null = null;

