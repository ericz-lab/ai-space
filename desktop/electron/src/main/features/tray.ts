/**
 * The tray icon (the menu bar on macOS), while Preferences › General has it on: the saved Spaces
 * (one to pick), the state, unread count and agents working of the Space on show, Open,
 * Preferences, Quit.
 */
import { join } from "node:path";
import { app } from "electron";
import type { Key } from "../../shared/i18n.ts";
import type { Ctx, Feature } from "../ctx.ts";
import { AppTray, type TrayModel } from "../tray.ts";

const STATUS: Record<string, Key> = { ready: "statusConnected", connecting: "statusConnecting", signin: "statusSignedOut", unreachable: "statusUnreachable", incompatible: "statusIncompatible" };

export function trayModel(ctx: Pick<Ctx, "brand" | "i18n" | "connections" | "spaces">): TrayModel {
  const t = ctx.i18n.t;
  const sel = ctx.spaces.selected();
  const lines: string[] = [];
  if (sel) {
    lines.push(t("trayStatus", { name: sel.conn.name, status: t(STATUS[sel.monitor.status.kind] ?? "statusConnecting") }));
    const live = sel.monitor.live;
    if (sel.monitor.status.kind === "ready") {
      lines.push(live.unread ? t("unread", { n: live.unread }) : t("noUnread"));
      if (live.running.length) lines.push(t("agentsWorking", { n: live.running.length }));
    }
  }
  return {
    tooltip: ctx.brand,
    spacesLabel: t("traySpaces"),
    spaces: ctx.connections.all().map((c) => ({ id: c.id, label: c.name, selected: c.id === sel?.conn.id })),
    lines,
    open: t("trayOpen", { brand: ctx.brand }),
    preferences: t("preferences"),
    quit: t("trayQuit", { brand: ctx.brand }),
  };
}

export const trayFeature: Feature = {
  name: "tray",
  register(ctx) {
    if (ctx.flags.screenshot) return;
    const tray = new AppTray(join(app.getAppPath(), "assets"), {
      open: () => ctx.windows.show(),
      select: (id) => {
        ctx.spaces.select(id);
        ctx.windows.show();
      },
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
      const m = trayModel(ctx);
      const key = JSON.stringify(m);
      if (key === last && tray.shown) return;
      last = key;
      tray.show(m);
    };
    ctx.settings.onChange(update);
    ctx.spaces.onChange(update);
    ctx.connections.onChange(update);
    update();
  },
};
