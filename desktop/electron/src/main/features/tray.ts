/**
 * The tray icon (the menu bar on macOS), while Settings › Desktop Client › General has it on, in the menu
 * bar or the Windows notification area: each saved Space with its state (Sign In, Offline,
 * "N working"), up to three running turns (each opens its conversation as the panel's chat page in a
 * tab) and up to four unread threads (each opens its link, else the Inbox's tab, and is marked read), the
 * Inbox (its tab) with its count; this computer's Space's status line (Settings at its section); then Quick
 * Chat, Screenshot Order… and Start Live Desk (Stop Live Desk while it runs) with their shortcuts,
 * Open, Settings, Quit. The unread count
 * of every Space stands beside the icon on macOS and in the tooltip; the icon carries a dot while an
 * agent works anywhere.
 */
import { join } from "node:path";
import { app } from "electron";
import type { LiveDeskState } from "../../shared/livedesk.ts";
import type { LocalSpaceView } from "../../shared/local-space.ts";
import { clickTarget, markBody } from "../../shared/notifications.ts";
import { chatHref } from "../../../../../src/web/panel-link.ts";
import type { Feature } from "../ctx.ts";
import { AppTray } from "../tray.ts";
import { trayModel } from "../tray-menu.ts";
import { resolveUrl } from "../../core/url.ts";
import { builtinPage } from "../../shared/open.ts";

/** The accelerator Quick Chat (src/main/features/quick-chat.ts) or Quick Order (quick-order.ts) published, for the tray's label. */
type QuickChatState = { accelerator?: string | null; registered?: boolean } | undefined;

export const trayFeature: Feature = {
  name: "tray",
  register(ctx) {
    if (ctx.flags.screenshot) return;
    const show = (id: string) => {
      ctx.spaces.select(id);
      ctx.windows.show();
    };
    const tray = new AppTray(join(app.getAppPath(), "assets"), {
      open: () => ctx.windows.show(),
      select: show,
      signIn: (id) => {
        show(id);
        const sp = ctx.spaces.get(id);
        // The access layer's sign-in is the window's; the Space's own card is in the panel already.
        if (sp?.monitor.status.kind === "signin" && sp.monitor.status.via === "access") ctx.nav.go("/signin");
      },
      run: (id, runId) => {
        const sp = ctx.spaces.get(id);
        const run = sp?.monitor.live.running.find((r) => r.id === runId);
        if (!sp || !run) return show(id);
        // The chat page of that conversation, as its tab (src/shared/open.ts `routeUrl`).
        const url = resolveUrl(chatHref(run.agent, run.session), sp.conn.url);
        if (url) ctx.nav.openUrl(url, sp.conn.id);
      },
      thread: (id, thread) => {
        const sp = ctx.spaces.get(id);
        const item = sp?.monitor.live.inbox?.find((i) => i.thread === thread);
        if (!sp || !item) return show(id);
        void sp.client.send("POST", "/api/inbox/mark", markBody(thread, "read")).then(() => sp.monitor.look()).catch((e) => ctx.log(`tray: mark: ${(e as Error).message}`));
        const to = clickTarget(item, sp.conn.url);
        if (to.kind === "url") {
          if (ctx.spaces.selected()?.conn.id !== sp.conn.id) ctx.spaces.select(sp.conn.id);
          ctx.nav.openUrl(to.url, sp.conn.id);
        } else ctx.nav.perform(builtinPage("inbox"), sp.conn.id);
      },
      inbox: (id) => ctx.nav.perform(builtinPage("inbox"), id),
      quickChat: () => ctx.commands.run("quickChat.open"),
      quickOrder: () => ctx.commands.run("quickOrder.open"),
      liveDesk: () => ctx.commands.run("liveDesk.toggle"),
      startLocal: () => ctx.commands.run("localSpace.start"),
      localSettings: () => ctx.nav.settings("local-space"),
      preferences: () => ctx.commands.run("preferences"),
      quit: () => ctx.commands.run("quit"),
    });
    let last = "";
    const update = () => {
      if (!ctx.settings.get().menuBar) {
        tray.hide();
        last = "";
        return;
      }
      const qc = ctx.state.get().features["quick-chat"] as QuickChatState;
      const qo = ctx.state.get().features["quick-order"] as QuickChatState;
      const shortcutOf = (s: QuickChatState) => (s ? (s.accelerator && s.registered ? { accelerator: s.accelerator } : {}) : null);
      const ld = ctx.state.get().features.livedesk as LiveDeskState | undefined;
      const m = trayModel(ctx, shortcutOf(qc), ctx.state.get().features["local-space"] as LocalSpaceView | undefined, shortcutOf(qo), ld ? { running: ld.running, ...(ld.accelerator && ld.registered ? { accelerator: ld.accelerator } : {}) } : null);
      const key = JSON.stringify(m);
      if (key === last && tray.shown) return;
      last = key;
      tray.show(m);
    };
    ctx.settings.onChange(update);
    ctx.spaces.onChange(update);
    ctx.connections.onChange(update);
    ctx.state.onChange(update);
    update();
  },
};
