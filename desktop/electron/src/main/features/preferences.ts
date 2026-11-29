/**
 * Preferences › General: the tray / menu bar icon, open at login (started hidden), the language
 * and the appearance (the panel's "system" theme mode follows it; its presets stay the panel's).
 */
import type { Feature } from "../ctx.ts";

export const preferencesFeature: Feature = {
  name: "preferences",
  async register(ctx) {
    ctx.ipc.handle("settings.set", async (_e, patch) => {
      const r = await ctx.settings.set(patch);
      if (r.ok && patch && "launchAtLogin" in patch) {
        try {
          await ctx.loginItem.set(r.data.launchAtLogin);
        } catch (e) {
          ctx.log(`login item: ${(e as Error).message}`);
        }
      }
      if (r.ok && patch && "language" in patch) ctx.menu.rebuild();
      return r;
    });
    // What the system says wins over the file: the person may have removed the login item there.
    try {
      const on = await ctx.loginItem.get();
      if (!ctx.loginItem.dry && on !== ctx.settings.get().launchAtLogin) await ctx.settings.set({ launchAtLogin: on });
    } catch {}
  },
};
