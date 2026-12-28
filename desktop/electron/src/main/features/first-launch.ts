/**
 * The first launch (no saved Space): the Space on this computer is opened without a question (started
 * when the client manages it and it is stopped); with none, the window's /welcome page has one button
 * that installs the Server the client carries, and a link to a Space on another computer by its
 * address. What is found is saved as the default Space and shown.
 */
import type { Feature } from "../ctx.ts";
import { FirstLaunch, watchConnections } from "../first-launch.ts";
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
      saved: () => ctx.connections.all().length > 0,
      log: ctx.log,
    });
    ctx.ipc.handle("firstLaunch.again", () => void fl.open());
    ctx.ipc.handle("firstLaunch.connectLocal", () => void fl.connectLocal());
    ctx.ipc.handle("firstLaunch.elsewhere", (_e, open) => fl.elsewhere(open === true));
    void watchConnections(fl, ctx.connections, {
      get: () => ctx.settings.feature<{ removed?: unknown }>("first-launch")?.removed === true,
      set: (removed) => ctx.settings.setFeature("first-launch", { removed }),
    });
  },
};
