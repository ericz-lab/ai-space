/**
 * `aispace://` links (core's `parseDeepLink`, the Mac client's): `show` (or none) brings the window,
 * `open?app=<id>` that app's tab in the Space on show, `inbox` the panel's Inbox, `chat?agent=&text=`
 * Quick Chat on that agent with the text in its field, never sent (the Mac's "Ask ai-space" service
 * and links; 20,000 characters at most). The client registers itself for the scheme
 * (the packaged app also declares it, package.ts).
 */
import { app } from "electron";
import { parseDeepLink } from "../../../../linux/src/core/desktop.ts";
import { openEntry } from "../../shared/open.ts";
import type { Feature } from "../ctx.ts";

export const deepLinksFeature: Feature = {
  name: "deep-links",
  register(ctx) {
    if (!ctx.flags.screenshot && !ctx.flags.userData) {
      try {
        if (process.defaultApp && process.argv[1]) app.setAsDefaultProtocolClient("aispace", process.execPath, [process.argv[1]]);
        else app.setAsDefaultProtocolClient("aispace");
      } catch (e) {
        ctx.log(`aispace: links: ${(e as Error).message}`);
      }
    }
    const openApp = (ref: string, tries = 0) => {
      const sp = ctx.spaces.selected();
      if (!sp) return ctx.windows.show();
      const entry = sp.monitor.apps.find((a) => a.ref === ref || a.ref.endsWith(`/${ref}`));
      if (!entry) {
        if (tries < 20 && sp.monitor.status.kind === "connecting") setTimeout(() => openApp(ref, tries + 1), 300);
        else ctx.windows.show();
        return;
      }
      ctx.nav.perform(openEntry(entry, { space: sp.conn.url, lang: ctx.i18n.lang(), apps: sp.monitor.apps, ...(sp.monitor.domain ? { domain: sp.monitor.domain } : {}) }), sp.conn.id);
    };
    ctx.links.onLink((link) => {
      const l = parseDeepLink(link);
      ctx.log(`aispace: link ${l?.kind ?? "unknown"}`);
      if (!l || l.kind === "show") return ctx.windows.show(ctx.connections.all().length ? undefined : "/welcome");
      if (l.kind === "open") return openApp(l.app);
      if (l.kind === "inbox") return ctx.nav.panel({ hash: "inbox" });
      // Quick Chat takes it (src/main/features/quick-chat.ts): the text goes into its field, unsent.
      return ctx.commands.run("quickChat.open", { ...(l.agent ? { agent: l.agent } : {}), ...(l.text ? { text: l.text } : {}) });
    });
  },
};
