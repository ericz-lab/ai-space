/**
 * The shell (docs/unified-shell.md): the rail, one page in the middle, and what it is about on the
 * right. It reads the lists, keeps where the person is in the address's fragment (route.ts), so
 * back, forward and a reload work, and gives both to its regions (context.ts). The old panel's links
 * and pages lead to the same things here, or to that panel (shell-rules.ts `oldAddress`).
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ConversationView } from "../../space/conversations/types.ts";
import { decodeValue, fieldsOrNull } from "../../space/decode.ts";
import { type AppInfo, type UsageKind, sendJson } from "../api.ts";
import type { CatalogChange } from "../AppCatalog.tsx";
import { AddForm, UninstallForm } from "../AppForms.tsx";
import { Toast } from "../Controls.tsx";
import { phoneScreen } from "../by-finger.ts";
import { pageZoom } from "../zoom.ts";
import { DirectContext, appHref, directLinks, loadDirectOpen, loadMeshOpen, meshLinks, useDirectSpaces } from "../direct.ts";
import { IN_PHONE_APP, SHELL_PATH } from "../front.ts";
import { Glyph } from "../Glyph.tsx";
import { type Lang, localized, useLang } from "../i18n.ts";
import { useLauncherBadges } from "../launcher-badges.ts";
import type { ShellKey } from "../../space/shell-keys.ts";
import { BUILTIN, DEFAULT_PET } from "../Pet.tsx";
import { BUILTIN_PAGES, isBuiltin } from "../screens.ts";
import { type Prefs, useSettings } from "../Settings.tsx";
import { SECTION_LABEL, type SettingsSection, inDesktopClient } from "../SettingsNav.tsx";
import { imeKey } from "../ime-keys.ts";
import { letterKey } from "../letter-key.ts";
import { hostItem } from "../settings-host.ts";
import { stored } from "../storage.ts";
import { textScale, useAccentParam, useAppearance } from "../theme.ts";
import { Loading } from "../States.tsx";
import { acceptsEscape } from "../window-rules.ts";
import { appOfTalk } from "./app-front.ts";
import All from "./All.tsx";
import AppView from "./AppView.tsx";
import ClientPlace from "./ClientPlace.tsx";
import { useFraming } from "./client-frames.ts";
import { PLACE_ATTR, clientSection, useGivenSettings } from "./client-settings.ts";
import { HEAD_ATTR, useClientWindow } from "./client-window.ts";
import ConnectionLine from "./ConnectionLine.tsx";
import { type ShellApi, ShellContext } from "./context.ts";
import Dashboard from "./Dashboard.tsx";
import { type Entry, clientEntries, entries as allEntries, pageOfAll, pageOfWork, pinnedEntries, settingsEntries } from "./entries.tsx";
import { changeInterface, interfaceNow, useInterface } from "./interface-data.ts";
import InterfaceSettings, { setSpaceTheme } from "./InterfaceSettings.tsx";
import { ChangeNotice, PLAIN_SEARCH, PlainLine } from "./InterfaceNotice.tsx";
import { openHere, openRoute } from "./interface-rules.ts";
import { keepUnsent } from "./kept.ts";
import Pane, { PANE, clampShare } from "./Pane.tsx";
import { Rail } from "./Rail.tsx";
import { type MenuItem, useMenu } from "./RailMenu.tsx";
import { parsePanelPage } from "../panel-link.ts";
import { type PaneTab, type Route, parseRoute, routeHash } from "./route.ts";
import Search from "./Search.tsx";
import ShellPet from "./ShellPet.tsx";
import { useShellData } from "./shell-data.ts";
import { type Led, NO_PANE, type PaneState, type Panes, alonePane, besideApp, namesChat, oldAddress, paneKey, panes as panesOf, saysStay, somethingWaits, talkPane, withBegun, withPane, withTab } from "./shell-rules.ts";
import Talk from "./Talk.tsx";
import { primeStart, putWords, revealIn } from "./talk-state.ts";
import { talkTitle } from "./talk-title.ts";
import ToolView from "./ToolView.tsx";
import WindowTop from "./WindowTop.tsx";
import Work from "./Work.tsx";

/** On a page narrower than this, more with larger text, the rail is a drawer and the right pane covers the page. */
const WIDE = 900;
const PANES_KEY = "shell-panes";
/** How wide the pane is, beside an app and beside anything else. */
const SHARE_KEYS = { app: "shell-pane-share-app", other: "shell-pane-share" };
/** Read by the Android client (docs/unified-shell.md#edge-to-edge). */
const INSETS_ATTR = "data-takes-insets";
const NARROW_KEY = "shell-rail-narrow";
/** Apps that stay loaded behind the page, so going to a conversation and back loses nothing in them. */
const KEPT_APPS = 4;

function usePhone(scale: number): boolean {
  const query = `(max-width: ${Math.round(WIDE * scale) - 1}px)`;
  const [phone, setPhone] = useState(() => typeof matchMedia === "function" && matchMedia(query).matches);
  useEffect(() => {
    const m = matchMedia(query);
    const read = () => setPhone(m.matches);
    read();
    m.addEventListener("change", read);
    return () => m.removeEventListener("change", read);
  }, [query]);
  return phone;
}

/** An address that names no page: what it shows is the interface's to say (docs/interface.md, `open`). */
const namesNone = (u: { hash: string; search: string }) => u.hash.length < 2 && !parsePanelPage(u.search);
/** The route an address names; null for a link of the old panel's. */
const routeOf = (u: URL): Route | null => (namesNone(u) ? (openRoute(interfaceNow().now.layout.open) ?? { at: "start" }) : u.hash.length < 2 ? null : parseRoute(u.hash));
const addressOf = (r: Route) => SHELL_PATH + PLAIN_SEARCH + routeHash(r);
/** What the page opens on, read before anything draws; a link that names an agent waits for the lists. */
function firstRoute(href: string): Route {
  const u = new URL(href), own = routeOf(u);
  const led = !own && !namesChat(href, u.origin) ? oldAddress(href, u.origin, [], []) : null;
  return own ?? (led && "route" in led ? led.route : { at: "start" });
}

const savedPanes = (): Panes => {
  try {
    return decodeValue(stored.getJson(PANES_KEY) ?? {}, panesOf, PANES_KEY);
  } catch {
    return {};
  }
};
const savedPrefs = (): Prefs => {
  const p = fieldsOrNull(stored.getJson("panel-prefs")) ?? {};
  // The pet is the brightest thing on the page, so here it comes when the person asks for it or has picked one.
  const noPet = p.noPet === true || (p.noPet !== false && typeof p.petBuiltin !== "string");
  return { noPop: p.noPop === true, noPet, noWidget: p.noWidget === true, ...(typeof p.petBuiltin === "string" ? { petBuiltin: p.petBuiltin } : {}) };
};

export default function Shell({ onLang }: { onLang: (lang: Lang) => void }) {
  const { lang, t } = useLang();
  const data = useShellData();
  const { apps, agents, conversations, dashboards, rail, loaded, patch, setRail, reload } = data;
  const iface = useInterface();
  const { layout } = iface.now;
  const given = useClientWindow();
  // A phone's page stays the same on its side, where it is as wide as a small computer's.
  const onPhone = phoneScreen(screen);
  const phone = usePhone(textScale(iface.now.look)) || !!given?.phone || (IN_PHONE_APP && onPhone);
  // The Android client lays its web view under the system's bars while this page says that it keeps clear of them.
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.setAttribute(INSETS_ATTR, "");
    return () => root.removeAttribute(INSETS_ATTR);
  }, []);

  // ---------------------------------------------------------------- where

  // As the page was opened: Settings takes its section off the address before the first effect runs.
  const [entered] = useState(() => location.href);
  const [route, setRoute] = useState<Route>(() => firstRoute(entered));
  const routeRef = useRef(route);
  const [drawer, setDrawer] = useState(false);
  const show = useCallback((r: Route) => {
    routeRef.current = r;
    setRoute(r);
    setDrawer(false);
  }, []);
  const go = useCallback((r: Route) => {
    const hash = routeHash(r);
    if (hash !== location.hash) history.pushState(null, "", hash);
    // Asked for the page it is on: a phone's pane is over it.
    else setOver(false);
    show(r);
  }, []);
  /** A new conversation with words for its box; `send` when the person already asked for them to go. */
  const compose = useCallback((r: Route, text: string, send: boolean) => {
    go(r);
    primeStart({ text, send });
  }, []);
  /** The sentence of a link to the Shortcuts page, which acts on it once. */
  const [run, setRun] = useState("");
  /** Opens where an old address leads: `/classic` for what has no page here. */
  const arrive = useCallback((led: Led, opening = false) => {
    if ("classic" in led) return location.replace(led.classic);
    history.replaceState(null, "", addressOf(led.route));
    if (led.run) setRun(led.run);
    if (led.text) primeStart({ text: led.text, send: false });
    // Opened on it already (`firstRoute`); the same link later goes to its order or session again.
    if (!opening || routeHash(led.route) !== routeHash(routeRef.current)) show(led.route);
  }, []);
  // An address of the old panel that names an agent or a conversation waits for the lists.
  const [link, setLink] = useState<string | null>(null);
  useEffect(() => {
    const read = (href: string, opening = false) => {
      const u = new URL(href), r = routeOf(u);
      if (r) {
        // `/next#/…` is the same page at `/`.
        if (u.pathname !== SHELL_PATH) history.replaceState(null, "", SHELL_PATH + u.search + u.hash);
        return routeHash(r) === routeHash(routeRef.current) ? undefined : show(r);
      }
      if (!opening && saysStay(u.hash)) return history.replaceState(null, "", addressOf(routeRef.current));
      if (namesChat(href, u.origin)) setLink(href);
      else arrive(oldAddress(href, u.origin, [], []) ?? { route: { at: "start" } }, opening);
    };
    read(entered, true);
    // Pages differ by the fragment only, so back and forward say it too; `popstate` would read a link twice.
    const moved = (e: HashChangeEvent) => read(e.newURL);
    window.addEventListener("hashchange", moved);
    return () => window.removeEventListener("hashchange", moved);
  }, []);
  useEffect(() => {
    if (link === null || !loaded || !data.listed) return;
    setLink(null);
    arrive(oldAddress(link, location.origin, agents, conversations) ?? { route: { at: "start" } });
  }, [link, loaded, data.listed]);
  // What the shell opens on may be gone since it was chosen: the start page stands in for it.
  useEffect(() => {
    if (loaded && namesNone(location) && !openHere(layout.open, { apps, agents, dashboards })) show({ at: "start" });
  }, [loaded]);
  // Rows and notices inside the old windows link to the old panel's pages (`/?page=…`, `/#order=12`): opened here.
  const lists = useRef({ agents, conversations });
  lists.current = { agents, conversations };
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = e.target instanceof Element ? e.target.closest("a[href]") : null;
      const led = a instanceof HTMLAnchorElement ? oldAddress(a.href, location.origin, lists.current.agents, lists.current.conversations) : null;
      if (!led) return;
      // What only the old panel shows opens as the link would: in its new tab, or here.
      if ("classic" in led) return a!.setAttribute("href", led.classic);
      e.preventDefault();
      if (led.run) setRun(led.run);
      if (led.text) compose(led.route, led.text, false);
      else go(led.route);
    };
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, []);

  // ---------------------------------------------------------------- the near origins and an app's address

  const accent = useAccentParam();
  const [directOpen, setDirectOpen] = useState(loadDirectOpen);
  const [meshOpen, setMeshOpen] = useState(loadMeshOpen);
  const directSpaces = useDirectSpaces(apps, directOpen);
  const meshSpaces = useDirectSpaces(apps, meshOpen, fetch, "mesh");
  const direct = useMemo(() => {
    const local = directLinks(apps, directSpaces), mesh = meshLinks(apps, meshSpaces, directSpaces);
    return (url: string) => mesh(local(url));
  }, [apps, directSpaces, meshSpaces]);
  const linkOf = (a: AppInfo | undefined) => (a?.url ? appHref(a.url, { lang, accent, direct }) : undefined);
  const appUrl = (id: string) => linkOf(apps.find((a) => a.id === id));

  // ---------------------------------------------------------------- the right pane

  const [panes, setPanes] = useState(savedPanes);
  const panesRef = useRef(panes);
  panesRef.current = panes;
  // Apps stay loaded in the order they were first opened, the one left longest ago dropped.
  const [used, setUsed] = useState<{ id: string; at: number }[]>([]);
  const talk = route.at === "talk" ? conversations.find((c) => c.id === route.id) : undefined;
  const framing = useFraming();
  const key = paneKey(route);
  const ofApp = talk && appOfTalk(apps, talk);
  // An app that stops answering keeps its place while it is open.
  const fits = !!ofApp && !phone && framing(ofApp, linkOf(ofApp)) === "frame" && (!ofApp.stale || used.some((x) => x.id === ofApp.id));
  const pane = talk ? talkPane(panes[key], talk.id, ofApp?.id ?? null, fits) : (panes[key] ?? NO_PANE);
  /** The app a conversation stands beside: the page is the app's, the address and the rail's row the conversation's. */
  const host = talk && ofApp && fits && besideApp(pane, talk.id) ? ofApp.id : null;
  const appId = route.at === "app" ? route.id : (host ?? "");
  const shownPane = useRef({ key, pane, host });
  shownPane.current = { key, pane, host };
  const page = appId ? "app" : "other", usualShare = page === "app" ? PANE.app : PANE.share;
  const [shares, setShares] = useState<{ app?: number; other?: number }>({});
  const share = shares[page] ?? clampShare(Number(stored.get(SHARE_KEYS[page]) ?? usualShare));
  const setShare = (n: number) => {
    setShares((all) => ({ ...all, [page]: n }));
    stored.set(SHARE_KEYS[page], n.toFixed(3));
  };
  // A phone shows the pane over the page only once something was opened there, not each time the conversation is.
  const [over, setOver] = useState(false);
  /** `none`: that nothing stands beside it is kept too, as of a conversation that would open beside its app. */
  const savePane = useCallback((k: string, change: (p: PaneState) => PaneState, none = false) => {
    setPanes((all) => {
      const next = withPane(all, k, change(all[k] ?? NO_PANE), none);
      stored.setJson(PANES_KEY, next);
      return next;
    });
  }, []);
  const openTab = useCallback((tab: PaneTab) => {
    const now = shownPane.current, at = paneKey(routeRef.current);
    if (now.key === at && now.host && tab.kind === "start") {
      // Another conversation with the app is the app's, not a part of this one.
      savePane(paneKey({ at: "app", id: now.host }), (p) => withTab(p, tab));
      go({ at: "app", id: now.host });
    } else savePane(at, (p) => withTab(now.key === at && !panesRef.current[at] ? now.pane : p, tab));
    setOver(true);
  }, []);
  const putBeside = useCallback((conversation: string, tabs: PaneTab[]) => savePane(conversation, (p) => tabs.reduce(withTab, p)), []);
  /** The start's conversation got its id: it stays the page, and what stood beside it stays there. */
  const grownHere = useRef("");
  const grown = (id: string) => {
    const beside = panesRef.current.start ?? NO_PANE;
    grownHere.current = beside.tabs.length ? id : "";
    savePane(id, () => beside, true);
    go({ at: "talk", id });
  };
  const before = useRef(route);
  useEffect(() => {
    const from = before.current;
    before.current = route;
    if (from.at === route.at && key === paneKey(from)) return;
    if (from.at === "start" && panesRef.current.start) savePane("start", () => NO_PANE);
    if (from.at !== "start" || key !== grownHere.current) setOver(false);
    grownHere.current = "";
  }, [route]);
  const showAlone = (id: string) => {
    const c = conversations.find((x) => x.id === id);
    savePane(id, (p) => alonePane(p, id, (c && appOfTalk(apps, c)?.id) ?? null), true);
    go({ at: "talk", id });
  };
  /** The pane as the person left it; without the conversation the page is the app's alone. */
  const changePane = (p: PaneState) => {
    if (!host || !talk || besideApp(p, talk.id)) return savePane(key, () => p, !!ofApp);
    savePane(paneKey({ at: "app", id: host }), (q) => (p.tabs.length ? alonePane(q, talk.id, null) : NO_PANE));
    go({ at: "app", id: host });
  };

  // ---------------------------------------------------------------- the old panel's switches

  const [prefs, setPrefs] = useState(savedPrefs);
  const savePrefs = (n: Prefs) => {
    stored.setJson("panel-prefs", n);
    setPrefs(n);
  };
  const pet = prefs.petBuiltin && BUILTIN[prefs.petBuiltin] ? prefs.petBuiltin : DEFAULT_PET;
  const badges = useLauncherBadges({ developOpen: route.at === "tool" && route.name === "develop" });
  const clientSettings = useGivenSettings();
  const settings = useSettings(route.at === "settings", clientSettings?.group);
  const section = route.at === "settings" ? route.section : undefined;
  useEffect(() => {
    if (section && section !== settings.picked) settings.pick(section);
  }, [section]);
  const pickSection = (s: string) => {
    settings.pick(s);
    history.replaceState(null, "", routeHash({ at: "settings", section: s }));
    show({ at: "settings", section: s });
  };
  // Said once the client offers its settings: this page has a place for them (ClientPlace.tsx says which).
  useLayoutEffect(() => {
    const root = document.documentElement;
    if (!clientSettings) return;
    if (!root.hasAttribute(PLACE_ATTR)) root.setAttribute(PLACE_ATTR, "");
    return () => root.removeAttribute(PLACE_ATTR);
  }, [!clientSettings]);
  // The page may draw before the client has named them: a moment's empty page, never another section.
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), 2_000);
    return () => clearTimeout(timer);
  }, []);
  const clientAwaited = !clientSettings && !late && inDesktopClient() && clientSection(settings.picked) !== null;
  const showHiddenWidgets = () => {
    const ids = badges.hiddenWidgets;
    badges.setHiddenWidgets([]);
    void sendJson<unknown>("PUT", "/api/panel/layout", { hiddenWidgets: Object.fromEntries(ids.map((id) => [id, false])) }).catch((e: Error) => data.setFailed(e.message)).then(() => badges.pullWidgets());
  };
  const nameOf = (kind: UsageKind, id: string) => {
    if (kind === "builtin") return isBuiltin(id) ? t(BUILTIN_PAGES[id].title) : id;
    const x = kind === "app" ? apps.find((a) => a.id === id) : agents.find((a) => a.id === id);
    return x ? localized(lang, x).title : id;
  };

  // ---------------------------------------------------------------- the entries and what is done to them

  const list = useMemo(() => allEntries({ apps, agents, dashboards }, lang, t), [apps, agents, dashboards, lang]);
  const pins = useMemo(() => pinnedEntries(rail, list, agents), [rail, list, agents]);
  const found = useMemo(() => [...list, pageOfAll(t), pageOfWork(t), ...settingsEntries(settings.sections, t), ...(clientSettings ? clientEntries(clientSettings.group) : [])], [list, settings.sections.length, clientSettings, lang]);
  const counts: Record<string, number> = { "builtin:store": badges.storeUpdates, "builtin:develop": badges.developWaiting, "builtin:inbox": badges.inbox?.unread ?? 0 };
  /** What the rail leaves out is one step away in Search. */
  const unlisted = found.filter((e) => layout.hide.some((h) => e.ref === `builtin:${h}`));
  const { menu, openMenu } = useMenu();
  const [searching, setSearching] = useState<"all" | "beside" | null>(null);
  const [adding, setAdding] = useState(false);
  const [uninstalling, setUninstalling] = useState<AppInfo | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [archived, setArchived] = useState<string | null>(null);
  const [narrow, setNarrowState] = useState(() => stored.get(NARROW_KEY) === "1");
  const setNarrow = (on: boolean) => {
    setNarrowState(on);
    stored.set(NARROW_KEY, on ? "1" : "0");
  };
  const besideTalk = route.at === "talk" || route.at === "start";

  const openNew = () => {
    savePane("start", () => NO_PANE);
    primeStart(null);
    go({ at: "start" });
  };
  const open = (e: Entry) => go(e.route);
  const togglePin = (e: Entry) => void setRail(rail.includes(e.ref) ? rail.filter((r) => r !== e.ref) : [...rail, e.ref]);
  const pinNew = (ref: string) => void (rail.includes(ref) || setRail([...rail, ref]));
  const newTab = (href: string | undefined) => void (href && window.open(href, "_blank", "noopener,noreferrer"));
  const entryMenu = (e: Entry, moves: MenuItem[] = []): MenuItem[] => {
    const app = e.kind === "app" ? apps.find((a) => a.id === e.id) : undefined;
    return [
      ...(app && besideTalk ? [{ key: "beside", label: t("shell.openBeside"), run: () => openTab({ kind: "app", id: e.id }) }] : []),
      { key: "tab", label: t("shell.openTab"), run: () => newTab(linkOf(app) ?? routeHash(e.route)) },
      { key: "pin", label: t(rail.includes(e.ref) ? "shell.unpin" : "shell.pin"), run: () => togglePin(e) },
      ...moves,
      // An app of another machine is that machine's to remove.
      ...(app && !app.peer && !app.connection ? [{ key: "uninstall", label: t("shell.uninstall"), run: () => setUninstalling(app), danger: true }] : []),
    ];
  };
  const talkMenu = (c: ConversationView): MenuItem[] => [
    ...(besideTalk && !(route.at === "talk" && route.id === c.id) ? [{ key: "beside", label: t("shell.openBeside"), run: () => openTab({ kind: "talk", id: c.id }) }] : []),
    { key: "tab", label: t("shell.openTab"), run: () => newTab(routeHash({ at: "talk", id: c.id })) },
    { key: "pin", label: t(c.pinned ? "shell.unpin" : "shell.pin"), run: () => void patch(c.id, { pinned: !c.pinned }) },
    { key: "rename", label: t("shell.rename"), run: () => setRenaming(c.id) },
    ...(c.unread ? [{ key: "read", label: t("shell.markRead"), run: () => void patch(c.id, { read: true }) }] : []),
    {
      key: "archive",
      label: t("shell.archive"),
      run: () => {
        void patch(c.id, { archived: true });
        setArchived(c.id);
        if (route.at === "talk" && route.id === c.id) go({ at: "start" });
      },
    },
  ];
  useEffect(() => {
    if (!archived) return;
    const timer = setTimeout(() => setArchived(null), 6_000);
    return () => clearTimeout(timer);
  }, [archived]);
  useEffect(() => keepUnsent(reload), []);
  useEffect(() => {
    if (!data.failed) return;
    const timer = setTimeout(() => data.setFailed(null), 6_000);
    return () => clearTimeout(timer);
  }, [data.failed]);

  const storeChanged = (c: CatalogChange) => {
    if (c.action === "installed") pinNew(`app:${c.app}`);
    reload();
    void badges.pullStoreUpdates();
  };
  /** A new conversation beside an app got its id: its tab is that conversation, which opens beside the app again. */
  const begun = (at: string, tab: PaneTab & { kind: "start" }, id: string) => {
    savePane(at, (p) => withBegun(p, tab, id));
    savePane(id, () => ({ tabs: [{ kind: "talk", id }], at: 0 }));
  };
  const newDashboard = async () => {
    const made = await data.addDashboard(t("shell.dashboardName"));
    if (made) go({ at: "dashboard", id: made.id });
  };
  // The app stays where it is, its page as the person left it, and the conversation opens beside it.
  const talkAbout = (app: AppInfo) => openTab({ kind: "start", id: app.id });

  // An opened conversation is read once the page is seen; once per turn, so a Server that refuses it is not asked again and again.
  const readAt = useRef("");
  const turn = talk && (talk.unread || talk.state === "done") ? `${talk.id} ${talk.lastActiveAt}` : "";
  useEffect(() => {
    const seen = () => {
      if (!turn || !talk || turn === readAt.current || document.visibilityState !== "visible") return;
      readAt.current = turn;
      void patch(talk.id, { read: true }, true);
    };
    seen();
    document.addEventListener("visibilitychange", seen);
    return () => document.removeEventListener("visibilitychange", seen);
  }, [turn]);

  // ---------------------------------------------------------------- keys

  /** What a shortcut of the shell's does, pressed here or in a page of a frame; false: a dialog has the keys. */
  const pressKey = (k: ShellKey): boolean => {
    if (!searching && document.querySelector(".overlay:not(.off)")) return false;
    if (k === "k") setSearching((s) => (s ? null : "all"));
    else if (searching) return true;
    else if (phone) setDrawer(!drawer);
    else setNarrow(!narrow);
    return true;
  };
  const keys = useRef((_e: KeyboardEvent) => {});
  keys.current = (e) => {
    if (imeKey(e) || !(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
    const k = letterKey(e);
    if (k !== "k" && k !== "b") return;
    // A shell and a remote screen take their own keys.
    const at = e.target instanceof Element ? e.target : null;
    if (at?.closest(".desk.in-session") || (e.ctrlKey && at?.closest(".xterm"))) return;
    if (!pressKey(k)) return;
    e.preventDefault();
    e.stopPropagation();
  };
  useEffect(() => {
    // On the window, so it comes before the old windows' own (Orders and Develop listen on the document).
    const onKey = (e: KeyboardEvent) => keys.current(e);
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  // ---------------------------------------------------------------- the page

  const title = route.at === "talk" ? talk && talkTitle(talk) : route.at === "all" ? t("shell.all") : route.at === "work" ? t("work.title") : route.at === "settings" ? (settings.sections.includes(settings.picked as SettingsSection) ? t(SECTION_LABEL[settings.picked as SettingsSection]) : (hostItem(settings.hostSets, settings.picked)?.item.title ?? t("settings.title"))) : route.at === "start" ? "" : list.find((e) => routeHash(e.route) === routeHash(route.at === "tool" ? { at: "tool", name: route.name } : route))?.title;
  useEffect(() => {
    document.title = title ? `${title} · ai-space` : "ai-space";
  }, [title]);
  const appearance = useAppearance();

  useEffect(() => {
    if (!appId) return;
    setUsed((all) => {
      const next = all.some((x) => x.id === appId) ? all.map((x) => (x.id === appId ? { ...x, at: Date.now() } : x)) : [...all, { id: appId, at: Date.now() }];
      const oldest = next.length > KEPT_APPS ? next.reduce((a, b) => (b.at < a.at ? b : a)) : null;
      return next.filter((x) => x !== oldest);
    });
  }, [appId]);
  const keptApps = appId && !used.some((x) => x.id === appId) ? [...used, { id: appId, at: 0 }] : used;

  const drawerRef = useRef<HTMLDivElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const wasDrawer = useRef(false);
  useEffect(() => {
    if (drawer) drawerRef.current?.querySelector<HTMLElement>("a, button")?.focus({ preventScroll: true });
    else if (wasDrawer.current) menuButton.current?.focus({ preventScroll: true });
    wasDrawer.current = drawer;
  }, [drawer]);

  const putDraft = (text: string, conversation: string | null) => {
    const to = conversation ?? (route.at === "talk" ? route.id : null);
    if (!to) return compose({ at: "start" }, text, false);
    go({ at: "talk", id: to });
    putWords(to, text);
  };
  const api: ShellApi = { route, go, apps, agents, conversations, machines: data.machines, outside: data.outside, dashboards, rail, setRail, reload, turnEnded: data.turnEnded, openTab, putBeside, showAlone, loaded, listed: data.listed, returns: data.returns, putDraft, pressKey, appUrl };
  const waits = somethingWaits(conversations);
  // The conversations may be here before the apps: a moment's wait, so that it is not drawn as the page and then beside its app.
  const appComing = !late && !phone && !loaded && !apps.length && !!talk?.app && talk.app !== "space" && !(panes[key] && !panes[key].tabs.length);
  // The drawer's page keeps the client's bar: its head has no room for both. On a phone the client has no bar, and its page needs none.
  const client = phone || iface.plain ? null : given;
  const drawsTop = client !== null || !!given?.phone;
  useLayoutEffect(() => {
    const root = document.documentElement;
    const sh = root.querySelector<HTMLElement>(".sh");
    if (!drawsTop || !sh) return;
    root.setAttribute(HEAD_ATTR, String(Math.round(parseFloat(getComputedStyle(sh).getPropertyValue("--sh-top")) * pageZoom())));
    return () => root.removeAttribute(HEAD_ATTR);
  }, [drawsTop, appearance]);
  const railRight = layout.railSide === "right";
  const topAlone = narrow || railRight;
  const railBox = (
    <Rail
      pins={pins}
      badges={counts}
      unread={badges.inbox?.unread ?? 0}
      narrow={!phone && narrow}
      sheet={!!given?.phone}
      top={client && !topAlone && <WindowTop client={client} alone={false} />}
      layout={layout}
      {...(phone || iface.plain ? {} : { onWidth: (railWidth: number) => changeInterface(() => ({ layout: { railWidth } })) })}
      onNarrow={(on) => (phone ? setDrawer(false) : setNarrow(on))}
      onNew={openNew}
      onSearch={() => {
        setDrawer(false);
        setSearching("all");
      }}
      onOpen={open}
      entryMenu={entryMenu}
      talkMenu={talkMenu}
      openMenu={openMenu}
      patch={(id, change) => void patch(id, change)}
      renaming={renaming}
      onRenamed={() => setRenaming(null)}
    />
  );
  const paneShown = pane.tabs.length > 0 && (!phone || over);
  const beside = paneShown ? (pane.tabs[pane.at] ?? pane.tabs[0]) : undefined;
  const shownTalks = [...(route.at === "talk" || (route.at === "work" && route.id) ? [route.id!] : []), ...(beside?.kind === "talk" ? [beside.id] : [])];
  useEffect(() => data.showing(shownTalks), [shownTalks.join(" ")]);
  return (
    <DirectContext.Provider value={direct}>
      <ShellContext.Provider value={api}>
        <PlainLine />
        <div className={`sh${phone ? " phone" : ""}${railRight ? " rail-right" : ""}${client ? " in-client" : ""}${client && narrow && !railRight ? " slim" : ""}`}>
          {client && topAlone && <WindowTop client={client} alone />}
          {!phone && railBox}
          <div className="sh-sheet" inert={drawer}>
            {phone && (
              <div className="sh-bar">
                <button ref={menuButton} type="button" className="icon-btn" aria-label={t(waits ? "shell.menuWaiting" : "shell.menu")} aria-expanded={drawer} onClick={() => setDrawer(true)}>
                  <Glyph name="menu" size={16} weight={1.6} />
                  {waits && <i className="sh-dot" aria-hidden="true" />}
                </button>
              </div>
            )}
            <main className="sh-main" inert={phone && paneShown}>
              {route.at === "start" && <Talk key="start" id={null} onBegun={grown} {...(route.agent ? { agent: route.agent } : {})} {...(route.machine ? { machine: route.machine } : {})} />}
              {route.at === "talk" && !host && (appComing ? <Loading /> : <Talk key={route.id} id={route.id} />)}
              {route.at === "dashboard" && <Dashboard key={route.id} id={route.id} />}
              {route.at === "work" && <Work id={route.id} />}
              {route.at === "all" && <All entries={list} badges={counts} onOpen={open} onPin={togglePin} entryMenu={entryMenu} openMenu={openMenu} onNewApp={() => setAdding(true)} onNewDashboard={() => void newDashboard()} />}
              {keptApps.map((x) => (
                <div key={x.id} className="sh-kept" hidden={x.id !== appId}>
                  <AppView id={x.id} shown={x.id === appId} onTalk={talkAbout} />
                </div>
              ))}
              <ToolView
                route={route}
                go={go}
                onClose={openNew}
                run={run}
                onInbox={badges.setInbox}
                onStoreChange={storeChanged}
                openUrl={(name) => linkOf(apps.find((a) => a.name === name && !a.peer && !a.connection))}
                settings={{
                  state: { ...settings, pick: pickSection },
                  onLang,
                  prefs,
                  phone: phone && onPhone,
                  onTogglePref: (k) => savePrefs({ ...prefs, [k]: !prefs[k] }),
                  pet,
                  onPet: (name) => savePrefs({ ...prefs, petBuiltin: name }),
                  hiddenWidgets: badges.hiddenWidgets,
                  onShowHiddenWidgets: showHiddenWidgets,
                  directOpen,
                  onDirectOpen: setDirectOpen,
                  meshOpen,
                  onMeshOpen: setMeshOpen,
                  onModelSaved: reload,
                  onPackagesChange: reload,
                  onAsk: (agent, text) => compose({ at: "start", agent }, text, false),
                  nameOf,
                  client: { draw: (id, name) => <ClientPlace id={id} title={name} />, shown: clientSettings?.shown ?? null, awaited: clientAwaited },
                  ...(iface.view ? { interface: <InterfaceSettings unread={badges.inbox?.unread ?? 0} />, onSpaceTheme: setSpaceTheme } : {}),
                }}
              />
            </main>
            {paneShown && <Pane key={key} pane={pane} share={share} usual={usualShare} onShare={setShare} onPane={changePane} onBegun={(tab, id) => begun(key, tab, id)} onAdd={() => setSearching("beside")} onClose={() => (phone ? setOver(false) : changePane(NO_PANE))} />}
            <ConnectionLine away={talk?.machine && data.machines.some((m) => m.name === talk.machine && !m.online) ? talk.machine : null} />
          </div>
          {phone && drawer && (
            <div className="sh-drawer" onClick={(e) => e.target === e.currentTarget && setDrawer(false)} onKeyDown={(e) => {
              if (!acceptsEscape(e)) return;
              e.preventDefault();
              setDrawer(false);
            }}>
              <div ref={drawerRef}>{railBox}</div>
            </div>
          )}
        </div>
        {menu}
        {searching && (
          <Search
            key={searching}
            entries={found}
            pins={[...pins, ...unlisted.filter((e) => !pins.some((x) => x.ref === e.ref))]}
            badges={counts}
            beside={searching === "beside"}
            onClose={() => setSearching(null)}
            onPick={(e, seq) => {
              if (seq !== undefined) revealIn(e.id, seq);
              if (searching !== "beside") open(e);
              else if (e.kind === "app" || e.kind === "talk") openTab({ kind: e.kind, id: e.id });
            }}
          />
        )}
        {adding && (
          <AddForm
            onClose={() => setAdding(false)}
            onOpenStore={() => {
              setAdding(false);
              go({ at: "tool", name: "store" });
            }}
            onSaved={(app) => {
              setAdding(false);
              if (app) pinNew(`app:${app.id}`);
              reload();
            }}
            onCreated={(made) => {
              setAdding(false);
              pinNew(`app:${made.app}`);
              reload();
              // The template is installed; the assistant now builds what was asked for (docs/app-studio.md).
              compose({ at: "start" }, t("create.ask", { name: made.app, what: made.description }), true);
            }}
          />
        )}
        {uninstalling && (
          <UninstallForm
            app={uninstalling}
            onClose={() => setUninstalling(null)}
            onDone={() => {
              const gone = uninstalling;
              setUninstalling(null);
              if (rail.includes(`app:${gone.id}`)) void setRail(rail.filter((r) => r !== `app:${gone.id}`));
              if (appId === gone.id) go({ at: "all" });
              setUsed((all) => all.filter((x) => x.id !== gone.id));
              reload();
            }}
          />
        )}
        {archived && <Toast action={{ label: t("shell.undo"), onClick: () => (void patch(archived, { archived: false }), setArchived(null)) }}>{t("shell.archived")}</Toast>}
        {data.failed && !archived && <Toast>{t("shell.notSaved", { error: data.failed })}</Toast>}
        {!archived && !data.failed && <ChangeNotice />}
        {!prefs.noPet && !phone && besideTalk && !host && <ShellPet name={pet} page={key} />}
      </ShellContext.Provider>
    </DirectContext.Provider>
  );
}
