import type { AgentIntentView } from "../space/shortcuts/agent-intents.ts";
import { useEffect, useMemo, useRef, useState } from "react";
import { type CatalogChange, CatalogWelcome } from "./AppCatalog.tsx";
import { AddForm, UninstallForm } from "./AppForms.tsx";
import MachineClis from "./MachineClis.tsx";
import GatewaySettings from "./GatewaySettings.tsx";
import ModelPreference from "./ModelPreference.tsx";
import { AccountSettings, loadAuth } from "./Auth.tsx";
import Chat, { type Ask, type Draft } from "./Chat.tsx";
import { PAGE, chatHref, linkedAgent, pageAgent, pageHref, pageSection, pageSession, type PageLink, type PanelLink, parsePageLink, parsePanelLink } from "./panel-link.ts";
import { HOST_EVENT, type HostSlot, hostGroups, hostItem, hostSlots, shownSection, slotKey } from "./settings-host.ts";
import { type HostPage, type HostPageLink, hostPageSection, openHostPage, pageAddress, parseHostPageLink, reloadHostPage } from "./host-pages.ts";
import { PageContext } from "./page-context.ts";
import Pet, { BUILTIN, DEFAULT_PET } from "./Pet.tsx";
import { agentRing, useSpaceMood } from "./space-mood.ts";
import PetField from "./PetField.tsx";
import Tasks from "./Tasks.tsx";
import Terminal from "./Terminal.tsx";
import Desktop from "./Desktop.tsx";
import Usage from "./Usage.tsx";
import Activity from "./Activity.tsx";
import AppModels from "./AppModels.tsx";
import Events from "./Events.tsx";
import Inbox from "./Inbox.tsx";
import Orders from "./Orders.tsx";
import Pages from "./Pages.tsx";
import { loadSummary } from "./develop-api.ts";
import Develop from "./Develop.tsx";
import Library, { libraryEntries } from "./Library.tsx";
import Omnibox from "./Omnibox.tsx";
import Shortcuts from "./Shortcuts.tsx";
import Store, { BackRow } from "./Store.tsx";
import { Window, useLinger } from "./Window.tsx";
import Pager from "./Pager.tsx";
import ScreenNav, { PhoneNav, ScreenEdges } from "./ScreenNav.tsx";
import { BUILTINS, type Builtin, HOME, type Screen, addScreen, entryKey, move, parseKey, pin, removeScreen, seedScreens, unpin } from "./screens.ts";
import { canonicalItems, groupAgents, groupById, groupOf, preferredMachine } from "./agent-groups.ts";
import { BUILTIN_ICONS, getJson, recordOpen, repoUrl, sendJson, type AgentInfo, type AppInfo, type BuiltinIcons, type InboxSummary, type UsageKind, type UsageRow, type WidgetInfo } from "./api.ts";
import { fmtDuration, relTime } from "./format.ts";
import { LANGS, type Lang, localized, saveLang, useLang } from "./i18n.ts";
import { loadVoiceLanguage, saveVoiceLanguage, VOICE_LANGUAGES, type VoiceLanguageSetting } from "./voice.ts";
import SettingsStatus from "./SettingsStatus.tsx";
import { SECTION_LABEL, type SettingsSection, SettingsNav, saveSection, savedSection } from "./SettingsNav.tsx";
import Packages from "./Packages.tsx";
import FeedbackSettings from "./FeedbackSettings.tsx";
import MemorySettings from "./MemorySettings.tsx";
import { backdropOf, previewAppearance, useAccentParam, useAppearance } from "./theme.ts";
import { DirectContext, appHref, directLinks, loadDirectOpen, saveDirectOpen, useDirectSpaces } from "./direct.ts";
import ThemeSettings from "./ThemeSettings.tsx";
import { type DragProps, HEALTH, STATUS, Tile } from "./Tiles.tsx";
import { WidgetArea } from "./WidgetArea.tsx";
import { ConfirmButton, Toast } from "./Controls.tsx";
import { type Align, type LayoutWrite, applyWrite } from "./widget-layout.ts";
import { stored } from "./storage.ts";

// Launcher-style panel: App and Agent tiles with hover details, widget cards, a chat window.
// The page is a row of screens (docs/panel.md#screens): the library with everything on the left,
// the home screen the panel opens on, then the operator's own; each screen shows only what is
// pinned to it. Settings, the App Store, the inbox, the shortcuts and the terminal are built-in tiles: like an
// app's, each opens in a new tab, as a page of its own (`/?page=…`, docs/panel.md#built-in-pages).
// The chat and the tasks list open as floating panels over the page (an overlay that closes on a
// click outside), and so do the built-in windows a panel link or the phone app asks for. The
// floating chat has a button that moves it to a tab of its own (`/?page=chat&agent=…`).
// Edit mode (long-press the background): add an app (new or link; the App Store for the catalog), unpin, drag to reorder, uninstall.
// Everything comes from the apps' manifests through the panel API; the browser holds no secrets.
// Entries from peer machines say where they run in their hover details and are muted while that peer is down.
// Every string the panel owns goes through `t` (i18n.ts); manifest text is picked with `localized`.

/** `petBuiltin` is the chosen pet, a name in Pet.tsx `BUILTIN`. */
type Prefs = { noPop?: boolean; noPet?: boolean; noWidget?: boolean; petBuiltin?: string };

/** Floating panels over the page; one at a time. */
type Panel = "settings" | "chat" | "tasks" | "terminal" | "desktop" | "inbox" | "shortcuts" | "store" | "orders" | "develop" | "pages";

/**
 * What is behind the page: the three glow blobs, or the preset's backdrop (theme.ts) framed from
 * `/backdrops/<name>.html`. The frame keeps the artwork's styles and SVG ids out of the page; its
 * document reads the scheme from this page when it loads, and a later change is pushed to it.
 */
function Backdrop() {
  const a = useAppearance();
  const art = backdropOf(a.draft ?? a.saved, a.resolved);
  const frame = useRef<HTMLIFrameElement>(null);
  const sync = () => {
    const root = frame.current?.contentDocument?.documentElement;
    if (root) root.dataset.theme = a.scheme;
  };
  useEffect(sync, [a.scheme, art]);
  // The query bypasses documents cached under the former one-day cache policy.
  return (
    <div className="aurora" aria-hidden="true">
      {art ? (
        <iframe key={art} ref={frame} src={`/backdrops/${art}.html?v=2`} onLoad={sync} tabIndex={-1} title="" />
      ) : (
        <>
          <i />
          <i />
          <i />
        </>
      )}
    </div>
  );
}

/**
 * A section a host draws (settings-host.ts): an empty element handed to the host while it is
 * shown, taken back when it goes. The panel puts nothing in it.
 */
function HostSection({ section, asked, className = "sethost" }: { section: string; asked?: string; className?: string }) {
  const el = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = window.__panelHost?.settings;
    const node = el.current;
    if (!host || !node) return;
    try {
      host.mount(node, section, asked && asked !== section ? asked : undefined);
    } catch { /* the host's own failure leaves the section empty */ }
    return () => {
      try {
        host.unmount(node);
      } catch { /* as above */ }
    };
  }, [section, asked]);
  return <div ref={el} className={className} data-section={section} />;
}

/** A host's rows in a place of a Space's own section (settings-host.ts `slots`), nothing when it fills none. */
const HostRows = ({ slot, slots }: { slot: HostSlot; slots: HostSlot[] }) => (slots.includes(slot) ? <HostSection key={slot} section={slotKey(slot)} className="sethost-rows" /> : null);

/** `onLang` changes the language of the whole page; the root (main.tsx) owns the value and provides it. */
/**
 * The iPhone client (mobile/ios) shows this page in its Panel tab and has its own screens, library
 * and search in its Home tab, with its own tab bar at the bottom. There the page stays on the home
 * screen and leaves the ways between screens out: no dock, no edges, no swipe and no hint.
 */
const IN_PHONE_APP = typeof navigator !== "undefined" && /\bAISpaceMobile\//.test(navigator.userAgent);
/**
 * A host with a bar of its own (the desktop client's, docs/electron-desktop.md): its page sets
 * `data-panel-host="desktop"` on the root before the bundle runs. The row stays as in a browser,
 * the library left of home (the arrows, a swipe and the edges reach it), but is one scroller with
 * all its pages (Pager.tsx), so a swipe moves it with the fingers; the dock and its hint are
 * not drawn, Escape in the library goes back to the screen shown last, and the root says where the
 * page is (`data-panel-page`: "library" or the screen's index) for the host. Without the attribute nothing changes. A built-in tile is a page of its
 * own there too (`BUILTIN_PAGES`): the host makes the new tab it asks for one of its own tabs.
 */
const HOST_NAV = typeof document !== "undefined" && document.documentElement.dataset.panelHost === "desktop";
/** A built-in tile opens its page in a new tab, as an app's does; the phone app has no tabs, so there it opens over the page. */
const BUILTIN_PAGES = !IN_PHONE_APP;
/** How often the launcher reads the agents' states for their rings while a screen holds an agent. */
const AGENT_RING_MS = 4_000;
// A built-in page fills its tab (styles.css `.page-mode`); inside a host, while a host page is in front (App's `front`).
if (PAGE && typeof document !== "undefined") document.documentElement.classList.add("page-mode");

/** The chat's default agent, before the Space's list is read. */
const SPACE_ASSISTANT: AgentInfo = { id: "space/assistant", app: "space", name: "assistant", title: "Space Assistant", i18n: { zh: { title: "空间助手" } }, avatar: "/assistant.svg", appIcon: "✨", runtime: "claude" };

export default function App({ onLang }: { onLang: (lang: Lang) => void }) {
  const { lang, t } = useLang();
  const [apps, setApps] = useState<AppInfo[]>([]);
  // The built-in tiles' icons: the active icon pack's when it has them (docs/panel.md#icon-packs).
  const [builtins, setBuiltins] = useState<BuiltinIcons>(BUILTIN_ICONS);
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  // The same agent on several machines is one tile; the chat picks the machine (agent-groups.ts).
  const groups = useMemo(() => groupAgents(agents), [agents]);
  const shownAgents = useMemo(() => groups.map((g) => g.primary), [groups]);
  const [loaded, setLoaded] = useState(false);
  // The app and agent lists arrived (not just the attempt ended): a first home screen is seeded from them.
  const [listed, setListed] = useState(false);
  // Embedded widgets get the resolved scheme only, never the panel's colors (theme.ts).
  const { scheme } = useAppearance();
  // App pages get the accent of this browser's theme through `{accent}` (docs/ui-kit.md#accent).
  const accent = useAccentParam();
  // This browser's opt-in to open the apps of its own computer there (direct.ts, docs/router.md#the-direct-origin).
  const [directOpen, setDirectOpen] = useState(loadDirectOpen);
  const directSpaces = useDirectSpaces(apps, directOpen);
  const direct = useMemo(() => directLinks(apps, directSpaces), [apps, directSpaces]);
  const appLink = (url: string) => appHref(url, { lang, accent, direct });
  const [editing, setEditing] = useState(false);
  // The screen an app added from a link is pinned to; `null` when added from the library.
  const [adding, setAdding] = useState<{ pinTo: string | null } | null>(null);
  // The app dropped on the uninstall zone, awaiting confirmation; `zoneHot` while a tile hovers the zone.
  const [uninstalling, setUninstalling] = useState<AppInfo | null>(null);
  const [zoneHot, setZoneHot] = useState(false);
  // One floating panel at a time: opening one closes the others.
  const [panel, setPanel] = useState<Panel | null>(PAGE);
  // Under a host (HOST_NAV): the built-in pages it has tabs for, mounted in this document, and the
  // one in front (null: the screens or the library). host-pages.ts, docs/panel.md#built-in-pages-in-a-host.
  const [hostPages, setHostPages] = useState<HostPage[]>([]);
  const [front, setFront] = useState<string | null>(null);
  const pageKey = useRef(0);
  // The page this document shows: its address's in a browser's tab, the host page in front inside a host.
  const pageShown = PAGE ?? (front ? (hostPages.find((p) => p.id === front)?.page ?? null) : null);
  const close = () => {
    // A built-in page has no launcher behind it: closing a window there goes back to the page
    // itself, and closing the page goes to the launcher.
    if (PAGE) return panel === PAGE ? location.assign("/") : setPanel(PAGE);
    if (panel === "chat") void reload();
    setPanel(null);
  };
  // The windows mounted only while open stay a moment longer, for their exit (Window.tsx).
  const settingsLinger = useLinger(panel === "settings");
  const storeLinger = useLinger(panel === "store");
  const desktopLinger = useLinger(panel === "desktop");
  const pagesLinger = useLinger(panel === "pages");
  const developLinger = useLinger(panel === "develop");
  // The chat opens on the space agent by default; an agent tile switches to that agent.
  const [chatAgent, setChatAgent] = useState<AgentInfo>({ id: "space/assistant", app: "space", name: "assistant", title: "Space Assistant", i18n: { zh: { title: "空间助手" } }, avatar: "/assistant.svg", appIcon: "✨", runtime: "claude" });
  const [prefs, setPrefs] = useState<Prefs>(() => {
    const saved = stored.getJson("panel-prefs");
    return saved && typeof saved === "object" ? (saved as Prefs) : {};
  });
  const savePrefs = (n: Prefs) => {
    stored.setJson("panel-prefs", n);
    return n;
  };
  const togglePref = (k: "noPop" | "noPet" | "noWidget") => setPrefs((p) => savePrefs({ ...p, [k]: !p[k] }));
  const [voiceLanguage, setVoiceLanguage] = useState<VoiceLanguageSetting>(loadVoiceLanguage);
  const pet = prefs.petBuiltin && BUILTIN[prefs.petBuiltin] ? prefs.petBuiltin : DEFAULT_PET;
  const setPet = (name: string) => setPrefs((p) => savePrefs({ ...p, petBuiltin: name }));
  // Settings is open as a window (over the launcher, or a browser's tab of its own) or as a host's page.
  const setsFloating = panel === "settings";
  const setsOpen = setsFloating || hostPages.some((p) => p.page === "settings");
  // An appearance draft is previewed while the settings are open, whichever section is shown, and dropped when they close.
  useEffect(() => {
    if (!setsOpen) previewAppearance(null);
  }, [setsOpen]);
  // The account section exists only under built-in sign-in (docs/auth.md).
  const [hasAccount, setHasAccount] = useState(false);
  useEffect(() => {
    if (setsOpen) void loadAuth().then((s) => setHasAccount(s.mode === "builtin" && !!s.signedIn)).catch(() => {});
  }, [setsOpen]);
  const setSections: SettingsSection[] = ["general", "appearance", "models", "gateway", "automation", "feedback", "memory", "usage", "status", "packages", ...(hasAccount ? ["account" as const] : [])];
  // What a host adds to the navigation (settings-host.ts; the desktop client's own sections), none in a browser.
  const [hostSets, setHostSets] = useState(hostGroups);
  const [hostRows, setHostRows] = useState(hostSlots);
  useEffect(() => {
    const read = () => {
      setHostSets(hostGroups());
      setHostRows(hostSlots());
    };
    window.addEventListener(HOST_EVENT, read);
    read();
    return () => window.removeEventListener(HOST_EVENT, read);
  }, []);
  // The section asked for: the page's address (`?section=`, read once and dropped from it, so a
  // reload shows the section shown last), else the one shown last; shown as `shownSection` decides.
  const [setSectionPicked, setSetSection] = useState<string>(() => {
    const asked = pageSection(location.search);
    if (asked) {
      const q = new URLSearchParams(location.search);
      q.delete("section");
      history.replaceState(history.state, "", `${location.pathname}?${q.toString()}${location.hash}`);
    }
    return asked ?? savedSection() ?? "general";
  });
  const setSection = shownSection(setSectionPicked, setSections, hostSets);
  const hostShown = hostItem(hostSets, setSection);
  const ownSection = (hostShown ? "general" : setSection) as SettingsSection;
  const [settingsPage, setSettingsPageRaw] = useState<"appModels" | "tasks" | "events" | "usage" | "activity" | null>(null);
  // The app whose model page Settings shows: the Models section lists the apps itself, and a click
  // opens that app's page as the section's sub-page, so back returns to the list.
  const [appModelsApp, setAppModelsApp] = useState<string | null>(null);
  // The app whose tasks Settings shows, one level under the tasks page: back returns to the list of apps.
  const [tasksApp, setTasksApp] = useState<string | null>(null);
  const setSettingsPage = (p: typeof settingsPage) => {
    setAppModelsApp(null);
    setTasksApp(null);
    setSettingsPageRaw(p);
  };
  const openAppModel = (app: string | null) => {
    setAppModelsApp(app);
    setSettingsPageRaw(app ? "appModels" : null);
  };
  const pickSection = (s: string) => {
    setSettingsPage(null);
    setSetSection(s);
    saveSection(s);
  };
  const openSettings = () => setPanel("settings");
  const openTerminal = () => setPanel("terminal");
  const openDesktop = () => setPanel("desktop");
  const openInbox = () => setPanel("inbox");
  const openShortcuts = () => setPanel("shortcuts");
  const openOrders = () => setPanel("orders");
  const openPages = () => setPanel("pages");
  const openDevelop = () => setPanel("develop");
  // The session a link (`#develop=<id>`) names, for the Develop page to open.
  const [developFocus, setDevelopFocus] = useState<{ session?: number; at: number } | null>(null);
  // The order a link (`#order=<id>`) names, for the Orders window to open its topic.
  const [orderFocus, setOrderFocus] = useState<{ order?: number; group?: number; at: number } | null>(null);
  const openStore = () => setPanel("store");
  /** The App Store as a tile opens it: a page in a new tab, over the page in the phone app. */
  const showStore = () => {
    recordOpen("builtin", "store", "panel");
    if (BUILTIN_PAGES) openPage(pageHref("store"));
    else setPanel("store");
  };
  const openTasks = () => setPanel("tasks");
  const openChat = (a: AgentInfo) => {
    setChatAgent(a);
    setPanel("chat");
    // A chat page's address follows the agent it shows, so a reload stays on it.
    if (PAGE === "chat") history.replaceState(history.state, "", chatHref(a.id));
  };
  /**
   * A host's built-in pages (HOST_NAV; host-pages.ts): one opened or brought to the front in this
   * document, at once (no new tab, no request of its own but its data); closed; mounted afresh.
   * A floating window closes as a page comes to the front (it belongs to the launcher).
   */
  const hostOpen = (search: string) => {
    const key = ++pageKey.current;
    const r = openHostPage([], search, key, chatAgent.id);
    if (!r.id) return;
    setHostPages((cur) => openHostPage(cur, search, key, chatAgent.id).pages);
    const section = hostPageSection(search);
    if (section) pickSection(section);
    setPanel(null);
    setFront(r.id);
  };
  const hostClose = (id: string) => {
    setHostPages((cur) => cur.filter((p) => p.id !== id));
    setFront((f) => (f === id ? null : f));
  };
  const hostReload = (id: string) => {
    const key = ++pageKey.current;
    setHostPages((cur) => reloadHostPage(cur, id, key));
  };
  /** Another agent picked on a chat page: the page follows it (its id and address), as a browser's chat page does. */
  const hostChatSwitch = (p: HostPage, a: AgentInfo) => {
    const id = `chat:${a.id}`;
    const search = chatHref(a.id).slice(1);
    setHostPages((cur) => cur.filter((x) => x.id !== id || x.key === p.key).map((x) => (x.key === p.key ? { ...x, id, search } : x)));
    setFront((f) => (f === p.id ? id : f));
  };
  const hostLink = useRef<(l: HostPageLink) => void>(() => {});
  hostLink.current = (l) => (l.do === "open" ? hostOpen(l.search) : l.do === "close" ? hostClose(l.id) : hostReload(l.id));
  /** A built-in's page: a new tab in a browser, a page of this document inside a host. */
  const openPage = (href: string) => (HOST_NAV ? hostOpen(href.slice(1)) : void window.open(href, "_blank", "noopener,noreferrer"));
  /** The agent a chat page shows: the one its address names (on the machine chosen last), else the Space Assistant until the list is read. */
  const chatAgentOf = (p: HostPage): AgentInfo => {
    const ref = pageAgent(p.search);
    const target = ref ? linkedAgent(agents, ref) : null;
    if (!target) return SPACE_ASSISTANT;
    const g = groupOf(groups, target);
    return (target.peer && target.id === ref) || !g ? target : preferredMachine(g);
  };
  // Inside a host, every address of a built-in's page this document asks for (a tile's link, a
  // widget's row, the box's Enter, a chat's "Open in a new tab", `window.open`) is shown in place.
  const hostOpenRef = useRef(hostOpen);
  hostOpenRef.current = hostOpen;
  useEffect(() => {
    if (!HOST_NAV) return;
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0) return;
      const a = e.target instanceof Element ? e.target.closest("a[href]") : null;
      const search = a instanceof HTMLAnchorElement ? pageAddress(a.href, location.origin) : null;
      if (!search) return;
      e.preventDefault();
      hostOpenRef.current(search);
    };
    const open0 = window.open;
    window.open = ((url?: string | URL, ...rest: [string?, string?]) => {
      const search = url ? pageAddress(String(url), location.origin) : null;
      if (!search) return open0.call(window, url, ...rest);
      hostOpenRef.current(search);
      return null;
    }) as typeof window.open;
    document.addEventListener("click", onClick, true);
    return () => {
      document.removeEventListener("click", onClick, true);
      window.open = open0;
    };
  }, []);
  // A page in front fills the area (styles.css `.page-mode`), the screens under it out of the layout.
  useEffect(() => {
    if (HOST_NAV) document.documentElement.classList.toggle("page-mode", !!front);
  }, [front]);
  /** A tile or library entry opens the agent on the machine chosen last time, else the local one. */
  const openAgent = (a: AgentInfo) => {
    const g = groupOf(groups, a);
    openChat(g ? preferredMachine(g) : a);
  };
  // The home screen's box hands a question to Space Assistant (docs/panel.md#omnibox).
  const [ask, setAsk] = useState<Ask | null>(null);
  const askAssistant = (text: string) => {
    const assistant = agents.find((a) => a.app === "space" && !a.peer);
    if (assistant) setChatAgent(assistant);
    else setChatAgent((cur) => (cur.app === "space" && !cur.peer ? cur : { id: "space/assistant", app: "space", name: "assistant", title: "Space Assistant", i18n: { zh: { title: "空间助手" } }, avatar: "/assistant.svg", appIcon: "✨", runtime: "claude" }));
    setAsk((cur) => ({ id: (cur?.id ?? 0) + 1, text }));
    setPanel("chat");
  };
  const askSkillAgent = async (intent: AgentIntentView, text: string) => {
    const target = agents.find((a) => a.id === intent.agent && !a.peer)
      ?? (await getJson<{ agents: AgentInfo[] }>("/api/agents")).agents.find((a) => a.id === intent.agent && !a.peer);
    if (!target) throw new Error(t("omni.agentUnavailable"));
    setChatAgent(target);
    setAsk((cur) => ({ id: (cur?.id ?? 0) + 1, text, intentId: intent.id }));
    setPanel("chat");
  };
  // A chat page (panel-link.ts `chatHref`) shows the agent its address names, once the list is read.
  useEffect(() => {
    const ref = PAGE === "chat" ? pageAgent(location.search) : null;
    if (!ref || !loaded) return;
    const target = linkedAgent(agents, ref);
    if (target && target.peer && target.id === ref) setChatAgent(target);
    else if (target) setChatAgent(groupOf(groups, target) ? preferredMachine(groupOf(groups, target)!) : target);
    // The conversation the page was opened from, resumed once the chat shows its agent.
    if (target) setPageSession(pageSession(location.search));
  }, [loaded]);
  const [pageSessionId, setPageSession] = useState<string | null>(null);
  const [omniFocus, setOmniFocus] = useState(0);
  // A link into the panel (panel-link.ts, docs/panel.md#panel-links): read on load and whenever the
  // fragment changes, then cleared, so the same link opens its window again. A chat link waits for
  // the agent list; its text joins the message field and is not sent.
  const [link, setLink] = useState<PanelLink | null>(null);
  const [pageLink, setPageLink] = useState<PageLink | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  useEffect(() => {
    const read = (e?: HashChangeEvent) => {
      // The fragment this change set (two set at once are both read, each in its turn), else the address's.
      const hash = e?.newURL ? new URL(e.newURL).hash : location.hash;
      // A host's page command (`#page=…`, `#page-close=…`, `#page-reload=…`, host-pages.ts).
      const h = HOST_NAV ? parseHostPageLink(hash) : null;
      if (h) {
        history.replaceState(history.state, "", location.pathname + location.search);
        hostLink.current(h);
        return;
      }
      const p = parsePageLink(hash);
      if (p) {
        history.replaceState(history.state, "", location.pathname + location.search);
        // Inside a host, a page of the row (the library, a screen) comes to the front over any host page.
        if (HOST_NAV) setFront(null);
        // A new object each time: the same link twice still moves.
        setPageLink({ ...p });
        return;
      }
      const l = parsePanelLink(hash);
      if (!l) return;
      history.replaceState(history.state, "", location.pathname + location.search);
      // A window over the launcher (as in a browser), so the launcher comes to the front.
      if (HOST_NAV) setFront(null);
      setLink(l);
    };
    read();
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, []);
  useEffect(() => {
    if (!link) return;
    if (link.open !== "chat") {
      setLink(null);
      if (link.open === "orders" && (link.order || link.group)) setOrderFocus({ ...(link.order ? { order: link.order } : { group: link.group }), at: Date.now() });
      if (link.open === "settings" && link.section) pickSection(link.section);
      if (link.open === "develop" && link.session) setDevelopFocus({ session: link.session, at: Date.now() });
      setPanel(link.open);
      return;
    }
    if (link.agent && !loaded) return;
    const target = link.agent ? linkedAgent(agents, link.agent) : null;
    if (target && target.peer && target.id === link.agent) openChat(target);
    else if (target) openAgent(target);
    else setPanel("chat");
    const text = link.text;
    if (text) setDraft((d) => ({ id: (d?.id ?? 0) + 1, text }));
    setLink(null);
  }, [link, loaded]);

  // The app list answers at once with the health the server has cached; a service it has not
  // probed yet comes back "unknown", so the list is asked once more after the probes had their
  // timeout to turn those dots green or red.
  const PROBE_MS = 2_500;
  const catalogueVersion = useRef(0);
  const reloadPending = useRef(false);
  const reloadActive = useRef<Promise<void> | null>(null);
  const reload = (): Promise<void> => {
    if (reloadActive.current) { reloadPending.current = true; return reloadActive.current; }
    const version = ++catalogueVersion.current;
    reloadActive.current = Promise.all([getJson<{ apps: AppInfo[]; builtins?: BuiltinIcons }>("/api/apps"), getJson<{ agents: AgentInfo[] }>("/api/agents")])
      .then(([p, a]) => {
        setApps(p.apps);
        if (p.builtins) setBuiltins({ ...BUILTIN_ICONS, ...p.builtins });
        setAgents(a.agents);
        setChatAgent((current) => a.agents.find((agent) => agent.id === current.id) ?? current);
        setLoaded(true);
        setListed(true);
        if (p.apps.some((x) => x.service?.health === "unknown"))
          setTimeout(() => getJson<{ apps: AppInfo[] }>("/api/apps").then((d) => { if (version === catalogueVersion.current) setApps(d.apps); }).catch(() => {}), PROBE_MS);
      })
      .catch(() => setLoaded(true))
      .finally(() => {
        reloadActive.current = null;
        if (reloadPending.current) { reloadPending.current = false; void reload(); }
      });
    return reloadActive.current;
  };

  useEffect(() => {
    void reload();
    const visible = () => { if (document.visibilityState === "visible") void reload(); };
    document.addEventListener("visibilitychange", visible);
    // Back from another window or tab of the same screen (no visibility change): the catalogue may have changed there.
    window.addEventListener("focus", visible);
    return () => {
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("focus", visible);
    };
  }, []);

  // Widgets: once on load, then every 5 minutes while visible; the server caches per widget refresh.
  const [widgets, setWidgets] = useState<WidgetInfo[]>([]);
  // Ids of the widgets removed from the panel; the settings can show them again.
  const [hiddenWidgets, setHiddenWidgets] = useState<string[]>([]);
  const [widgetsTried, setWidgetsTried] = useState(false);
  const pullWidgets = () =>
    getJson<{ widgets: WidgetInfo[]; hidden?: string[] }>("/api/widgets")
      .then((d) => {
        setWidgets(d.widgets || []);
        setHiddenWidgets(d.hidden || []);
      })
      .catch(() => {})
      .finally(() => setWidgetsTried(true));
  useEffect(() => {
    const pull = () => {
      if (!document.hidden) void pullWidgets();
    };
    pull();
    const t = setInterval(pull, 300_000);
    document.addEventListener("visibilitychange", pull);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", pull);
    };
  }, []);

  // The inbox tile's badge: unread threads, once on load, every minute while visible and when the
  // page is shown or focused again; the inbox window reports every change it makes.
  const [inbox, setInbox] = useState<InboxSummary | null>(null);
  // ---- usage and status (docs/develop.md#usage-and-status): the Develop tile's badge, the sessions
  // that need the person; read like the inbox's, and again when the Develop window closes.
  const [developWaiting, setDevelopWaiting] = useState(0);
  useEffect(() => {
    const pull = () => {
      if (!document.hidden) loadSummary().then((d) => setDevelopWaiting(d.summary.needsYou), () => {});
    };
    pull();
    const timer = setInterval(pull, 60_000);
    document.addEventListener("visibilitychange", pull);
    window.addEventListener("focus", pull);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", pull);
      window.removeEventListener("focus", pull);
    };
  }, [panel === "develop"]);
  // ---- end usage and status
  useEffect(() => {
    const pull = () => {
      if (!document.hidden)
        getJson<{ summary: InboxSummary }>("/api/inbox?filter=unread&limit=1")
          .then((d) => setInbox(d.summary))
          .catch(() => {});
    };
    pull();
    const t = setInterval(pull, 60_000);
    document.addEventListener("visibilitychange", pull);
    // Back from another window or tab (threads read there): no visibility change, so on focus too.
    window.addEventListener("focus", pull);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", pull);
      window.removeEventListener("focus", pull);
    };
  }, []);

  // The App Store tile's badge: installed apps with a newer release, counted by the server from the
  // catalogs it has cached (it never waits for the network); on load, every 5 minutes while visible,
  // and after each change made in the store.
  const [storeUpdates, setStoreUpdates] = useState(0);
  const pullStoreUpdates = () =>
    getJson<{ count: number }>("/api/app-catalog/updates")
      .then((d) => setStoreUpdates(d.count))
      .catch(() => {});
  useEffect(() => {
    const pull = () => {
      if (!document.hidden) void pullStoreUpdates();
    };
    pull();
    const t = setInterval(pull, 300_000);
    document.addEventListener("visibilitychange", pull);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", pull);
    };
  }, []);

  // The last 30 days of use (docs/usage.md), for the hover line and the library's "Most used"
  // order: on load, every 5 minutes while visible, and each time the library opens.
  const [usage, setUsage] = useState<Map<string, UsageRow>>(new Map());
  const pullUsage = () =>
    getJson<{ usage: UsageRow[] }>("/api/usage?window=30d")
      .then((d) => setUsage(new Map(d.usage.map((r) => [entryKey(r.kind, r.key), r]))))
      .catch(() => {});
  useEffect(() => {
    const pull = () => {
      if (!document.hidden) void pullUsage();
    };
    pull();
    const t = setInterval(pull, 300_000);
    document.addEventListener("visibilitychange", pull);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", pull);
    };
  }, []);
  const usageHint = (key: string) => {
    const u = usage.get(key);
    if (!u || (!u.opens && !u.activeMs)) return null;
    const parts = [t("activity.hint", { n: u.opens }), ...(u.activeMs ? [fmtDuration(u.activeMs, lang)] : []), ...(u.lastAt ? [relTime(u.lastAt, lang)] : [])];
    return <p className="pop-hint">{parts.join(" · ")}</p>;
  };

  // Long-press (550 ms, under 8 px of movement) on the background enters edit mode; a click on the
  // background leaves it. The listeners mount once and read `editing` through a ref: remounting on
  // every change would reset the `fired` flag and mistake the long-press release for an exit click.
  const editingRef = useRef(editing);
  useEffect(() => {
    editingRef.current = editing;
  }, [editing]);
  useEffect(() => {
    const blank = (e: MouseEvent | PointerEvent) => e.button === 0 && !(e.target as Element).closest(".tile, .modal, .overlay, .pop, .empty, .pet, .widget, .wl-toolbar, .screens-hint, .lib-toast, a, button, input, select, textarea");
    let timer: ReturnType<typeof setTimeout> | undefined;
    let sx = 0;
    let sy = 0;
    let fired = false;
    // Pointer events, so a finger held on the background counts as well as a mouse button.
    const down = (e: PointerEvent) => {
      if (editingRef.current || !e.isPrimary || !blank(e)) return;
      sx = e.clientX;
      sy = e.clientY;
      timer = setTimeout(() => {
        fired = true;
        setEditing(true);
      }, 550);
    };
    const move = (e: PointerEvent) => {
      if (Math.hypot(e.clientX - sx, e.clientY - sy) > 8) clearTimeout(timer);
    };
    const up = () => {
      clearTimeout(timer);
      setTimeout(() => {
        fired = false;
      }, 0);
    };
    const click = (e: MouseEvent) => {
      if (fired) return;
      if (editingRef.current && blank(e)) setEditing(false);
    };
    document.addEventListener("pointerdown", down);
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", up);
    document.addEventListener("pointercancel", up);
    document.addEventListener("click", click);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("pointerdown", down);
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", up);
      document.removeEventListener("pointercancel", up);
      document.removeEventListener("click", click);
    };
  }, []);

  // The screens, home first; `null` until the layout has answered. A panel that never stored any
  // gets a home screen seeded from what it showed before, stored at once, so that what is installed
  // later goes to the library and does not crowd the home screen.
  const [screens, setScreens] = useState<Screen[] | null>(null);
  const [layoutState, setLayoutState] = useState<"loading" | "ok" | "failed">("loading");
  // Where a widget row's free space goes (docs/panel.md#resize-a-widget).
  const [widgetAlign, setWidgetAlign] = useState<Align>("start");
  // The agent tiles' rings (docs/panel.md#agent-state): each agent's state from the Space's mood,
  // read every few seconds while a screen holds an agent and the launcher is shown.
  const agentsPinned = !pageShown && !!screens?.some((s) => s.items.some((k) => k.startsWith("agent:")));
  const mood = useSpaceMood(agentsPinned ? AGENT_RING_MS : null);
  useEffect(() => {
    getJson<{ layout: { screens: Screen[] | null; widgetAlign?: Align } }>("/api/panel/layout")
      .then((d) => {
        if (d.layout.screens) setScreens(d.layout.screens);
        if (d.layout.widgetAlign) setWidgetAlign(d.layout.widgetAlign);
        setLayoutState("ok");
      })
      .catch(() => setLayoutState("failed"));
    // Another tab may have changed the screens (an app the App Store pinned): read them again when
    // this one comes back, so its next save does not put the old ones back. Not while editing.
    const visible = () => {
      if (document.visibilityState !== "visible" || editingRef.current || !screensRef.current) return;
      getJson<{ layout: { screens: Screen[] | null } }>("/api/panel/layout")
        .then((d) => {
          if (d.layout.screens && !editingRef.current) {
            screensRef.current = d.layout.screens;
            setScreens(d.layout.screens);
          }
        })
        .catch(() => {});
    };
    document.addEventListener("visibilitychange", visible);
    return () => document.removeEventListener("visibilitychange", visible);
  }, []);
  // The new order or size stays on screen either way, so a save that failed says so and offers to
  // send it again; otherwise it would only show as a change undone after a reload.
  const [layoutUnsaved, setLayoutUnsaved] = useState(false);
  const unsavedLayout = useRef<Record<string, unknown>>({});
  const putLayout = (body: Record<string, unknown>) =>
    sendJson("PUT", "/api/panel/layout", body).catch((e) => {
      console.warn("panel layout not saved:", e);
      const kept = unsavedLayout.current;
      for (const [k, v] of Object.entries(body)) kept[k] = k !== "screens" && kept[k] && typeof v === "object" ? { ...(kept[k] as object), ...(v as object) } : v;
      setLayoutUnsaved(true);
    });
  const retryLayout = () => {
    const body = unsavedLayout.current;
    unsavedLayout.current = {};
    setLayoutUnsaved(false);
    void putLayout(body);
  };
  // Changes go through the latest list, not the render's: two Adds before a re-render both land.
  const screensRef = useRef(screens);
  screensRef.current = screens;
  const saveScreens = (next: Screen[]) => {
    screensRef.current = next;
    setScreens(next);
    void putLayout({ screens: next });
  };
  const updateScreens = (fn: (cur: Screen[]) => Screen[]) => {
    if (screensRef.current) saveScreens(fn(screensRef.current));
  };
  useEffect(() => {
    if (screens || layoutState === "loading" || !listed || !widgetsTried) return;
    const seeded = seedScreens(
      apps.map((a) => a.id),
      shownAgents.map((a) => a.id),
      widgets.map((w) => w.id),
    );
    // Only over a layout that answered: one that could not be read may hold screens already.
    if (layoutState === "ok") saveScreens(seeded);
    else setScreens(seeded);
  }, [screens, layoutState, listed, widgetsTried]);
  // A layout pinned before agents were grouped holds one key per machine: those keys are pointed
  // at the group once the catalogue is known, and stored, so a screen shows the agent once.
  useEffect(() => {
    const cur = screensRef.current;
    if (!cur || !groups.length || layoutState !== "ok") return;
    const next = cur.map((s) => ({ ...s, items: canonicalItems(s.items, groups) }));
    if (next.some((s, i) => s.items.length !== cur[i]!.items.length || s.items.some((k, j) => k !== cur[i]!.items[j]))) saveScreens(next);
  }, [screens, groups, layoutState]);

  // Position in the row: -1 the library, 0 home, then the operator's screens. The panel always
  // opens on home. `dir` picks the side the new screen slides in from.
  const [pos, setPos] = useState(0);
  const [dir, setDir] = useState<"from-left" | "from-right">("from-right");
  const [libTarget, setLibTarget] = useState(HOME);
  const [libFocus, setLibFocus] = useState(0);
  // The library opens entries by default; add mode turns its cards into Add buttons.
  const [libAdd, setLibAdd] = useState(false);
  const rows = screens ?? [];
  const screen = pos >= 0 ? rows[pos] : undefined;
  const go = (next: number) => {
    const to = Math.max(-1, Math.min(rows.length - 1, next));
    if (to === pos) return;
    setDir(to < pos ? "from-left" : "from-right");
    setPos(to);
    if (to !== -1) setLibAdd(false);
    window.scrollTo({ top: 0 });
  };
  const goToScreen = (id: string) => go(rows.findIndex((s) => s.id === id));
  // The screen shown last, for a host's "back to the screens" (`#screen`) and Escape in its library.
  const lastScreen = useRef(0);
  if (pos >= 0) lastScreen.current = pos;
  /** One page left or right, for the arrows, a swipe and the edges: the library is left of home. */
  const step = (by: number) => go(pos + by);
  /** The library, with Add pointed at `target`, the search focused when `search` is set, and in add mode when `add` is. */
  const openLibrary = (target = HOME, search = false, add = false) => {
    void pullUsage();
    setLibTarget(target);
    setLibAdd(add);
    if (search) setLibFocus((n) => n + 1);
    go(-1);
  };
  // The search button of the dock (and of a phone's row at the top) opens the library's search.
  const searchLibrary = () => openLibrary(HOME, true);
  // Screens carry no names on the page: home, then "Screen 2", "Screen 3"… by position, the
  // numbers the dock shows. These names are for the library's target menu and screen readers.
  const screenName = (s: Screen) => (s.id === HOME ? t("screens.home") : t("screens.defaultName", { n: rows.indexOf(s) + 1 }));
  // A new screen is made at once, empty, and shown; deleting one asks once more in edit mode.
  const newScreen = () => {
    const cur = screensRef.current;
    if (!cur) return;
    const made = addScreen(cur, "");
    saveScreens(made.screens);
    setDir("from-right");
    setPos(made.screens.length - 1);
  };
  // A page link (`#library`, `#screen=<n>`, `#new-screen`), once the screens are known.
  useEffect(() => {
    if (!pageLink || !screens) return;
    setPageLink(null);
    if (pageLink.to === "library") openLibrary();
    else if (pageLink.to === "new-screen") newScreen();
    else go(Math.min(pageLink.n === null ? lastScreen.current : pageLink.n - 1, screens.length - 1));
  }, [pageLink, screens]);
  // Where the page is, for a host that shows it (HOST_NAV).
  useEffect(() => {
    if (!HOST_NAV || !screens) return;
    const root = document.documentElement;
    root.dataset.panelPage = pos === -1 ? "library" : String(pos);
  }, [pos, screens?.length]);
  const deleteScreen = (id: string) => {
    updateScreens((cur) => removeScreen(cur, id));
    setDir("from-left");
    setPos((p) => p - 1);
  };
  const pinEntry = (key: string, screenId: string, size?: string) => {
    updateScreens((cur) => pin(cur, screenId, key));
    if (size) {
      const id = parseKey(key)?.id;
      if (id && widgets.some((x) => x.id === id)) {
        const write = { sizes: { [id]: size } };
        setWidgets((cur) => applyWrite(cur, write));
        void putLayout(write);
      }
    }
  };
  const unpinEntry = (key: string) => {
    if (screen) updateScreens((cur) => unpin(cur, screen.id, key));
  };
  // An app installed from the App Store lands on the home screen, where it can be found again; an
  // update, a rebuild or an uninstall only refreshes the lists.
  const storeChanged = (c: CatalogChange) => {
    if (c.action === "installed") pinEntry(entryKey("app", c.app), HOME);
    void reload();
    void pullStoreUpdates();
  };
  const appUrl = (name: string) => {
    const p = apps.find((a) => a.name === name && !a.peer && !a.connection);
    return p?.url ? appLink(p.url) : undefined;
  };

  // Keys: ⌘K / Ctrl+K goes home and focuses the box there; ← and → move between screens and
  // Escape leaves the library, while nothing floats over the page and no field has the focus.
  const floating = panel !== null || adding !== null || uninstalling !== null || front !== null;
  const focusOmnibox = () => {
    go(0);
    setOmniFocus((n) => n + 1);
  };
  const keyState = useRef({ pos, floating, editing, go, step, focusOmnibox });
  keyState.current = { pos, floating, editing, go, step, focusOmnibox };
  useEffect(() => {
    const typing = (el: EventTarget | null) => el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
    const onKey = (e: KeyboardEvent) => {
      const k = keyState.current;
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (!k.floating) k.focusOmnibox();
        return;
      }
      // Escape in the library's empty search field leaves the library too.
      const emptySearch = e.target instanceof HTMLInputElement && !!e.target.closest(".lib-search") && !e.target.value;
      // Escape leaves edit mode, as the Done button does.
      if (e.key === "Escape" && k.editing && !k.floating) return setEditing(false);
      if (e.key === "Escape" && k.pos === -1 && !k.floating && (emptySearch || !typing(e.target))) return k.go(HOST_NAV ? Math.min(lastScreen.current, (screensRef.current?.length ?? 1) - 1) : 0);
      if (IN_PHONE_APP || k.floating || k.editing || e.metaKey || e.ctrlKey || e.altKey || typing(e.target)) return;
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      // A host's row (Pager.tsx) is a scroller, which the arrows would scroll as well.
      if (HOST_NAV) e.preventDefault();
      k.step(e.key === "ArrowLeft" ? -1 : 1);
    };
    // A horizontal swipe moves one screen (phones and tablets have no edge to hover); a host's row
    // (Pager.tsx) scrolls by itself.
    let start: { x: number; y: number } | null = null;
    const onStart = (e: TouchEvent) => {
      const touch = e.touches[0];
      start = !IN_PHONE_APP && !HOST_NAV && e.touches.length === 1 && touch && !keyState.current.floating && !keyState.current.editing && !typing(e.target) ? { x: touch.clientX, y: touch.clientY } : null;
    };
    const onEnd = (e: TouchEvent) => {
      const touch = e.changedTouches[0];
      if (!start || !touch) return;
      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;
      start = null;
      if (Math.abs(dx) > 70 && Math.abs(dy) < Math.abs(dx) / 2) keyState.current.step(dx > 0 ? -1 : 1);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("touchstart", onStart, { passive: true });
    document.addEventListener("touchend", onEnd, { passive: true });
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("touchstart", onStart);
      document.removeEventListener("touchend", onEnd);
    };
  }, []);

  // Drag to reorder in edit mode (HTML5 DnD), within the tiles or the widgets of the screen. The
  // list is not reordered while the drag is in progress: moving the dragged node in the DOM makes
  // the browser end the drag, which limited a drag to one step. The tile under the pointer is
  // marked instead (`data-drop`), and the move happens when the tile is dropped.
  const dragRef = useRef<{ kind: string; group: string[]; index: number; over: number } | null>(null);
  const [dragOver, setDragOver] = useState<{ kind: string; index: number } | null>(null);
  // The widget area's writes (WidgetArea.tsx): frames, their classic sizes and the alignment, drawn
  // at once and stored; the area puts the previous layout back when the save fails.
  const applyLayout = (write: LayoutWrite) => {
    setWidgets((cur) => applyWrite(cur, write));
    if (write.widgetAlign) setWidgetAlign(write.widgetAlign);
  };
  const saveLayout = (write: LayoutWrite) =>
    sendJson("PUT", "/api/panel/layout", write).then(
      () => true,
      (e) => {
        console.warn("widget layout not saved:", e);
        return false;
      },
    );
  // A card answered by an action or a refresh takes its entry's place; the size and frame shown stay
  // the ones the panel has (the operator's, or a drag in progress).
  const replaceWidget = (next: WidgetInfo) => setWidgets((cur) => cur.map((x) => (x.id === next.id ? { ...next, size: x.size, ...(x.frame ? { frame: x.frame } : {}) } : x)));
  const showHiddenWidgets = () => {
    const ids = hiddenWidgets;
    setHiddenWidgets([]);
    void putLayout({ hiddenWidgets: Object.fromEntries(ids.map((id) => [id, false])) }).then(() => pullWidgets());
  };
  const dragProps = (kind: "tiles" | "widgets", group: string[], i: number): DragProps =>
    editing
      ? {
          draggable: true,
          onDragStart: (e: React.DragEvent) => {
            dragRef.current = { kind, group, index: i, over: i };
            e.dataTransfer.effectAllowed = "move";
          },
          onDragOver: (e: React.DragEvent) => {
            const d = dragRef.current;
            if (!d || d.kind !== kind) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = "move";
            if (d.over === i) return;
            d.over = i;
            setDragOver(i === d.index ? null : { kind, index: i });
          },
          onDragEnd: () => {
            const d = dragRef.current;
            dragRef.current = null;
            setDragOver(null);
            if (!d || d.over === d.index || !screen) return;
            updateScreens((cur) => move(cur, screen.id, d.group, d.index, d.over));
          },
          "data-drop": dragOver?.kind === kind && dragOver.index === i ? (i < (dragRef.current?.index ?? -1) ? "before" : "after") : undefined,
        }
      : undefined;

  const entries = useMemo(() => libraryEntries({ apps, agents: shownAgents, widgets: prefs.noWidget ? [] : widgets, builtins, builtinPages: BUILTIN_PAGES }, lang, t, accent, direct), [apps, shownAgents, widgets, builtins, prefs.noWidget, lang, t, accent, direct]);

  /** Opens an agent's chat or one of the panel's own windows, from the library. */
  const openEntry = (key: string) => {
    const e = parseKey(key);
    if (e?.kind === "agent") {
      const a = groupById(groups, e.id)?.primary;
      if (a) openAgent(a);
    } else if (e?.kind === "builtin") {
      // A built-in this panel does not know (a newer client's) opens nothing rather than another one.
      if (!(BUILTINS as readonly string[]).includes(e.id)) return;
      const b = e.id as Builtin;
      if (BUILTIN_PAGES) openPage(pageHref(b));
      else setPanel(b);
    }
  };

  // The details under the pointer: shown on the library's tiles (Home, left of the screens), not on
  // the screens' own tiles, and not in add mode.
  const builtinText = (b: Builtin) =>
    b === "store" ? { title: t("store.title"), blurb: t("store.blurb"), fallback: "🛍️" } : b === "orders" ? { title: t("orders.title"), blurb: t("orders.blurb"), fallback: "📜" } : b === "develop" ? { title: t("develop.title"), blurb: t("develop.blurb"), fallback: "💻" } : b === "pages" ? { title: t("pages.title"), blurb: t("pages.blurb"), fallback: "🌐" } : b === "inbox" ? { title: t("inbox.title"), blurb: t("inbox.blurb"), fallback: "📥" } : b === "shortcuts" ? { title: t("sc.title"), blurb: t("sc.blurb"), fallback: "⚡" } : b === "terminal" ? { title: t("term.title"), blurb: t("term.blurb"), fallback: "⌨️" } : b === "desktop" ? { title: t("desk.title"), blurb: t("desk.blurb"), fallback: "🖥️" } : { title: t("settings.title"), blurb: t("settings.blurb"), fallback: "⚙️" };
  // A built-in page's tab is named after it, as an app's is.
  useEffect(() => {
    if (PAGE) document.title = `${PAGE === "chat" ? localized(lang, chatAgent).title : builtinText(PAGE).title} · ai-space`;
  }, [lang, chatAgent]);
  // Which host pages are open and which is in front, for the host's tabs (HOST_NAV; host-pages.ts).
  useEffect(() => {
    if (!HOST_NAV) return;
    const root = document.documentElement;
    const title = (p: HostPage) => (p.page === "chat" ? localized(lang, chatAgentOf(p)).title : builtinText(p.page).title);
    root.dataset.panelPages = JSON.stringify(hostPages.map((p) => ({ id: p.id, title: title(p), href: `/${p.search}` })));
    if (front) root.dataset.panelFront = front;
    else delete root.dataset.panelFront;
  }, [hostPages, front, lang, agents]);
  /** A host page's window: the built-in's own, the same component a browser's tab shows. */
  const hostPageBody = (p: HostPage): React.ReactNode => {
    const shown = front === p.id;
    const onClose = () => hostClose(p.id);
    switch (p.page) {
      case "settings":
        return settingsWindow(shown, onClose);
      case "terminal":
        return <Terminal open={shown} onClose={onClose} />;
      case "desktop":
        return <Desktop open={shown} onClose={onClose} />;
      case "inbox":
        return <Inbox open={shown} onClose={onClose} onSummary={setInbox} />;
      case "orders":
        return <Orders open={shown} onClose={onClose} focus={null} />;
      case "pages":
        return <Pages open={shown} onClose={onClose} />;
      case "develop":
        return <Develop open={shown} onClose={onClose} focus={null} />;
      case "shortcuts":
        return <Shortcuts open={shown} onClose={onClose} onOpenTasks={openTasks} />;
      case "store":
        return <Store open={shown} onClose={onClose} onChange={storeChanged} openUrl={appUrl} />;
      case "chat":
        return <Chat open={shown} agent={chatAgentOf(p)} agents={agents} apps={apps} onClose={onClose} onSwitch={(a) => hostChatSwitch(p, a)} session={loaded ? (pageSession(p.search) ?? undefined) : undefined} onTurnSettled={() => void reload()} />;
    }
  };
  const details = (key: string): React.ReactNode => {
    const e = parseKey(key);
    if (e?.kind === "builtin") {
      const b = e.id as Builtin;
      const text = builtinText(b);
      return (
        <>
          <p className="pop-title">
            {text.title}
            <span className="status">
              <i />
              {t("status.builtIn")}
            </span>
          </p>
          {b === "inbox" && inbox && <p className="pop-hint">{t("inbox.summary", { unread: inbox.unread, open: inbox.open })}</p>}
          {b === "store" && storeUpdates > 0 && <p className="pop-hint">{t("store.badge", { n: storeUpdates })}</p>}
          <p className="pop-body">{text.blurb}</p>
          {usageHint(key)}
        </>
      );
    }
    if (e?.kind === "app") {
      const p = apps.find((x) => x.id === e.id);
      if (!p) return null;
      const shown = localized(lang, p);
      const statusKey = p.service ? HEALTH[p.service.health] ?? STATUS[p.status] : STATUS[p.status];
      return (
        <>
          <p className="pop-title">
            {shown.title}
            <span className={`status ${p.service?.health ?? p.status}`}>
              <i />
              {statusKey ? t(statusKey) : p.status}
            </span>
          </p>
          {p.peer && <p className="pop-hint">{t(p.stale ? "common.onPeerStale" : "common.onPeer", { peer: p.peer })}</p>}
          {shown.description && <p className="pop-body">{shown.description}</p>}
          {usageHint(key)}
          {p.repo && (
            <p className="pop-entry">
              <a href={repoUrl(p.repo)} target="_blank" rel="noopener noreferrer">
                {t("apps.repo")}
              </a>
            </p>
          )}
        </>
      );
    }
    if (e?.kind === "agent") {
      const g = groupById(groups, e.id);
      const a = g?.primary;
      if (!a) return null;
      const shown = localized(lang, a);
      const machines = g!.machines.map((m) => `${m.peer ?? t("agents.thisMachine")}${m.stale ? ` (${t("chat.machineOffline")})` : ""}`);
      return (
        <>
          <p className="pop-title">
            {shown.title}
            <span className="status">
              <i />
              {a.app === "space" ? t("status.base") : (() => { const owner = apps.find((x) => x.name === a.app && (x.peer ?? null) === (a.peer ?? null)); return owner ? localized(lang, owner).title : a.app; })()}
            </span>
          </p>
          {machines.length > 1 ? <p className="pop-hint">{t("agents.onMachines", { machines: machines.join(lang === "zh" ? "、" : ", ") })}</p> : a.peer && <p className="pop-hint">{t("common.onPeer", { peer: a.peer })}</p>}
          {shown.description && <p className="pop-body">{shown.description}</p>}
          {usageHint(key)}
          <p className="pop-hint">{t("agents.clickToChat")}</p>
        </>
      );
    }
    return null;
  };

  // One screen: its tiles (apps, agents, the panel's own) in a grid, then its widget cards. A key
  // whose entry is gone (uninstalled, a peer that left) is skipped and stays in the layout.
  const builtinTile = (b: Builtin, key: string, onRemove: () => void, drag: DragProps) => {
    const open = b === "store" ? openStore : b === "orders" ? openOrders : b === "develop" ? openDevelop : b === "pages" ? openPages : b === "inbox" ? openInbox : b === "shortcuts" ? openShortcuts : b === "terminal" ? openTerminal : b === "desktop" ? openDesktop : openSettings;
    const text = builtinText(b);
    return (
      <Tile
        key={key}
        icon={builtins[b]}
        fallback={text.fallback}
        name={text.title}
        editing={editing}
        href={BUILTIN_PAGES ? pageHref(b) : undefined}
        onOpen={BUILTIN_PAGES ? undefined : open}
        onUse={() => recordOpen("builtin", b, "panel")}
        onRemove={onRemove}
        removeTitle={t("screens.unpin")}
        showPop={false}
        dragProps={drag}
        className="builtin"
        entry={key}
        badge={b === "inbox" && inbox ? { n: inbox.unread, title: t("inbox.badge", { n: inbox.unread }) } : b === "store" && storeUpdates ? { n: storeUpdates, title: t("store.badge", { n: storeUpdates }) } : b === "develop" && developWaiting ? { n: developWaiting, title: t("develop.badge", { n: developWaiting }) } : undefined}
      />
    );
  };
  const appTile = (p: AppInfo, key: string, onRemove: () => void, drag: DragProps) => (
    <Tile
      key={key}
      icon={p.icon}
      fallback="📦"
      name={localized(lang, p).title}
      href={p.url ? appLink(p.url) : undefined}
      onUse={p.url ? () => recordOpen("app", p.id, "panel") : undefined}
      editing={editing}
      onRemove={onRemove}
      removeTitle={t("screens.unpin")}
      showPop={false}
      dragProps={drag}
      stale={p.stale}
      entry={key}
    />
  );
  const agentTile = (a: AgentInfo, key: string, onRemove: () => void, drag: DragProps) => {
    const name = localized(lang, a).title;
    const ring = agentRing(mood, a);
    return (
      <Tile
        key={key}
        icon={a.avatar}
        fallback="🦾"
        name={name}
        editing={editing}
        onOpen={() => openAgent(a)}
        onRemove={onRemove}
        removeTitle={t("screens.unpin")}
        showPop={false}
        dragProps={drag}
        corner={a.app !== "space" && a.appIcon !== a.avatar ? a.appIcon : undefined}
        ring={ring && { state: ring, label: t(ring === "working" ? "tile.agentWorking" : "tile.agentWaiting", { name }) }}
        className="agent"
        entry={key}
      />
    );
  };
  const renderScreen = (s: Screen) => {
    const appOf = new Map(apps.map((a) => [a.id, a]));
    const agentOf = (id: string) => groupById(groups, id)?.primary;
    const widgetOf = new Map(widgets.map((w) => [w.id, w]));
    const exists = (key: string) => {
      const e = parseKey(key);
      if (!e) return false;
      if (e.kind === "app") return appOf.has(e.id);
      if (e.kind === "agent") return !!agentOf(e.id);
      if (e.kind === "widget") return widgetOf.has(e.id) && !prefs.noWidget;
      return (BUILTINS as readonly string[]).includes(e.id);
    };
    const tiles = s.items.filter((k) => exists(k) && !k.startsWith("widget:"));
    const cards = s.items.filter((k) => exists(k) && k.startsWith("widget:"));
    if (!tiles.length && !cards.length)
      return loaded ? (
        <div className="empty">
          <p>{s.items.length || s.id !== HOME || apps.length ? t("screens.empty") : t("apps.empty")}</p>
          <button className="btn2 primary" onClick={() => openLibrary(s.id, false, true)}>
            {t("screens.emptyAction")}
          </button>
        </div>
      ) : null;
    return (
      <>
        {tiles.length > 0 && (
          <div className={`launcher ${editing ? "editing" : ""}`}>
            {tiles.map((key, i) => {
              const e = parseKey(key)!;
              const remove = () => unpinEntry(key);
              const drag = dragProps("tiles", tiles, i);
              if (e.kind === "app") return appTile(appOf.get(e.id)!, key, remove, drag);
              if (e.kind === "agent") return agentTile(agentOf(e.id)!, key, remove, drag);
              return builtinTile(e.id as Builtin, key, remove, drag);
            })}
            {editing && (
              <button className="tile add" onClick={() => setAdding({ pinTo: s.id })}>
                <span className="tile-icon">＋</span>
                <span className="tile-name">{t("apps.add")}</span>
              </button>
            )}
          </div>
        )}
        {editing && (
          <div
            className={`dropzone${zoneHot ? " hot" : ""}`}
            onDragOver={(e) => {
              const d = dragRef.current;
              if (d?.kind !== "tiles") return;
              const over = d.group[d.index];
              // An app a connected Space shares is installed there; this Space cannot uninstall it.
              if (!over?.startsWith("app:") || appOf.get(parseKey(over)!.id)?.connection) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              d.over = d.index;
              setDragOver(null);
              setZoneHot(true);
            }}
            onDragLeave={() => setZoneHot(false)}
            onDrop={(e) => {
              e.preventDefault();
              setZoneHot(false);
              const d = dragRef.current;
              const key = d?.group[d.index];
              if (d?.kind === "tiles" && key?.startsWith("app:") && !appOf.get(parseKey(key)!.id)?.connection) {
                d.over = d.index;
                setUninstalling(appOf.get(parseKey(key)!.id) ?? null);
              }
            }}
          >
            <span className="dropzone-icon">🗑</span>
            <span>
              <b>{t("uninstall.action")}</b> · {t("uninstall.zoneHint")}
            </span>
          </div>
        )}
        {cards.length > 0 && (
          <WidgetArea
            cards={cards.map((key) => ({ key, w: widgetOf.get(parseKey(key)!.id)! }))}
            align={widgetAlign}
            editing={editing}
            theme={scheme}
            onRemove={unpinEntry}
            onUpdate={replaceWidget}
            onReorder={(from, to) => updateScreens((cur) => move(cur, s.id, cards, from, to))}
            apply={applyLayout}
            save={saveLayout}
          />
        )}
      </>
    );
  };

  /** An entry's title for the App usage window; a key whose entry is gone shows as itself. */
  const nameOf = (kind: UsageKind, key: string) => {
    if (kind === "builtin") return key === "store" ? t("store.title") : key === "orders" ? t("orders.title") : key === "develop" ? t("develop.title") : key === "pages" ? t("pages.title") : key === "inbox" ? t("inbox.title") : key === "shortcuts" ? t("sc.title") : key === "terminal" ? t("term.title") : key === "desktop" ? t("desk.title") : key === "settings" ? t("settings.title") : key;
    const found = kind === "app" ? apps.find((a) => a.id === key) : agents.find((a) => a.id === key);
    return found ? localized(lang, found).title : key;
  };

  const pickLang = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const next = e.target.value as Lang;
    saveLang(next);
    onLang(next);
  };

  // A Settings page steps back to its section (an app's tasks to the task list first).
  const settingsBack = () => (settingsPage === "tasks" && tasksApp ? setTasksApp(null) : setSettingsPage(null));
  /** The Settings window: over the launcher, the whole page in a browser's tab of its own, or a host's page (`shown` while in front). */
  const settingsWindow = (shown: boolean, onClose: () => void) => (
          <Window open={shown} onClose={onClose} keepMounted size="l" className="panel settings" title={t("settings.title")} onEscape={() => (settingsPage ? (settingsBack(), true) : false)}>
            <div className="setlayout">
              <SettingsNav sections={setSections} current={setSection} onPick={pickSection} t={t} groups={hostSets} />
              <div className="setbody" key={settingsPage ?? setSection}>
                {settingsPage ? <>
                  <BackRow label={settingsPage === "tasks" && tasksApp ? t("tasks.title") : t(SECTION_LABEL[ownSection])} onBack={settingsBack} />
                  {settingsPage === "usage" && <Usage />}
                  {settingsPage === "activity" && <Activity nameOf={nameOf} />}
                  {settingsPage === "appModels" && <AppModels selected={appModelsApp} onSelect={openAppModel} />}
                  {settingsPage === "tasks" && <Tasks open embedded onClose={close} selected={tasksApp} onSelect={setTasksApp} />}
                  {settingsPage === "events" && <Events />}
                </> : <>
                <h3 className="setpage-title">{hostShown ? hostShown.item.title : t(SECTION_LABEL[ownSection])}</h3>
                {hostShown && <HostSection key={setSection} section={setSection} asked={setSectionPicked} />}
                {setSection === "general" && (
                  <div className="setcard">
                    <label className="setrow">
                      {t("settings.hover")}
                      <input type="checkbox" role="switch" checked={!prefs.noPop} onChange={() => togglePref("noPop")} />
                    </label>
                    <label className="setrow">
                      {t("settings.pet")}
                      <input type="checkbox" role="switch" checked={!prefs.noPet} onChange={() => togglePref("noPet")} />
                    </label>
                    {!prefs.noPet && <PetField pet={pet} onPet={setPet} />}
                    <HostRows slot="general/pet" slots={hostRows} />
                    <label className="setrow">
                      {t("settings.widgets")}
                      <input type="checkbox" role="switch" checked={!prefs.noWidget} onChange={() => togglePref("noWidget")} />
                    </label>
                    {hiddenWidgets.length > 0 && (
                      <button className="setrow setlink" onClick={showHiddenWidgets}>
                        {t("settings.hiddenWidgets", { n: hiddenWidgets.length })}
                        <span>{t("settings.showAgain")}</span>
                      </button>
                    )}
                    <label className="setrow">
                      {t("settings.directOpen")}
                      <input type="checkbox" role="switch" checked={directOpen} onChange={() => { saveDirectOpen(!directOpen); setDirectOpen(!directOpen); }} />
                    </label>
                    <p className="setnote">{t("settings.directOpenHelp")}</p>
                    <label className="setrow">
                      {t("settings.language")}
                      <select className="setselect" value={lang} onChange={pickLang}>
                        {LANGS.map((l) => (
                          <option key={l.code} value={l.code}>
                            {l.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="setrow">
                      {t("settings.voiceLanguage")}
                      <select
                        className="setselect"
                        value={voiceLanguage}
                        onChange={(e) => {
                          const next = e.target.value as VoiceLanguageSetting;
                          saveVoiceLanguage(next);
                          setVoiceLanguage(next);
                        }}
                      >
                        <option value="">{t("settings.voiceLanguage.same")}</option>
                        <option value="auto">{t("settings.voiceLanguage.auto")}</option>
                        {VOICE_LANGUAGES.map((l) => (
                          <option key={l.code} value={l.code}>
                            {l.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <HostRows slot="general" slots={hostRows} />
                  </div>
                )}
                {setSection === "appearance" && (
                  <div className="setcard">
                    <ThemeSettings />
                  </div>
                )}
                {setSection === "models" && (
                  <>
                    <div className="setcard">
                      <ModelPreference onSaved={() => {
                        void getJson<{ agents: AgentInfo[] }>("/api/agents").then((d) => {
                          setAgents(d.agents);
                          setChatAgent((current) => d.agents.find((a) => a.id === current.id) ?? current);
                        }).catch(() => {});
                      }} />
                    </div>
                    <MachineClis onGateway={() => pickSection("gateway")} />
                    <AppModels selected={null} onSelect={openAppModel} />
                  </>
                )}
                {setSection === "gateway" && <GatewaySettings />}
                {setSection === "automation" && (
                  <div className="setcard">
                    <button className="setrow setlink" onClick={() => setSettingsPage("tasks")}>
                      {t("settings.tasks")}
                      <span>›</span>
                    </button>
                    <button className="setrow setlink" onClick={() => setSettingsPage("events")}>
                      {t("settings.events")}
                      <span>›</span>
                    </button>
                  </div>
                )}
                {setSection === "usage" && (
                  <div className="setcard">
                    <button className="setrow setlink" onClick={() => setSettingsPage("usage")}>
                      {t("settings.usage")}
                      <span>›</span>
                    </button>
                    <button className="setrow setlink" onClick={() => setSettingsPage("activity")}>
                      {t("settings.activity")}
                      <span>›</span>
                    </button>
                  </div>
                )}
                {setSection === "feedback" && <FeedbackSettings />}
                {setSection === "memory" && <MemorySettings />}
                {setSection === "status" && (
                  <div className="setcard">
                    <SettingsStatus />
                  </div>
                )}
                {setSection === "packages" && (
                  <div className="setcard">
                    <Packages onChange={reload} />
                  </div>
                )}
                {setSection === "account" && (
                  <div className="setcard">
                    <AccountSettings />
                  </div>
                )}
                </>}
              </div>
            </div>
          </Window>
  );

  // The pages of the row, without their frame: one at a time in a browser, all of them in a host's row (Pager.tsx).
  const libraryBody = () => (
    <>
      <h2>{t("screens.library")}</h2>
      <Library
        apps={apps}
        agents={shownAgents}
        widgets={widgets}
        builtins={builtins}
        builtinPages={BUILTIN_PAGES}
        screens={rows}
        screenName={screenName}
        target={libTarget}
        onTarget={setLibTarget}
        addMode={libAdd}
        onAddMode={setLibAdd}
        onPin={pinEntry}
        onUnpin={(key, screenId) => updateScreens((cur) => unpin(cur, screenId, key))}
        onOpen={openEntry}
        usage={usage}
        onGoTo={goToScreen}
        onAddLink={() => setAdding({ pinTo: null })}
        focusSignal={libFocus}
        inFront={pos === -1}
        theme={scheme}
        details={prefs.noPop ? undefined : details}
      />
    </>
  );
  const screenBody = (s: Screen) => (
    <>
      {/* No visible titles: a screen is the page itself, and the dock says which one it is. */}
      <h2 className="sr-only">{screenName(s)}</h2>
      {editing && (
        <div className="screen-tools">
          <button className="btn2 primary" onClick={() => setEditing(false)}>
            {t("screens.done")}
          </button>
          {s.id !== HOME && <ConfirmButton key={`${s.id}:${pos}`} className="btn2" label={t("screens.delete")} ask={t("screens.deleteConfirm")} onConfirm={() => deleteScreen(s.id)} />}
        </div>
      )}
      {s.id === HOME && !editing && <Omnibox entries={entries} onOpen={openEntry} onAsk={askAssistant} focusSignal={omniFocus} onOpenShortcuts={openShortcuts} onOpenTasks={openTasks} onAgentIntent={askSkillAgent} />}
      {s.id === HOME && !editing && <CatalogWelcome onOpen={showStore} />}
      {renderScreen(s)}
    </>
  );

  return (
    <DirectContext.Provider value={direct}>
      <Backdrop />
      {HOST_NAV ? (
        screens && (
          <Pager
            index={pos + 1}
            onIndex={(i) => go(i - 1)}
            locked={editing}
            pages={[null, ...rows].map((s, i) => ({
              key: s?.id ?? "library",
              body: () => (
                <>
                  <div className="page-edges">
                    <ScreenEdges pos={i - 1} names={rows.map(screenName)} onGo={go} onNew={newScreen} />
                  </div>
                  <div className={`shell${s ? "" : " wide"}`}>
                    <section className="screen">{s ? screenBody(s) : libraryBody()}</section>
                  </div>
                </>
              ),
            }))}
          />
        )
      ) : (
        <div className={`shell${pos === -1 ? " wide" : ""}`}>
          {/* A phone has no dock: its buttons head the page instead (ScreenNav.tsx). */}
          {screens && !IN_PHONE_APP && !pageShown && <PhoneNav pos={pos} names={rows.map(screenName)} onGo={go} onNew={newScreen} onSearch={searchLibrary} />}
          {pos === -1 ? (
            <section className={`screen ${dir}`} key="library">
              {libraryBody()}
            </section>
          ) : screen ? (
            <section className={`screen ${dir}`} key={screen.id}>
              {screenBody(screen)}
            </section>
          ) : null}
        </div>
      )}
      {screens && !IN_PHONE_APP && !pageShown && !HOST_NAV && <ScreenNav pos={pos} names={rows.map(screenName)} onGo={go} onNew={newScreen} onSearch={searchLibrary} />}
      {layoutUnsaved && (
        <Toast action={{ label: t("screens.retrySave"), onClick: retryLayout }}>{t("screens.notSaved")}</Toast>
      )}
      {!prefs.noPet && !pageShown && <Pet name={pet} />}
      {uninstalling && (
        <UninstallForm
          app={uninstalling}
          onClose={() => setUninstalling(null)}
          onDone={() => {
            setUninstalling(null);
            void reload();
          }}
        />
      )}
      {adding && (
        <AddForm
          onClose={() => setAdding(null)}
          onOpenStore={() => {
            setAdding(null);
            showStore();
          }}
          onSaved={(app) => {
            if (app && adding.pinTo) pinEntry(entryKey("app", app.id), adding.pinTo);
            setAdding(null);
            void reload();
          }}
          onCreated={(made) => {
            if (adding.pinTo) pinEntry(entryKey("app", made.app), adding.pinTo);
            setAdding(null);
            void reload();
            // The template is installed; the assistant now builds what was asked for (docs/app-studio.md).
            askAssistant(t("create.ask", { name: made.app, what: made.description }));
          }}
        />
      )}
      {settingsLinger && settingsWindow(panel === "settings", close)}
      {/* The built-in pages a host has tabs for (HOST_NAV): mounted while their tab exists, the one in front shown. */}
      {HOST_NAV && hostPages.map((p) => (
        <PageContext.Provider key={p.key} value={{ page: p.page, search: p.search }}>
          {hostPageBody(p)}
        </PageContext.Provider>
      ))}
      <Tasks open={panel === "tasks"} onClose={close} onBack={openSettings} />
      <Terminal open={panel === "terminal"} onClose={close} />
      {/* Mounted only while open: a screen session must not outlive the window. */}
      {desktopLinger && <Desktop open={panel === "desktop"} onClose={close} />}
      <Inbox open={panel === "inbox"} onClose={close} onSummary={setInbox} />
      <Orders open={panel === "orders"} onClose={close} focus={orderFocus} />
      {/* Mounted only while open: its frame loads W-Pages' page when it mounts. */}
      {pagesLinger && <Pages open={panel === "pages"} onClose={close} />}
      {/* Mounted only while open: it reads its projects and follows a turn while it shows. */}
      {developLinger && <Develop open={panel === "develop"} onClose={close} focus={developFocus} />}
      <Shortcuts open={panel === "shortcuts"} onClose={close} onOpenTasks={openTasks} />
      {/* Mounted only while open: it reads the catalog when it mounts. */}
      {storeLinger && <Store open={panel === "store"} onClose={close} onChange={storeChanged} openUrl={appUrl} />}
      <Chat open={panel === "chat"} agent={chatAgent} agents={agents} apps={apps} onClose={close} onSwitch={openChat} newTab={BUILTIN_PAGES && PAGE !== "chat"} session={pageSessionId ?? undefined} ask={ask} draft={draft} onTurnSettled={() => { void reload(); }} />
    </DirectContext.Provider>
  );
}
