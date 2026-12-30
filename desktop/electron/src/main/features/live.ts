/**
 * Every 30 seconds each saved Space is looked at again (src/main/monitor.ts): its state, its apps,
 * the unread count and the agents working, which the badge and the tray show. A look also runs
 * when the computer wakes or changes its network (src/main/index.ts `revive`) and when the window
 * comes to the front.
 */
import { LIVE_EVERY_MS } from "../../shared/live.ts";
import type { Feature } from "../ctx.ts";
import { Again } from "../network-watch.ts";

export const liveFeature: Feature = {
  name: "live",
  register(ctx) {
    const all = () => void ctx.spaces.refresh();
    const timer = setInterval(all, LIVE_EVERY_MS);
    timer.unref?.();
    ctx.commands.register("refresh-all", all);
    // One that went out of reach is asked sooner, so that it comes back by itself soon after its way is there again.
    const again = new Again();
    const soon = setInterval(() => {
      for (const sp of ctx.spaces.all()) if (again.due(sp.conn.id, sp.monitor.status.kind === "unreachable", Date.now())) void sp.monitor.look();
    }, 1_000);
    soon.unref?.();
  },
};
