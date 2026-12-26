/** All (docs/unified-shell.md): every app, agent, dashboard and tool on one page under one search field, each to open, pin or, for an app, uninstall. */
import { useState } from "react";
import { CatalogWelcome } from "../AppCatalog.tsx";
import { SearchField } from "../Controls.tsx";
import { Glyph } from "../Glyph.tsx";
import { useLang } from "../i18n.ts";
import { EmptyState } from "../States.tsx";
import { useShell } from "./context.ts";
import { type Entry, type EntryKind, EntryIcon } from "./entries.tsx";
import { plainClick } from "./Rail.tsx";
import { type MenuItem, type OpenMenu, useHold } from "./RailMenu.tsx";
import { routeHash } from "./route.ts";
import { entryMatches } from "./search-rules.ts";

const SECTIONS = [
  { kind: "app", label: "shell.apps", add: "shell.newApp" },
  { kind: "agent", label: "shell.agents" },
  { kind: "dashboard", label: "shell.dashboards", add: "shell.newDashboard" },
  { kind: "tool", label: "shell.tools" },
] as const satisfies { kind: EntryKind; label: string; add?: string }[];

export default function All({ entries, badges, onOpen, onPin, entryMenu, openMenu, onNewApp, onNewDashboard, initialQuery = "" }: {
  entries: Entry[];
  badges: Record<string, number>;
  onOpen: (e: Entry) => void;
  onPin: (e: Entry) => void;
  entryMenu: (e: Entry) => MenuItem[];
  openMenu: OpenMenu;
  onNewApp: () => void;
  onNewDashboard: () => void;
  /** Words already typed (tests). */
  initialQuery?: string;
}) {
  const { t } = useLang();
  const { rail, go, loaded } = useShell();
  const [q, setQ] = useState(initialQuery);
  // The Inbox and Settings stand at the rail's foot on every page.
  const shown = entries.filter((e) => e.id !== "inbox" && e.id !== "settings" && (!q.trim() || entryMatches(q, e)));
  const first = SECTIONS.flatMap((s) => shown.filter((e) => e.kind === s.kind))[0];
  return (
    <div className="sh-all">
      <header className="sh-head">
        <h1 className="sr-only">{t("shell.all")}</h1>
        <SearchField className="sh-all-search" value={q} onChange={setQ} label={t("shell.all.search")} autoFocus={matchMediaFine()} onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing && q.trim() && first) onOpen(first);
        }} />
      </header>
      <div className="sh-all-body">
        {!q.trim() && loaded && !entries.some((e) => e.kind === "app") && <CatalogWelcome onOpen={() => go({ at: "tool", name: "store" })} />}
        {SECTIONS.map((s) => {
          const list = shown.filter((e) => e.kind === s.kind);
          const add = "add" in s && !q.trim() ? s.add : null;
          if (!list.length && !add) return null;
          return (
            <section key={s.kind} className="sh-group" aria-label={t(s.label)}>
              <h2>
                {t(s.label)}
                {list.length > 0 && <small>{list.length}</small>}
              </h2>
              <ul className={`sh-grid ${s.kind}`}>
                {add && (
                  <li className="sh-tile">
                    <button type="button" className="sh-tile-main" onClick={s.kind === "app" ? onNewApp : onNewDashboard}>
                      <span className="sh-icon add" aria-hidden="true">
                        <Glyph name="plus" size={16} weight={1.4} />
                      </span>
                      <span className="sh-label">{t(add)}</span>
                    </button>
                  </li>
                )}
                {list.map((e) => (
                  <Tile key={e.ref} entry={e} badge={badges[e.ref] ?? 0} pinned={rail.includes(e.ref)} onOpen={() => onOpen(e)} onPin={() => onPin(e)} onMenu={(at) => openMenu(at, e.title, entryMenu(e))} />
                ))}
              </ul>
            </section>
          );
        })}
        {q.trim() && !shown.length ? <EmptyState title={t("shell.search.none")} /> : null}
      </div>
    </div>
  );
}

/** Where a keyboard is likely; a touch screen would raise its own. */
const matchMediaFine = () => typeof matchMedia === "function" && matchMedia("(hover: hover)").matches;

function Tile({ entry: e, badge, pinned, onOpen, onPin, onMenu }: { entry: Entry; badge: number; pinned: boolean; onOpen: () => void; onPin: () => void; onMenu: (at: { clientX: number; clientY: number; currentTarget: EventTarget | null }) => void }) {
  const { t } = useLang();
  const hold = useHold(onMenu);
  const pin = t(pinned ? "shell.unpin" : "shell.pin");
  return (
    <li className={`sh-tile${e.stale ? " offline" : ""}`} {...hold}>
      <a className="sh-tile-main" href={routeHash(e.route)} draggable={false} onClick={(ev) => plainClick(ev, onOpen)}>
        <EntryIcon entry={e} />
        <span className="sh-label">{e.title}</span>
        {e.peer && <span className="sh-machine">{e.peer}</span>}
        {badge > 0 && <b className="sh-count">{badge}</b>}
      </a>
      <button type="button" className="sh-tile-pin" aria-pressed={pinned} aria-label={`${pin}: ${e.title}`} title={pin} onClick={onPin}>
        <Glyph name="pin" size={14} weight={1.4} />
      </button>
    </li>
  );
}
