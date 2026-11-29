/**
 * Every 30 seconds each saved Space is looked at again (src/main/monitor.ts): its state, its apps,
 * the unread count and the agents working, which the badge and the tray show. A look also runs
 * when the computer wakes and when the window comes to the front.
 */
import { powerMonitor } from "electron";
import { LIVE_EVERY_MS } from "../../shared/live.ts";
import type { Feature } from "../ctx.ts";

export const liveFeature: Feature = {
  name: "live",
  register(ctx) {
    const all = () => void ctx.spaces.refresh();
    const timer = setInterval(all, LIVE_EVERY_MS);
    timer.unref?.();
    powerMonitor.on("resume", all);
    ctx.commands.register("refresh-all", all);
  },
};
