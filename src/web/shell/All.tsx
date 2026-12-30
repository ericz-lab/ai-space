/** All (docs/unified-shell.md): every app, agent, dashboard and tool on one page under one search field, each to open, pin or, for an app, uninstall. */
import { useState } from "react";
import { DIRECTOR_AGENT, ENGINEER_AGENT, FIXER_AGENT, PAGE_EDITOR_AGENT } from "../../space/agents/builtin.ts";
import { CatalogWelcome } from "../AppCatalog.tsx";
import { SearchField } from "../Controls.tsx";
import { Glyph } from "../Glyph.tsx";
import { useLang } from "../i18n.ts";
import { EmptyState } from "../States.tsx";
import { imeKey } from "../ime-keys.ts";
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

/**
 * The built-in agents that others call when their work comes up, so nobody has to choose or set them up: a
 * list with what each does, under the assistants a person talks to. The first two can be worth a line in the rail.
 */
const HELPERS: readonly string[] = [DIRECTOR_AGENT, ENGINEER_AGENT, FIXER_AGENT, PAGE_EDITOR_AGENT];
const FOR_RAIL: readonly string[] = [DIRECTOR_AGENT, ENGINEER_AGENT];
const isHelper = (e: Entry) => e.kind === "agent" && HELPERS.includes(e.id);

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
  const helpers = HELPERS.flatMap((id) => shown.filter((e) => isHelper(e) && e.id === id));
  const first = SECTIONS.flatMap((s) => shown.filter((e) => e.kind === s.kind && !isHelper(e)).concat(s.kind === "agent" ? helpers : []))[0];
  return (
    <div className="sh-all">
      <header className="sh-head">
        <h1 className="sr-only">{t("shell.all")}</h1>
        <SearchField className="sh-all-search" value={q} onChange={setQ} label={t("shell.all.search")} autoFocus={matchMediaFine()} onKeyDown={(e) => {
          if (e.key === "Enter" && !imeKey(e) && q.trim() && first) onOpen(first);
        }} />
      </header>
      <div className="sh-all-body">
        {!q.trim() && loaded && !entries.some((e) => e.kind === "app") && <CatalogWelcome onOpen={() => go({ at: "tool", name: "store" })} />}
        {SECTIONS.map((s) => {
          const list = shown.filter((e) => e.kind === s.kind && !isHelper(e));
          const behind = s.kind === "agent" ? helpers : [];
          const add = "add" in s && !q.trim() ? s.add : null;
          if (!list.length && !behind.length && !add) return null;
          return (
            <section key={s.kind} className="sh-group" aria-label={t(s.label)}>
              <h2>
                {t(s.label)}
                {list.length + behind.length > 0 && <small>{list.length + behind.length}</small>}
              </h2>
              {(list.length > 0 || add) && <ul className={`sh-grid ${s.kind}`}>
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
              </ul>}
              {behind.length > 0 && (
                <>
                  <p className="sh-helpers-say" id="sh-helpers">{t("shell.helpers")}</p>
                  <ul className="sh-helpers" aria-labelledby="sh-helpers">
                    {behind.map((e) => (
                      <Helper key={e.ref} entry={e} badge={badges[e.ref] ?? 0} pinned={rail.includes(e.ref)} onOpen={() => onOpen(e)} onPin={() => onPin(e)} onMenu={(at) => openMenu(at, e.title, entryMenu(e))} />
                    ))}
                  </ul>
                </>
              )}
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

type ItemProps = { entry: Entry; badge: number; pinned: boolean; onOpen: () => void; onPin: () => void; onMenu: (at: { clientX: number; clientY: number; currentTarget: EventTarget | null }) => void };

function Helper({ entry: e, badge, pinned, onOpen, onPin, onMenu }: ItemProps) {
  const { t } = useLang();
  const hold = useHold(onMenu);
  const pin = t(pinned ? "shell.fromRail" : "shell.toRail");
  return (
    <li className={`sh-helper${e.stale ? " offline" : ""}`} {...hold}>
      <a className="sh-helper-main" href={routeHash(e.route)} draggable={false} onClick={(ev) => plainClick(ev, onOpen)}>
        <EntryIcon entry={e} />
        <span className="sh-helper-text">
          <b>{e.title}</b>
          {e.about && <span>{e.about}</span>}
        </span>
        {badge > 0 && <b className="sh-count">{badge}</b>}
      </a>
      {(pinned || FOR_RAIL.includes(e.id)) && (
        <button type="button" className="btn2" aria-label={`${pin}: ${e.title}`} onClick={onPin}>
          {pin}
        </button>
      )}
    </li>
  );
}

function Tile({ entry: e, badge, pinned, onOpen, onPin, onMenu }: ItemProps) {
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
