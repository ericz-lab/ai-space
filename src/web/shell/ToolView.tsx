/**
 * The old panel's windows as pages of the shell (docs/unified-shell.md): the same components, drawn
 * in the middle by Window.tsx because `PageContext` says `embedded`. One that holds something of the
 * person's (a shell's session, words in a box) stays mounted, hidden, once it was opened, as the old
 * panel keeps it; a remote screen ends with its page.
 */
import { type ReactNode, useEffect, useState } from "react";
import type { InboxSummary } from "../api.ts";
import type { CatalogChange } from "../AppCatalog.tsx";
import Inbox from "../Inbox.tsx";
import { later } from "../later.tsx";
import { DIRECTOR_AGENT } from "../orders-rules.ts";
import { PageContext } from "../page-context.ts";
import Pages from "../Pages.tsx";
import type { PanelPage } from "../panel-link.ts";
import Settings from "../Settings.tsx";
import Shortcuts from "../Shortcuts.tsx";
import Store from "../Store.tsx";
import Tasks from "../Tasks.tsx";
import { useLang } from "../i18n.ts";
import { useShell } from "./context.ts";
import { EntryIcon, toolEntry } from "./entries.tsx";
import type { Route, Tool } from "./route.ts";
import { orderFocus } from "./shell-rules.ts";

const Develop = later(() => import("../develop/Develop.tsx"));
const Orders = later(() => import("../orders/Orders.tsx"));
const Desktop = later(() => import("../remote-desktop/Desktop.tsx"));
const Terminal = later(() => import("../Terminal.tsx"));

export type ToolName = Tool | "inbox" | "settings";

/** Windows that stay mounted behind the page once opened. */
const KEPT: readonly ToolName[] = ["terminal", "orders", "shortcuts", "inbox", "tasks"];

export type ToolProps = {
  onClose: () => void;
  /** The sentence a link to the Shortcuts page carried (Shortcuts.tsx `run=`); empty without one. */
  run: string;
  onInbox: (s: InboxSummary) => void;
  onStoreChange: (c: CatalogChange) => void;
  openUrl: (app: string) => string | undefined;
  /** The pictures of an icon pack, by tool. */
  settings: Omit<Parameters<typeof Settings>[0], "open" | "onClose">;
};

/** The window a route shows; null for a page that is none. */
const toolOf = (r: Route): ToolName | null => (r.at === "tool" ? r.name : r.at === "inbox" || r.at === "settings" ? r.at : null);

export default function ToolView({ route, go, ...p }: ToolProps & { route: Route; go: (r: Route) => void }) {
  const { t } = useLang();
  const { rail, setRail, loaded } = useShell();
  const orders = "builtin:orders";
  const ordersAtHand = !loaded || rail.includes(orders) || rail.includes(`agent:${DIRECTOR_AGENT}`);
  const shown = toolOf(route);
  const [kept, setKept] = useState<ToolName[]>([]);
  useEffect(() => {
    if (shown && KEPT.includes(shown)) setKept((k) => (k.includes(shown) ? k : [...k, shown]));
  }, [shown]);
  const ref = route.at === "tool" ? route.ref : undefined;
  // The order or session a link names; asked for again when the same link is opened again.
  const [focus, setFocus] = useState<{ tool: ToolName | null; ref: string; at: number } | null>(null);
  useEffect(() => {
    setFocus(ref ? { tool: shown, ref, at: Date.now() } : null);
  }, [route]);
  const order = focus?.tool === "orders" ? orderFocus(focus.ref) : null;
  const session = focus?.tool === "develop" ? Number(focus.ref) : 0;

  const window = (name: ToolName, open: boolean): ReactNode => {
    const at = { open, onClose: p.onClose };
    switch (name) {
      case "store":
        return <Store {...at} onChange={p.onStoreChange} openUrl={p.openUrl} />;
      case "orders":
        return <Orders {...at} focus={order && focus ? { ...order, at: focus.at } : null} onKeep={ordersAtHand ? undefined : () => void setRail([...rail, orders])} />;
      case "develop":
        return <Develop {...at} focus={focus && Number.isInteger(session) && session > 0 ? { session, at: focus.at } : null} />;
      case "pages":
        return <Pages {...at} />;
      case "shortcuts":
        return <Shortcuts {...at} onOpenTasks={() => go({ at: "tool", name: "tasks" })} />;
      case "terminal":
        return <Terminal {...at} />;
      case "desktop":
        return <Desktop {...at} />;
      case "tasks":
        return <Tasks {...at} />;
      case "inbox":
        return <Inbox {...at} onSummary={p.onInbox} />;
      case "settings":
        return <Settings {...at} {...p.settings} />;
    }
  };
  // In the order they were first opened, so none is moved in the page (a moved frame loads again).
  const mounted = shown && !kept.includes(shown) ? [...kept, shown] : kept;
  return (
    <>
      {mounted.map((name) => (
        // Another sentence to run is another Shortcuts page: it reads its address once.
        <PageContext.Provider key={name === "shortcuts" ? `${name} ${p.run}` : name} value={{ page: pageOf(name), search: name === "shortcuts" && p.run ? `?${new URLSearchParams({ run: p.run })}` : "", embedded: true, icon: <EntryIcon entry={toolEntry(name, t)} /> }}>
          <div className={`sh-tool ${name}`} hidden={name !== shown} data-tool={name}>
            {window(name, name === shown)}
          </div>
        </PageContext.Provider>
      ))}
    </>
  );
}

const pageOf = (name: ToolName): PanelPage | null => (name === "tasks" ? null : name);
