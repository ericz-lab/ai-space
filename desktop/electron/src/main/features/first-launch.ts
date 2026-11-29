/**
 * The first launch (no saved Space): the window's /welcome page offers the Space on this computer
 * (found; started when the client manages it; else installed from the Server the client carries)
 * and a remote one by its address. What is found is saved as the default Space and shown.
 */
import type { Feature } from "../ctx.ts";
import { FirstLaunch } from "../first-launch.ts";
import { localSpaceOf } from "./local-space.ts";

export const firstLaunchFeature: Feature = {
  name: "first-launch",
  register(ctx) {
    const fl = new FirstLaunch({
      local: localSpaceOf(ctx),
      onState: (v) => ctx.state.set({ firstLaunch: v }),
      onFound: async (url) => {
        const c = await ctx.connections.add(ctx.i18n.t(ctx.platform === "darwin" ? "localSpaceMac" : "localSpaceName"), url, { makeDefault: true });
        ctx.spaces.select(c.id);
        ctx.state.set({ firstLaunch: { phase: "choose", found: true } });
        ctx.nav.go("/");
        ctx.commands.run("localSpace.look");
      },
      log: ctx.log,
    });
    ctx.ipc.handle("firstLaunch.look", () => void fl.look());
    ctx.ipc.handle("firstLaunch.connectLocal", () => void fl.connectLocal());
    if (ctx.connections.all().length === 0) void fl.look();
  },
};
