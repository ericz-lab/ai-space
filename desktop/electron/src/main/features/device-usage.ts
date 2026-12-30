/**
 * This computer's foreground use of the Space on show
 * (src/shared/device-usage.ts; docs/usage.md): a beat every 30 seconds while one of the client's
 * windows has the focus, one on every navigation (another tab, another Space), an inactive beat
 * when the focus leaves the client, and an app open when the app on show (its tab, or inside the new shell) becomes another. The
 * bundled panel does not report it itself: its `startDeviceUsage` stands down for the client's
 * `AISpaceDesktop/` user agent and leaves it to the host app, this feature.
 *
 * The device id is one per Space address, kept in Preferences (`features["device-usage"]`). Only
 * macOS reports (`client: "macos"`): a Space accepts web, ios, macos and android, so Windows and
 * Linux wait until it knows those clients.
 */
import { app, BrowserWindow } from "electron";
import { randomUUID } from "node:crypto";
import { origin } from "../../core/url.ts";
import { appShown, DeviceUsage, usageClient } from "../../shared/device-usage.ts";
import type { Feature } from "../ctx.ts";

type Saved = { ids?: Record<string, string> };
const ID = /^[A-Za-z0-9_-]{8,64}$/;

export const deviceUsageFeature: Feature = {
  name: "device-usage",
  register(ctx) {
    const client = usageClient(ctx.platform);
    if (!client || ctx.flags.screenshot) return;
    const ids = (): Record<string, string> => {
      const v = ctx.settings.feature<Saved>("device-usage")?.ids;
      return v && typeof v === "object" ? v : {};
    };
    const usage = new DeviceUsage({
      client,
      identity: (connId) => {
        const c = ctx.connections.get(connId);
        const key = (c && origin(c.url)) ?? connId;
        const known = ids()[key];
        if (known && ID.test(known)) return known;
        const id = randomUUID().toUpperCase();
        void ctx.settings.setFeature("device-usage", { ids: { ...ids(), [key]: id } });
        return id;
      },
      send: async (connId, path, body) => {
        try {
          await ctx.spaces.get(connId)?.client.send("POST", path, body);
        } catch (e) {
          ctx.log(`device usage: ${(e as Error).message}`);
        }
      },
      newId: () => randomUUID().toUpperCase(),
      resolve: () => {
        const sp = ctx.spaces.selected();
        if (!sp || sp.monitor.status.kind !== "ready") return null;
        // The app counted is the main window's tab on show; Quick Chat or Preferences count for none.
        const main = ctx.windows.main();
        const route = ctx.nav.route();
        const inMain = !!main && BrowserWindow.getFocusedWindow() === main;
        return { space: sp.conn.id, app: inMain ? appShown(route, ctx.state.get().shell?.url) : null };
      },
    });
    app.on("browser-window-focus", () => {
      usage.setActive(true);
      usage.refresh();
    });
    app.on("browser-window-blur", () => {
      // Focus moving between the client's own windows is not leaving it.
      setTimeout(() => {
        if (!BrowserWindow.getFocusedWindow()) usage.setActive(false);
      }, 100);
    });
    // Not for a quit that waits for the pages with unsaved changes (src/main/index.ts `quit`): it comes again once they let go.
    app.on("before-quit", (e) => e.defaultPrevented || usage.setActive(false));
    let last = "";
    ctx.state.onChange((s) => {
      const key = `${s.selected ?? ""} ${s.route} ${appShown(s.route, s.shell?.url) ?? ""}`;
      if (key === last) return;
      last = key;
      usage.refresh();
    });
    // The Space on show becoming ready while in front (after a sign-in) starts its beats at once.
    let ready = false;
    ctx.spaces.onChange(() => {
      const now = ctx.spaces.selected()?.monitor.status.kind === "ready";
      if (now && !ready) usage.refresh();
      ready = now;
    });
  },
};
