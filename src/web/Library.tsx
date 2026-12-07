import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { isImgIcon, recordOpen, type AgentInfo, type AppInfo, type BuiltinIcons, type UsageRow, type WidgetInfo } from "./api.ts";
import { appHref, useDirectHref } from "./direct.ts";
import { type Key, type Lang, localized, searchKeyText, searchText, useLang } from "./i18n.ts";
import { pageHref } from "./panel-link.ts";
import { BUILTINS, type Builtin, WIDGET_SIZES, type EntryKind, type Screen, entryKey, matches, parseKey } from "./screens.ts";
import { Icon, Tile, Widget } from "./Tiles.tsx";
import { useAccentParam } from "./theme.ts";

// The library: the screen left of home, with every app, agent and widget whether pinned or not.
// One search over the three kinds and a filter by kind. By default a card opens its entry, like a
// launcher; the add-mode button turns the cards into Add buttons that pin to the chosen screen and
// keep the library open, so several can be added in a row. Widgets show as live previews, the
// same cards a screen draws, at the size they would be added at. "Most used" orders the apps,
// agents and built-ins by the last 30 days' time in use, then opens (docs/usage.md).

type Filter = "all" | "app" | "agent" | "widget";
const FILTERS: { value: Filter; label: Key }[] = [
  { value: "all", label: "library.all" },
  { value: "app", label: "library.apps" },
  { value: "agent", label: "library.agents" },
  { value: "widget", label: "library.widgets" },
];
const BUILTIN_TEXT: Record<Builtin, { title: Key; blurb: Key; fallback: string }> = {
  store: { title: "store.title", blurb: "store.blurb", fallback: "🛍️" },
  orders: { title: "orders.title", blurb: "orders.blurb", fallback: "📜" },
  inbox: { title: "inbox.title", blurb: "inbox.blurb", fallback: "📥" },
  shortcuts: { title: "sc.title", blurb: "sc.blurb", fallback: "⚡" },
  terminal: { title: "term.title", blurb: "term.blurb", fallback: "⌨️" },
  desktop: { title: "desk.title", blurb: "desk.blurb", fallback: "🖥️" },
  settings: { title: "settings.title", blurb: "settings.blurb", fallback: "⚙️" },
};

/**
 * `text` is what the search reads besides the peer: the title and description in every language, and
 * the id; `names` the titles in every language and the id, which the home screen's box ranks by.
 */
export type Entry = { key: string; kind: EntryKind; widget?: WidgetInfo; icon: string; fallback: string; title: string; names: string[]; text: string; kindLabel: string; peer?: string; href?: string; size?: string };

const titles = (x: { title: string; i18n?: Record<string, { title?: string } | undefined> }) => [x.title, ...Object.values(x.i18n ?? {}).map((e) => e?.title)].filter((n): n is string => !!n);

/**
 * Every app, built-in tile, agent and widget, in that order: the library's cards and the box's candidates. `direct`:
 * the panel's link rewriter for the apps of this browser's own computer (direct.ts).
 */
export function libraryEntries(lists: { apps: AppInfo[]; agents: AgentInfo[]; widgets: WidgetInfo[]; builtins: BuiltinIcons; builtinPages?: boolean }, lang: Lang, t: (key: Key) => string, accent: string, direct?: (url: string) => string): Entry[] {
  const open = (url: string) => appHref(url, { lang, accent, direct });
  const out: Entry[] = [];
  for (const a of lists.apps) {
    const shown = localized(lang, a);
    out.push({ key: entryKey("app", a.id), kind: "app", icon: a.icon, fallback: "📦", title: shown.title, names: [...titles(a), a.id], text: [searchText(a), a.id].join(" "), kindLabel: t("library.kindApp"), peer: a.peer, href: a.url ? open(a.url) : undefined });
  }
  for (const b of BUILTINS) {
    const x = BUILTIN_TEXT[b];
    out.push({ key: entryKey("builtin", b), kind: "builtin", icon: lists.builtins[b], fallback: x.fallback, title: t(x.title), names: [...searchKeyText(x.title).split(" "), b], text: [searchKeyText(x.title, x.blurb), b].join(" "), kindLabel: t("status.builtIn"), href: lists.builtinPages ? pageHref(b) : undefined });
  }
  for (const a of lists.agents) {
    const shown = localized(lang, a);
    out.push({ key: entryKey("agent", a.id), kind: "agent", icon: a.avatar, fallback: "🦾", title: shown.title, names: [...titles(a), a.id], text: [searchText(a), a.id].join(" "), kindLabel: t("library.kindAgent"), peer: a.peer });
  }
  for (const w of lists.widgets) {
    const shown = localized(lang, w);
    out.push({ key: entryKey("widget", w.id), kind: "widget", widget: w, icon: w.icon, fallback: "📦", title: shown.title, names: [...titles(w), w.id], text: [searchText(w), w.id].join(" "), kindLabel: t("library.kindWidget"), peer: w.peer, href: w.link ? open(w.link) : undefined, size: w.size });
  }
  return out;
}

export default function Library({
  apps,
  agents,
  widgets,
  builtins,
  builtinPages,
  screens,
  screenName,
  target,
  onTarget,
  addMode,
  onAddMode,
  onPin,
  onUnpin,
  onOpen,
  usage,
  onGoTo,
  onAddLink,
  focusSignal,
  inFront = true,
  theme,
  details,
}: {
  apps: AppInfo[];
  agents: AgentInfo[];
  widgets: WidgetInfo[];
  builtins: BuiltinIcons;
  /** The built-in tiles are links to their own pages (panel-link.ts `pageHref`), not windows the panel opens. */
  builtinPages?: boolean;
  screens: Screen[];
  screenName: (s: Screen) => string;
  /** The screen Add pins to. */
  target: string;
  onTarget: (id: string) => void;
  /** Add mode: cards pin to `target` instead of opening. */
  addMode: boolean;
  onAddMode: (on: boolean) => void;
  onPin: (key: string, screenId: string, size?: string) => void;
  /** Takes an entry added by mistake off `target` again. */
  onUnpin: (key: string, screenId: string) => void;
  /** Agents and the panel's own tiles open in the page; apps and widgets are links. */
  onOpen: (key: string) => void;
  /** The last 30 days of use by entry key, for the "Most used" order. */
  usage: Map<string, UsageRow>;
  onGoTo: (screenId: string) => void;
  onAddLink: () => void;
  /** Changes whenever the search field should take the focus (⌘K, the dock's search). */
  focusSignal: number;
  /** The library is the page in front; in the desktop client's row it is mounted behind the others too. */
  inFront?: boolean;
  /** The resolved color scheme, for embedded widget previews. */
  theme: string;
  /** An entry's details for the pop-over under the pointer; none when the operator turned them off. */
  details?: (key: string) => ReactNode;
}) {
  const { lang, t } = useLang();
  const accent = useAccentParam();
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [byUse, setByUse] = useState(() => {
    try {
      return localStorage.getItem("library-order") === "used";
    } catch {
      return false;
    }
  });
  const orderByUse = (on: boolean) => {
    setByUse(on);
    try {
      localStorage.setItem("library-order", on ? "used" : "default");
    } catch {
      /* a convenience only */
    }
  };
  const [sizes, setSizes] = useState<Record<string, string>>({});
  const [toast, setToast] = useState<{ name: string; screen: string; n: number } | null>(null);
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!inFront) return;
    // In the desktop client's row this page may still be on its way in: the focus must not jump there.
    search.current?.focus({ preventScroll: true });
    search.current?.select();
  }, [focusSignal, inFront]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 5000);
    return () => clearTimeout(timer);
  }, [toast]);

  const direct = useDirectHref();
  const entries = useMemo(() => libraryEntries({ apps, agents, widgets, builtins, builtinPages }, lang, t, accent, direct), [apps, agents, widgets, builtins, builtinPages, lang, t, accent, direct]);

  const kindOf = (e: Entry): Filter => (e.kind === "builtin" ? "app" : e.kind);
  const counts = useMemo(() => {
    const c: Record<Filter, number> = { all: 0, app: 0, agent: 0, widget: 0 };
    for (const e of entries) if (matches(q, e.text, e.peer)) {
      c.all++;
      c[kindOf(e)]++;
    }
    return c;
  }, [entries, q]);
  const used = (e: Entry) => usage.get(e.key);
  const filtered = entries.filter((e) => (filter === "all" || kindOf(e) === filter) && matches(q, e.text, e.peer));
  // A stable sort: entries never used keep the default order, after the used ones.
  const shown = byUse ? [...filtered].sort((a, b) => (used(b)?.activeMs ?? 0) - (used(a)?.activeMs ?? 0) || (used(b)?.opens ?? 0) - (used(a)?.opens ?? 0)) : filtered;
  const shownWidgets = shown.filter((e) => e.kind === "widget");
  const targetScreen = screens.find((s) => s.id === target) ?? screens[0];
  const nameOf = (id: string) => {
    const s = screens.find((x) => x.id === id);
    return s ? screenName(s) : id;
  };

  const add = (e: Entry) => {
    if (!targetScreen) return;
    const size = e.kind === "widget" ? sizes[e.key] ?? e.size : undefined;
    onPin(e.key, targetScreen.id, size !== e.size ? size : undefined);
    setToast((cur) => ({ name: e.title, screen: targetScreen.id, n: (cur?.n ?? 0) + 1 }));
  };
  const remove = (e: Entry) => {
    if (targetScreen) onUnpin(e.key, targetScreen.id);
  };
  /** Add, or once added a button that takes the entry off the target screen again. */
  const addButton = (e: Entry, pinnedHere: boolean) =>
    pinnedHere ? (
      <button className="btn2 done" title={t("library.removeTitle")} onClick={() => remove(e)}>
        <span className="on">✓ {t("library.added")}</span>
        <span className="undo">{t("library.remove")}</span>
      </button>
    ) : (
      <button className="btn2 primary" onClick={() => add(e)}>
        {t("library.add")}
      </button>
    );
  /** An app or built-in opened from here counts as a library open; an agent counts its chat turns instead. */
  const use = (e: Entry) => {
    if (e.kind === "app" || e.kind === "builtin") recordOpen(e.kind, parseKey(e.key)!.id, "library");
  };
  // Enter in the search acts on the only match left: opens it, or in add mode adds it.
  const onSearchKey = (ev: React.KeyboardEvent) => {
    if (ev.key !== "Enter" || ev.nativeEvent.isComposing || ev.keyCode === 229 || shown.length !== 1) return;
    const only = shown[0] as Entry;
    if (addMode) {
      if (!targetScreen?.items.includes(only.key)) add(only);
    } else if (only.kind === "agent" || only.kind === "builtin") {
      use(only);
      onOpen(only.key);
    } else if (only.href) {
      use(only);
      window.open(only.href, "_blank", "noopener,noreferrer");
    }
  };

  /**
   * An app, built-in or agent as a home-screen tile: the icon and the name, nothing else. Outside add
   * mode it opens the entry; in add mode a badge on the icon adds it to the target screen, or once
   * added takes it off again. Outside add mode the pointer shows the entry's details; the screens' tiles do not.
   */
  const tile = (e: Entry) => {
    const pinnedHere = !!targetScreen?.items.includes(e.key);
    const body = (
      <>
        <span className={`tile-icon${isImgIcon(e.icon) ? "" : " solid"}`}>
          <Icon icon={e.icon} fallback={e.fallback} />
          {addMode && <span className={`lib-pick${pinnedHere ? " done" : ""}`} aria-hidden="true" />}
        </span>
        <span className="tile-name">{e.title}</span>
      </>
    );
    if (addMode)
      return (
        <button
          key={e.key}
          className={`tile lib-tile ${e.kind}${pinnedHere ? " pinned" : ""}`}
          aria-label={`${pinnedHere ? t("library.remove") : t("library.add")}: ${e.title}`}
          onClick={() => (pinnedHere ? remove(e) : add(e))}
        >
          {body}
        </button>
      );
    // Agents open in the page; apps and built-ins are links in a new tab (a built-in without a
    // page of its own, in the phone app, opens in the page too); an app without a page opens nothing.
    const opens = e.kind === "agent" || (e.kind === "builtin" && !e.href);
    return (
      <Tile
        key={e.key}
        icon={e.icon}
        fallback={e.fallback}
        name={e.title}
        href={opens ? undefined : e.href}
        editing={false}
        onOpen={opens ? () => onOpen(e.key) : undefined}
        onUse={() => use(e)}
        showPop={!!details}
        className={`lib-tile ${e.kind}${!opens && !e.href ? " off" : ""}`}
        entry={e.key}
      >
        {details?.(e.key)}
      </Tile>
    );
  };

  return (
    <div className="library">
      <div className="lib-bar">
        <label className="lib-search">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
          <input
            ref={search}
            type="search"
            value={q}
            placeholder={t("library.search")}
            aria-label={t("library.search")}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={onSearchKey}
          />
        </label>
        <div className="lib-filters" role="tablist">
          {FILTERS.map((f) => (
            <button key={f.value} role="tab" aria-selected={filter === f.value} className={`lib-chip${filter === f.value ? " on" : ""}`} onClick={() => setFilter(f.value)}>
              {t(f.label)}
              <span>{counts[f.value]}</span>
            </button>
          ))}
        </div>
        <div className="lib-tools">
          <label className="lib-target">
            {t("library.sort")}
            <select className="setselect" value={byUse ? "used" : "default"} onChange={(e) => orderByUse(e.target.value === "used")}>
              <option value="default">{t("library.sortDefault")}</option>
              <option value="used">{t("library.sortUsed")}</option>
            </select>
          </label>
          {addMode && screens.length > 1 && (
            <label className="lib-target">
              {t("library.target")}
              <select className="setselect" value={targetScreen?.id} onChange={(e) => onTarget(e.target.value)}>
                {screens.map((s) => (
                  <option key={s.id} value={s.id}>
                    {screenName(s)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <button className={`btn2${addMode ? " primary" : ""}`} aria-pressed={addMode} onClick={() => onAddMode(!addMode)}>
            {addMode ? `✓ ${t("library.doneAdding")}` : `＋ ${t("library.addMode")}`}
          </button>
          <button className="btn2" onClick={onAddLink}>
            ＋ {t("library.addLink")}
          </button>
        </div>
      </div>
      {(
        [
          ["library.apps", shown.filter((e) => e.kind === "app" || e.kind === "builtin")],
          ["library.agents", shown.filter((e) => e.kind === "agent")],
        ] as const
      ).map(([title, list]) =>
        list.length ? (
          <section key={title} className="lib-group">
            {filter === "all" && <h3 className="lib-section">{t(title)}</h3>}
            <div className="launcher lib-tiles">{list.map(tile)}</div>
          </section>
        ) : null,
      )}
      {shownWidgets.length > 0 && (
        <>
          {filter === "all" && <h3 className="lib-section">{t("library.widgets")}</h3>}
          <div className="widgets lib-widgets">
            {shownWidgets.map((e) => {
              const w = e.widget as WidgetInfo;
              const pinnedHere = !!targetScreen?.items.includes(e.key);
              const size = sizes[e.key] ?? w.size;
              const on = screens.filter((s) => s.items.includes(e.key)).map(screenName);
              return (
                <Widget
                  key={e.key}
                  w={addMode && !pinnedHere ? { ...w, size } : w}
                  theme={theme}
                  preview
                  extra={
                    addMode ? (
                      <>
                        {!pinnedHere && (
                          <select className="setselect lib-size" aria-label={t("library.size")} title={t("library.size")} value={size} onChange={(ev) => setSizes((cur) => ({ ...cur, [e.key]: ev.target.value }))}>
                            {WIDGET_SIZES.map((s) => (
                              <option key={s} value={s}>
                                {s.replace("x", "×")}
                              </option>
                            ))}
                          </select>
                        )}
                        {addButton(e, pinnedHere)}
                      </>
                    ) : on.length > 0 ? (
                      <span className="lib-on">{t("library.onScreens", { screens: on.join(lang === "zh" ? "、" : ", ") })}</span>
                    ) : undefined
                  }
                />
              );
            })}
          </div>
        </>
      )}
      {!shown.length && q && <div className="empty">{t("library.none", { q })}</div>}
      {toast && (
        <div className="lib-toast" role="status" key={toast.n}>
          <span>{t("library.addedTo", { name: toast.name, screen: nameOf(toast.screen) })}</span>
          <button onClick={() => onGoTo(toast.screen)}>{t("screens.goTo", { name: nameOf(toast.screen) })} →</button>
        </div>
      )}
    </div>
  );
}
