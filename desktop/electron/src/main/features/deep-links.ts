/**
 * `aispace://` links (core's `parseDeepLink`): `show` (or none) brings the window,
 * `open?app=<id>` that app's tab in the Space on show (a built-in's name, `settings` or
 * `builtin:settings`, that built-in's tab), `open?place=/#/talk/<id>` that place of the Space on
 * show, `talk?id=<conversation>` that conversation, `inbox` the Inbox's tab, `settings` the client's own settings, `chat?agent=&text=`
 * Quick Chat (on a phone a new conversation) on that agent with the text in its field, never sent (20,000 characters at most). The client registers itself for the scheme
 * (the packaged app also declares it, package.ts).
 */
import { app } from "electron";
import { parseDeepLink } from "../../core/desktop.ts";
import { builtinOf, builtinPage, openEntry } from "../../shared/open.ts";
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
      // `builtin:settings` is that built-in's tab; a bare `settings` too, unless an app has that id.
      const builtin = builtinOf(ref);
      if (builtin && ref.startsWith("builtin:")) return ctx.nav.perform(builtinPage(builtin), sp.conn.id);
      const entry = sp.monitor.apps.find((a) => a.ref === ref || a.ref.endsWith(`/${ref}`));
      if (!entry) {
        if (tries < 20 && sp.monitor.status.kind === "connecting") setTimeout(() => openApp(ref, tries + 1), 300);
        else if (builtin) ctx.nav.perform(builtinPage(builtin), sp.conn.id);
        else ctx.windows.show();
        return;
      }
      ctx.nav.perform(openEntry(entry, { space: sp.conn.url, lang: ctx.i18n.lang(), apps: sp.monitor.apps, ...(sp.monitor.domain ? { domain: sp.monitor.domain } : {}), paired: !!sp.conn.paired }), sp.conn.id);
    };
    ctx.links.onLink((link) => {
      const l = parseDeepLink(link);
      ctx.log(`aispace: link ${l?.kind ?? "unknown"}`);
      if (!l || l.kind === "show") return ctx.windows.show(ctx.connections.all().length ? undefined : "/welcome");
      if (l.kind === "open") return openApp(l.app);
      if (l.kind === "talk") {
        const sp = ctx.spaces.selected();
        return sp ? ctx.nav.openUrl(`${sp.conn.url}/#/talk/${l.id}`) : ctx.windows.show();
      }
      if (l.kind === "place") {
        const sp = ctx.spaces.selected();
        return sp ? ctx.nav.openUrl(new URL(l.place, sp.conn.url).href, sp.conn.id) : ctx.windows.show();
      }
      if (l.kind === "inbox") return ctx.nav.perform(builtinPage("inbox"), ctx.spaces.selected()?.conn.id);
      if (l.kind === "settings") {
        ctx.windows.show();
        return ctx.nav.go("/settings");
      }
      // A phone has no Quick Chat: a new conversation of the Space's, the words in its box.
      if (ctx.phone) return ctx.nav.panel({ hash: `chat=${encodeURIComponent(l.agent ?? "")}${l.text ? `&text=${encodeURIComponent(l.text)}` : ""}`, front: true });
      // Quick Chat takes it (src/main/features/quick-chat.ts): the text goes into its field, unsent.
      return ctx.commands.run("quickChat.open", { ...(l.agent ? { agent: l.agent } : {}), ...(l.text ? { text: l.text } : {}) });
    });
  },
};
