/**
 * The first launch (no saved Space): the window's /welcome page offers the Space on this computer
 * (found, or installed with the release's one-command installer) and a remote one by its address.
 * What is found is saved as the default Space and shown.
 */
import { homedir } from "node:os";
import type { Feature } from "../ctx.ts";
import { FirstLaunch } from "../first-launch.ts";

export const firstLaunchFeature: Feature = {
  name: "first-launch",
  register(ctx) {
    const fl = new FirstLaunch({
      platform: ctx.platform,
      home: homedir(),
      env: process.env,
      ...(ctx.flags.localPorts ? { ports: ctx.flags.localPorts } : {}),
      onState: (v) => ctx.state.set({ firstLaunch: v }),
      onFound: async (url) => {
        const c = await ctx.connections.add(ctx.i18n.t(ctx.platform === "darwin" ? "localSpaceMac" : "localSpaceName"), url, { makeDefault: true });
        ctx.spaces.select(c.id);
        ctx.state.set({ firstLaunch: { phase: "choose", found: true } });
        ctx.nav.go("/");
      },
      log: ctx.log,
    });
    ctx.ipc.handle("firstLaunch.look", () => void fl.look());
    ctx.ipc.handle("firstLaunch.connectLocal", () => void fl.connectLocal());
    if (ctx.connections.all().length === 0) void fl.look();
  },
};
