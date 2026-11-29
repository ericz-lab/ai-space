/**
 * Inbox notifications (docs/electron-desktop.md#notifications; the Mac's `Notifier.swift`, the
 * Windows client's toasts): after each 30-second look at a Space (src/main/monitor.ts, every saved
 * Space), its unread threads new or changed since the last look are posted as system notifications,
 * at most five a look. The first look at a Space only records what is there (`InboxSeen`); the
 * record is kept per Space in `desktop-inbox-seen.json`, so a restart posts nothing twice.
 *
 * - A click opens the main window on the thread's link (an app's tab, else the browser), or on the
 *   panel's Inbox when the thread has none.
 * - Mark as Read and Done are buttons on the notification where the system has them (macOS);
 *   they `POST /api/inbox/mark` and the Space is looked at again.
 * - Preferences › Notifications turns posting off; the seen record still follows, so turning it on
 *   again brings back nothing old.
 * - The unread count of every Space: the Dock badge (src/main/index.ts), the taskbar's overlay dot
 *   on Windows (here), the tray's title and tooltip (src/main/features/tray.ts).
 */
import { app, nativeImage, Notification } from "electron";
import { join } from "node:path";
import type { InboxItem } from "../../../../linux/src/core/desktop.ts";
import { clickTarget, MAX_PER_LOOK, type MarkAction, markBody, noticeContent, parseNotifySettings, parseSeenFile, SeenRecord, totalUnread } from "../../shared/notifications.ts";
import { dotBitmap } from "../../shared/tray-icon.ts";
import type { Feature } from "../ctx.ts";
import { JsonFile } from "../files.ts";

declare module "../../shared/ipc.ts" {
  interface Invokes {
    /** Preferences › Notifications: post them or not. */
    "notifications.set": (enabled: boolean) => Result<true>;
  }
}

export const SEEN_FILE = "desktop-inbox-seen.json";

export const notificationsFeature: Feature = {
  name: "notifications",
  async register(ctx) {
    const file = new JsonFile<unknown>(join(ctx.dirs.config, SEEN_FILE));
    const seen = new SeenRecord(parseSeenFile(await file.read()));
    seen.keepOnly(ctx.connections.all().map((c) => c.id));
    const lastLook = new Map<string, number>();
    // Electron lets a notification go (and its handlers) once nothing holds it.
    const shown = new Set<Notification>();
    const enabled = () => parseNotifySettings(ctx.settings.feature("notifications")).enabled;

    ctx.ipc.handle("notifications.set", async (_e, on) => {
      if (typeof on !== "boolean") return { ok: false, error: "enabled must be a boolean" };
      await ctx.settings.setFeature("notifications", { enabled: on });
      return { ok: true, data: true };
    });

    const mark = async (connId: string, thread: string, action: MarkAction) => {
      const sp = ctx.spaces.get(connId);
      if (!sp) return;
      try {
        await sp.client.send("POST", "/api/inbox/mark", markBody(thread, action));
      } catch (e) {
        ctx.log(`notifications: mark: ${(e as Error).message}`);
      }
      await sp.monitor.look();
    };

    const open = (connId: string, item: InboxItem) => {
      const sp = ctx.spaces.get(connId);
      if (!sp) return;
      if (ctx.spaces.selected()?.conn.id !== sp.conn.id) ctx.spaces.select(sp.conn.id);
      const to = clickTarget(item, sp.conn.url);
      if (to.kind === "url") {
        ctx.windows.show();
        ctx.nav.openUrl(to.url, sp.conn.id);
      } else ctx.nav.panel({ hash: "inbox" });
    };

    const post = (connId: string, items: InboxItem[]) => {
      const sp = ctx.spaces.get(connId);
      if (!sp || !Notification.isSupported()) return;
      const mac = ctx.platform === "darwin";
      const several = ctx.connections.all().length > 1;
      for (const item of items.slice(0, MAX_PER_LOOK)) {
        const c = noticeContent(item, { id: sp.conn.id, name: sp.conn.name }, several);
        const n = new Notification({
          title: c.title,
          ...(mac ? { subtitle: c.subtitle, body: c.body } : { body: `${c.subtitle}\n${c.body}` }),
          silent: !c.sound,
          ...(mac ? { actions: [{ type: "button" as const, text: ctx.i18n.t("markRead") }, { type: "button" as const, text: ctx.i18n.t("done") }] } : {}),
        });
        shown.add(n);
        const forget = () => shown.delete(n);
        n.on("click", () => {
          forget();
          open(sp.conn.id, item);
        });
        n.on("action", (_e, index) => {
          forget();
          void mark(sp.conn.id, item.thread, index === 1 ? "done" : "read");
        });
        n.on("close", forget);
        n.on("failed", (_e, error) => {
          forget();
          ctx.log(`notifications: not shown: ${error}`);
        });
        n.on("show", () => ctx.log(`notifications: shown (${c.tag.split("/")[0]!.slice(0, 8)}…)`));
        n.show();
      }
    };

    let saving: ReturnType<typeof setTimeout> | undefined;
    const save = () => {
      clearTimeout(saving);
      saving = setTimeout(() => void file.write(seen.toFile()), 500);
    };

    const looked = (connId: string) => {
      const sp = ctx.spaces.get(connId);
      if (!sp || sp.monitor.status.kind !== "ready" || !sp.monitor.live.inbox || !sp.monitor.live.at) return;
      if (lastLook.get(sp.conn.id) === sp.monitor.live.at) return;
      lastLook.set(sp.conn.id, sp.monitor.live.at);
      const fresh = seen.fresh(sp.conn.id, sp.monitor.live.inbox);
      save();
      if (fresh.length && enabled() && !ctx.flags.screenshot) {
        ctx.log(`notifications: ${fresh.length} new on a Space`);
        post(sp.conn.id, fresh);
      }
    };

    // The taskbar button's overlay dot on Windows while something is unread (the Dock and Linux launchers take a count).
    let overlay = -1;
    const dot = ctx.platform === "win32" ? nativeImage.createFromBitmap(Buffer.from(dotBitmap(16, [0x3b, 0x30, 0xff, 0xff])), { width: 16, height: 16 }) : null;
    const badge = () => {
      if (!dot || ctx.flags.screenshot) return;
      const n = totalUnread(ctx.spaces.all().map((sp) => (sp.monitor.status.kind === "ready" ? sp.monitor.live : undefined)));
      const win = ctx.windows.main();
      if (!win || win.isDestroyed() || n === overlay) return;
      overlay = n;
      win.setOverlayIcon(n > 0 ? dot : null, n > 0 ? ctx.i18n.t("notificationsUnreadTip", { n }) : "");
    };

    ctx.spaces.onChange((id) => {
      looked(id);
      badge();
    });
    ctx.connections.onChange(() => {
      seen.keepOnly(ctx.connections.all().map((c) => c.id));
      save();
    });
    // A new main window has no overlay yet.
    app.on("browser-window-created", () => {
      overlay = -1;
      setTimeout(badge, 500);
    });
  },
};
