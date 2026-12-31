/**
 * Pages of a Space shown inside the window: one
 * `WebContentsView` per tab, laid over the rectangle the window's page reports under its bar, and
 * the Space's own sign-in page the same way. Each view runs in its Space's session
 * (src/main/spaces.ts), sandboxed, with context isolation, no Node and no preload, so a page has no
 * bridge. Tabs stay alive per Space while another Space or the panel is shown.
 *
 * A Space with the new shell has its own page as the panel (`openShell`,
 * docs/electron-desktop.md#a-space-with-the-new-shell): one more view of the same kind, whose links and windows follow
 * a tab's rules with the panel's addresses as its own. A page of the shell opened in a tab of its own
 * (`shell` in `open`) is another of these.
 *
 * On an older Space a built-in's page (`/?page=settings`, a chat page) is a tab of another kind with no view at all
 * (`PageTab`): the panel's own document of that Space, already running in the window's page, shows
 * it (src/web/host-pages.ts, docs/electron-desktop.md#the-panels-own-pages). Selecting one only
 * takes the view in front away, as the Panel does; the main process tells the panel which page to
 * show, and the panel tells which ones are open (`setPages`).
 *
 * Where a link goes is core's `decideNavigation` (src/core/navigation.ts) over the tab's own origins (app-view.ts `tabOrigins`: the origin it was opened
 * at and the app's own origin the Space's package gateway redirected it to): the page stays in its
 * tab, a link the person clicks to another origin leaves it, to that app's tab when it is one of
 * the Space's apps (`openLink`) or else to the system browser; a redirect or script navigation stays, so an access layer's sign-in can complete. A page
 * whose process ends is loaded again after a wait (core's `crashReload`). Certificate errors are
 * never bypassed.
 */
import { type BrowserWindow, type HandlerDetails, type NativeImage, screen, type WebContents, WebContentsView, type WindowOpenHandlerResponse } from "electron";
import { crashReload } from "../core/navigation.ts";
import { origin, sameOrigin } from "../core/url.ts";
import { carrierAction } from "../shared/downloads.ts";
import { parseTint, readTintProbe, TINT_PROBE_SCRIPT, TINT_WATCH_SCRIPT, type TintFade } from "../shared/tint.ts";
import { isLocalPackage } from "../shared/open.ts";
import { isPanelAddress, isShellPage, SHELL_TAB, shellUrl } from "../shared/shell-page.ts";
import { blankProblem, browserUrl, decidePopup, failProblem, GESTURE_MS, type LoadProblem, type PageProbe, popupLogLine, popupSize, PROBE_SCRIPT, type Rect, redirectOrigin, responseProblem, tabNavigation, tabOrigins, viewKey, viewRect } from "../shared/app-view.ts";

/** How long after a load, and between, the tab looks at a page that may show nothing; how long a look waits for the page. */
const BLANK_LOOK_MS = 4000;
const BLANK_ANSWER_MS = 3000;
/**
 * How long a look at a page's colour waits for its answer; how long after an in-page navigation or a
 * change of theme it looks (the page restyles first). A change the page makes by itself is answered
 * at once by its watch (`watchTint`); these later looks only make sure of it.
 */
const TINT_ANSWER_MS = 1500;
const TINT_SETTLE_MS = 300;
import type { TabCommand } from "../shared/ipc.ts";
import type { Platform } from "../shared/platform.ts";
import type { TabView } from "../shared/state.ts";
import type { Leave, LeavePage } from "./leave.ts";
import { PageLoad } from "./page-load.ts";
import { panelScript } from "./panel-commands.ts";
import { type Followed, followShell, type FollowOptions } from "./shell-page.ts";
import type { SettingsView } from "./settings-view.ts";
import type { Space } from "./spaces.ts";

export const SIGNIN_TAB = "signin";

/** A window a tab's page opened; `free`: it closes without its page being asked (again). */
type Popup = { win: BrowserWindow; name: string; committed?: boolean; free?: boolean };

type Tab = {
  id: string;
  connId: string;
  title: string;
  icon?: string;
  home: string;
  /** A page of the new shell: the Space's panel (SHELL_TAB), or one in a tab of its own. */
  shell?: Followed;
  /** The origins of the Space's apps the shell has shown in frames: their windows open as an app tab's do. */
  framed: string[];
  /** Its own origins (app-view.ts `tabOrigins`): the one its address has, and the app's own one a redirect of the Space's gave it. */
  origins: string[];
  space: string;
  view: WebContentsView;
  loading: boolean;
  problem: LoadProblem | null;
  crashes: number[];
  /** Loads finished so far: a look at a blank page belongs to one load. */
  loads?: number;
  /** Its loads of a paired Space's pages, which are begun again when nothing comes (page-load.ts). */
  steady?: PageLoad;
  /** Windows its pages opened on the app's own origin (`decidePopup`), with their names, and whether each has shown a page yet. */
  popups: Popup[];
  /** Its page objected to being left and the person let it go: a load begun again (page-load.ts) does not ask again. */
  left?: boolean;
  /** When it was opened: the bar lists app and page tabs in that order. */
  order: number;
  /** Its view has shown a page (a main-frame navigation committed): a first load that became a download did not. */
  committed?: boolean;
  /** The page is in HTML fullscreen: its view covers the whole window, bar included. */
  fullscreen?: boolean;
  /**
   * Its page's colours for the bar (src/shared/tint.ts): the `theme-color` meta (Electron's event, or
   * the look), the page's own background (the look), and the one the bar takes (`meta`, else `page`).
   * `docs` counts the documents shown, so a look answered for one gone is dropped; `looks` orders them.
   * `watching` is the document whose watch for a change of colours (`watchTint`) is armed or answering;
   * `fade` how the page is fading to `page` (the bar fades with it); `settle` the later looks after a change.
   */
  meta?: string | null;
  page?: string | null;
  tint?: string;
  fade?: TintFade;
  settle?: ReturnType<typeof setTimeout>[];
  docs?: number;
  looks?: number;
  watching?: number;
};

/** A built-in's page as a tab: drawn by the panel's own document, so no view; `url` is its address on the Space (Open in Browser). */
export type PageTab = { id: string; connId: string; title: string; icon?: string; url: string; order: number };

/** Inputs that count as the person's gesture for a new window. */
const GESTURE_INPUTS = new Set(["mouseDown", "mouseUp", "keyDown", "rawKeyDown", "char", "gestureTap", "touchStart", "touchEnd"]);

export type ViewsOptions = {
  platform: Platform;
  phone: () => boolean;
  /** The screen the pages are told of, for a phone that is not there (`--phone --size`). */
  screenSize?: Pick<Rect, "width" | "height"> | undefined;
  devTools: boolean;
  /** A screenshot run: the window is hidden, the views must keep drawing. */
  quiet: boolean;
  background: () => string;
  log: (line: string) => void;
  /** "Leave without saving?" */
  leave: Leave<BrowserWindow>;
  /** A link leaving a page: an app's tab, or the system browser. */
  openLink: (connId: string, url: string) => void;
  /**
   * An address of the Space's own panel page (`/`, `/?page=settings`, `/#order=12`, `/#inbox`), asked for by a
   * page of a tab on the Space's origin (a package app, another page of the Space): the one rule takes
   * it (a built-in's tab, or the client's panel) and answers true, so the Space's own panel page never
   * loads in the tab or a window of its own.
   */
  panelLink?: (connId: string, url: string) => boolean;
  openExternal: (url: string) => void;
  /** The client's settings, laid over a shell in front that has a place for them. */
  settings: SettingsView;
  /** A page of the shell asked for in a tab of its own (a link opened that way), and the client's settings by their link. */
  shellTab: (connId: string, url: string) => void;
  clientLink: (url: string) => void;
  /** The shell's page answered, with that status, on the Space's origin. */
  onShellPage: (connId: string, status: number) => void;
  shellWants: FollowOptions["wants"];
  /** The window's top as the Space's shell is to draw it; null while the bar stays. */
  shellWindow: (connId: string) => ReturnType<FollowOptions["window"]>;
  shellMic: FollowOptions["mic"];
  /** The client's next version, for every page of a shell. */
  shellUpdate: FollowOptions["update"];
  shellFrames: (connId: string) => ReturnType<FollowOptions["frames"]>;
  /** A page of the Space's session was shown, with its status. */
  onPage: (connId: string, tab: string, url: string, status: number) => void;
  shellSaid: (connId: string, ...said: Parameters<FollowOptions["said"]>) => void;
  /** An address of the Space or one of its apps: a frame there gets what the app's own tab would. */
  ofSpace: (connId: string, url: string) => boolean;
  /** A page tab's ✕ or Reload in the bar: the panel's document closes that page, or mounts it afresh (src/main/index.ts). */
  onPageCommand?: (connId: string, id: string, c: "close" | "reload") => void;
  onChange: () => void;
  /** The sign-in view reached the Space's own origin again. */
  onSignInPage?: (connId: string) => void;
  /** A tab opened only to carry a download was closed (`dropCarrier`): the window goes back to what it showed before. */
  onCarrierClosed?: (connId: string, id: string) => void;
  /**
   * The view in front is about to leave and show the window's page under it (the panel, a tab's
   * card): resolves once that page has drawn what it will show (src/main/index.ts `revealPanel`), so
   * the view is taken off over a painted page, never over a blank one. `covering` is false by then.
   */
  reveal?: () => Promise<void>;
};

/** The name a page of the shell gives itself, "" while it has none. */
function ownTitle(wc: WebContents): string {
  const own = wc.getTitle().replace(/ · ai-space$/, "");
  return own === "ai-space" || /^https?:/.test(own) ? "" : own;
}

export class Views {
  private readonly tabs = new Map<string, Tab[]>();
  /** Each Space's built-in pages as tabs (no view: the panel's document shows them). */
  private readonly pageTabs = new Map<string, PageTab[]>();
  /** The page tab in front (the panel's frame shows it); null when a view's tab or the panel is. */
  private activePage: PageTab | null = null;
  private order = 0;
  private signins = new Map<string, Tab>();
  /** Each Space's own page, the new shell, as its panel. */
  private readonly shells = new Map<string, Tab>();
  private win: BrowserWindow | null = null;
  private active: Tab | null = null;
  /** The view in front, on the window at its place; null when the window's page shows (the panel, a card, a tab's picture). */
  private attached: WebContentsView | null = null;
  /** Every view on the window: the one in front, and one being readied off its edge. */
  private onWindow = new Set<WebContentsView>();
  /** Closed tabs whose view stays in front until what replaces it has drawn. */
  private retired: Tab[] = [];
  /** The view in front is leaving: the window's page under it is being drawn (`reveal`). */
  private leaving = false;
  /** Waiting for the window to settle on what layout wants (`thaw`). */
  private waiters: (() => void)[] = [];
  private rect: Rect | null = null;

  constructor(private readonly o: ViewsOptions) {}

  /** The windows open for a tab's pages (a driven flow checks them). */
  popupsOf(connId: string, id: string): BrowserWindow[] {
    return (this.tab(connId, id)?.popups ?? []).map((p) => p.win).filter((w) => !w.isDestroyed());
  }

  attach(win: BrowserWindow): void {
    this.win = win;
    win.on("resize", () => this.layout());
    win.on("focus", () => setTimeout(() => this.focusShell(), 0));
    win.on("closed", () => {
      this.win = null;
      this.attached = null;
      this.onWindow.clear();
    });
  }

  private *all(): Iterable<Tab> {
    for (const list of this.tabs.values()) yield* list;
    yield* this.shells.values();
  }

  /** The Space's shell as the bar and the window's page need it; undefined before it was opened. */
  shellView(connId: string | undefined): TabView | undefined {
    const t = connId ? this.shells.get(connId.toLowerCase()) : undefined;
    return t && this.viewOf(t);
  }

  /** The shell's page of a Space once it stands there (not another site's sign-in, not the classic panel), for a script. */
  shellPage(connId: string): WebContents | undefined {
    const t = this.shells.get(connId.toLowerCase());
    if (!t || !this.alive(t) || t.problem || !t.committed) return undefined;
    const wc = t.view.webContents;
    return isShellPage(wc.getURL(), t.space) ? wc : undefined;
  }

  /**
   * The Space's own page is there, made the first time, at a fragment when one is given
   * (`page=inbox`, `/app/notes`): told in place where the shell stands, loaded where it does not (its
   * load failed, the classic panel is there, a sign-in is on the way).
   */
  openShell(space: Space, hash?: string | null): void {
    const key = space.conn.id.toLowerCase();
    const tab = this.shells.get(key);
    if (!tab || !this.alive(tab)) {
      this.shells.set(key, this.create(space, { id: SHELL_TAB, title: space.conn.name, url: shellUrl(space.conn.url, hash), shell: true }));
      return;
    }
    if (!hash) return;
    const wc = this.shellPage(key);
    // As a press on the page: Back passes over places a page went to without one.
    if (wc) return void wc.executeJavaScript(panelScript({ hash }, this.o.platform), true).catch((e) => this.o.log(`shell: ${(e as Error).message}`));
    tab.problem = null;
    this.load(tab, shellUrl(space.conn.url, hash));
  }

  /** The Space has no shell any more, or is gone. */
  closeShell(connId: string): void {
    const tab = this.shells.get(connId.toLowerCase());
    if (!tab) return;
    this.shells.delete(connId.toLowerCase());
    if (this.active === tab) this.active = null;
    this.destroy(tab);
    this.layout();
    this.o.onChange();
  }

  /** The client's mode, language or pet changed: every page of a shell takes them. */
  shellTake(): void {
    for (const t of this.all()) t.shell?.take();
  }

  /** The window's top changed, for the shell in front. */
  shellTop(): void {
    for (const t of this.shells.values()) t.shell?.top();
  }

  /** The system's word on the microphone changed: each shell's page has it again. */
  shellMic(): void {
    for (const t of this.shells.values()) t.shell?.mic();
  }

  /** The client's next version waits, or a restart was asked about: every shell shows it. */
  shellTold(): void {
    for (const t of this.all()) t.shell?.told();
  }

  /** What the client does for the apps in the shell's frames changed. */
  shellFrames(connId: string): void {
    for (const t of this.all()) if (t.connId.toLowerCase() === connId.toLowerCase()) t.shell?.frames();
  }

  /** The page of a shell with this id, while it stands there: the only one whose frames the client signs in. */
  shellById(connId: string, id: number | undefined): WebContents | undefined {
    for (const t of id === undefined ? [] : this.all()) {
      if (!t.shell || t.connId.toLowerCase() !== connId.toLowerCase() || !this.alive(t) || t.view.webContents.id !== id) continue;
      return isShellPage(t.view.webContents.getURL(), t.space) ? t.view.webContents : undefined;
    }
    return undefined;
  }

  /** How large the Space's shell is drawn. */
  shellZoom(connId: string): number {
    return this.shellPage(connId)?.getZoomFactor() ?? 1;
  }

  list(connId: string | undefined): TabView[] {
    if (!connId) return [];
    const key = connId.toLowerCase();
    const all: (TabView & { order: number })[] = [
      ...(this.tabs.get(key) ?? []).map((t) => ({ ...this.viewOf(t), order: t.order })),
      ...(this.pageTabs.get(key) ?? []).map((p) => ({ id: p.id, title: p.title, ...(p.icon ? { icon: p.icon } : {}), url: p.url, loading: false, canGoBack: false, canGoForward: false, problem: null, page: true, order: p.order })),
    ];
    return all.sort((a, b) => a.order - b.order).map(({ order: _, ...v }) => v);
  }

  private viewOf(t: Tab): TabView {
    const h = this.alive(t) ? t.view.webContents.navigationHistory : undefined;
    const at = this.alive(t) ? t.view.webContents.getURL() || t.home : t.home;
    // A page of the shell names itself (src/web/shell/Shell.tsx: "<title> · ai-space").
    const own = t.shell && t.id !== SHELL_TAB && this.alive(t) ? ownTitle(t.view.webContents) : "";
    return { id: t.id, title: own || t.title, ...(t.icon ? { icon: t.icon } : {}), url: at, loading: t.loading, canGoBack: !!h?.canGoBack(), canGoForward: !!h?.canGoForward(), problem: t.problem, ...(t.tint ? { tint: t.tint } : {}), ...(t.tint && t.fade ? { tintFade: t.fade } : {}) };
  }

  /** A Space's page tab by id. */
  page(connId: string, id: string): PageTab | undefined {
    return this.pageTabs.get(connId.toLowerCase())?.find((p) => p.id === id);
  }

  /**
   * A built-in's page as a tab, added (last) or its name, icon and address kept current, and shown:
   * the view in front leaves, as it does for the panel; the panel's document shows the page.
   */
  openPage(p: Omit<PageTab, "order">): void {
    const key = p.connId.toLowerCase();
    const list = this.pageTabs.get(key) ?? [];
    const cur = list.find((x) => x.id === p.id);
    const tab: PageTab = cur ? Object.assign(cur, { title: p.title || cur.title, url: p.url || cur.url, ...(p.icon ? { icon: p.icon } : {}) }) : { ...p, order: ++this.order };
    if (!cur) this.pageTabs.set(key, [...list, tab]);
    this.showPage(tab);
  }

  /**
   * The pages the panel's document says are open (src/web/host-pages.ts): one it closed itself (its
   * ✕) leaves the bar, one it opened itself (a tile) joins it; `make` gives a new one its name, icon
   * and address. Answers whether the list changed.
   */
  setPages(connId: string, open: { id: string }[], make: (id: string) => Omit<PageTab, "order" | "connId" | "id">): boolean {
    const key = connId.toLowerCase();
    const list = this.pageTabs.get(key) ?? [];
    const next = [...list.filter((p) => open.some((o) => o.id === p.id)), ...open.filter((o) => !list.some((p) => p.id === o.id)).map((o) => ({ ...make(o.id), id: o.id, connId, order: ++this.order }))];
    for (const p of next) Object.assign(p, { ...make(p.id), order: p.order });
    const changed = next.length !== list.length || next.some((p, i) => p !== list[i]);
    this.pageTabs.set(key, next);
    if (this.activePage && !next.includes(this.activePage) && this.activePage.connId.toLowerCase() === key) this.activePage = null;
    this.o.onChange();
    return changed;
  }

  /** A tab's own origins, by its page or a window it opened (the microphone's rule, src/main/spaces.ts). */
  originsOf(wc: { id: number }): string[] | undefined {
    for (const t of [...this.all(), ...this.signins.values()]) {
      if (this.alive(t) && t.view.webContents.id === wc.id) return [...this.ownOrigins(t), ...this.localPackages(t)];
      if (t.popups.some((p) => !p.win.isDestroyed() && p.win.webContents.id === wc.id)) return this.ownOrigins(t);
    }
    return undefined;
  }

  /** The packages of a Space on this computer that the shell shows: frames of the shell's own page, which no app can add to. */
  private localPackages(t: Tab): string[] {
    return t.shell && isPanelAddress(t.view.webContents.getURL(), t.space) ? t.view.webContents.mainFrame.frames.filter((f) => isLocalPackage(f.url, t.space)).map((f) => new URL(f.url).origin) : [];
  }

  /** `originsOf` by the tab: the shell's are the Space's and those of the Space's apps it shows in frames. */
  private ownOrigins(t: Tab): string[] {
    if (!t.shell) return t.origins;
    if (this.alive(t) && isPanelAddress(t.view.webContents.getURL(), t.space))
      for (const f of t.view.webContents.mainFrame.frames) {
        const o = origin(f.url);
        if (o && !t.origins.includes(o) && !t.framed.includes(o) && this.o.ofSpace(t.connId, f.url)) t.framed.push(o);
      }
    return [...t.origins, ...t.framed];
  }

  /**
   * A download came from this page (a Space session's `will-download`): when it is a tab, or a window
   * of a tab, that never showed a page, it was opened only to carry the download (a `target=_blank`
   * link, `window.open`, or a Space's address leaving a page that turned out to be a file) and is
   * closed, as a browser closes such a tab (src/shared/downloads.ts `carrierAction`). Any page that
   * showed something stays. Returns what was closed.
   */
  dropCarrier(wc: { id: number } | null | undefined): "tab" | "window" | null {
    if (!wc) return null;
    for (const list of [...this.tabs.values(), [...this.shells.values()]])
      for (const t of list) {
        if (this.alive(t) && t.view.webContents.id === wc.id) {
          // It came, as a file: not asked for again.
          t.steady?.over();
          if (t.id === SHELL_TAB) return null;
          if (carrierAction({ kind: "tab", committed: !!t.committed }) !== "close-tab") return null;
          this.o.log(`view: ${t.id} carried a download only; closed`);
          setTimeout(() => {
            this.close(t.connId, t.id);
            this.o.onCarrierClosed?.(t.connId, t.id);
          }, 0);
          return "tab";
        }
        const p = t.popups.find((x) => !x.win.isDestroyed() && x.win.webContents.id === wc.id);
        if (p) {
          if (carrierAction({ kind: "window", committed: !!p.committed }) !== "close-window") return null;
          this.o.log(`view: ${t.id} a window carried a download only; closed`);
          setTimeout(() => this.closeWindow(p), 0);
          return "window";
        }
      }
    return null;
  }

  tab(connId: string, id: string): Tab | undefined {
    if (id === SIGNIN_TAB) return this.signins.get(connId.toLowerCase());
    if (id === SHELL_TAB) return this.shells.get(connId.toLowerCase());
    return this.tabs.get(connId.toLowerCase())?.find((t) => t.id === id);
  }

  /** Opens a page as a tab (or loads it in the tab already open for it) and shows it. */
  open(space: Space, t: { id: string; title: string; icon?: string; url: string; shell?: boolean }): void {
    const key = space.conn.id.toLowerCase();
    let tab = this.tab(key, t.id);
    if (tab && this.alive(tab)) {
      if (tab.view.webContents.getURL() !== t.url) this.load(tab, t.url);
      if (t.icon && !tab.icon) tab.icon = t.icon;
    } else {
      tab = this.create(space, t);
      this.tabs.set(key, [...(this.tabs.get(key) ?? []).filter((x) => x.id !== t.id), tab]);
    }
    this.show(tab);
  }

  /** The Space's own panel page in a view of its session, for the sign-in an access layer asks for. */
  signIn(space: Space): void {
    const key = space.conn.id.toLowerCase();
    let tab = this.signins.get(key);
    if (!tab || !this.alive(tab)) {
      tab = this.create(space, { id: SIGNIN_TAB, title: space.conn.name, url: space.conn.url });
      this.signins.set(key, tab);
    } else void tab.view.webContents.loadURL(space.conn.url).catch(() => {});
    this.show(tab);
  }

  endSignIn(connId: string): void {
    const tab = this.signins.get(connId.toLowerCase());
    if (!tab) return;
    this.signins.delete(connId.toLowerCase());
    this.destroy(tab);
  }

  /** Shows a tab by id (SIGNIN_TAB for the sign-in view), or nothing (the panel is shown). */
  select(connId: string | undefined, id: string | null): void {
    const page = connId && id ? this.page(connId, id) : undefined;
    if (page) return this.showPage(page);
    const tab = connId && id ? this.tab(connId, id) : undefined;
    this.show(tab ?? null);
  }

  get shown(): { connId: string; id: string } | null {
    const t = this.active ?? this.activePage;
    return t ? { connId: t.connId, id: t.id } : null;
  }

  /** What is in front is a picture of the window's page's, under a card or the phone's sheet. */
  get pictured(): boolean {
    return this.frozen;
  }

  /** A page tab in front: no view, so the one in front leaves (over the panel's frame, as for the Panel). */
  private showPage(p: PageTab): void {
    this.active = null;
    this.activePage = p;
    this.layout();
    this.o.onChange();
  }

  /** The page whose view is in front: a tab's or the shell's. */
  frontPage(): WebContents | undefined {
    return this.active && this.attached === this.active.view && this.alive(this.active) ? this.active.view.webContents : undefined;
  }

  /** A window a page opened. */
  isPageWindow(w: BrowserWindow): boolean {
    for (const t of this.all()) if (t.popups.some((p) => p.win === w)) return true;
    return false;
  }

  /** The tab whose view is on screen, in front or leaving (state.ts `onScreen`). */
  get onScreen(): string | null {
    if (!this.attached) return null;
    for (const t of this.all()) if (t.view === this.attached) return t.id;
    return null;
  }

  /** A tab's view is in front, over the window's page (the panel under it may be hidden then). */
  get covering(): boolean {
    return !!this.attached && !this.leaving;
  }

  private show(tab: Tab | null): void {
    this.active = tab;
    this.activePage = null;
    this.layout();
    this.o.onChange();
    if (tab) void this.lookTint(tab);
    this.focusShell();
  }

  /** The shell in front has the keyboard, as the panel's frame had: its own keys work without a click first. */
  focusShell(): void {
    const t = this.active;
    if (t?.id === SHELL_TAB && this.attached === t.view && this.alive(t) && !this.o.quiet && this.win?.isFocused() && !this.o.settings.focus()) t.view.webContents.focus();
  }

  setBounds(rect: Rect | null): void {
    const z = this.win && !this.win.isDestroyed() ? this.win.webContents.getZoomFactor() : 1;
    this.rect = rect && z !== 1 ? { x: rect.x * z, y: rect.y * z, width: rect.width * z, height: rect.height * z } : rect;
    this.layout();
  }

  /** The person closes a tab: false when a page of it, or of a window it opened, objects and they stay. The tab is in the bar until then. */
  async leave(connId: string, id: string): Promise<boolean> {
    const tab = this.tab(connId, id);
    if (tab && !(await this.o.leave.may(tab, () => this.pagesOf(tab), () => this.win))) return false;
    // Opened afresh meanwhile: that one was not asked.
    if (this.tab(connId, id) === tab) this.close(connId, id);
    return true;
  }

  /** The pages of every Space that a quit would end. */
  pages(): LeavePage[] {
    return [...this.all()].flatMap((t) => this.pagesOf(t));
  }

  /** The client quits, its pages having been asked: none is asked again. */
  letGo(): void {
    this.gone = true;
  }

  private gone = false;

  /** A tab's page and those of its windows; one that hangs, crashed or never came has no frame to ask. */
  private pagesOf(t: Tab): LeavePage[] {
    const page = (name: string, wc: WebContents): LeavePage => ({ name, frames: () => (wc.isDestroyed() || wc.isCrashed() ? [] : wc.mainFrame.framesInSubtree) });
    return [
      ...(this.alive(t) && t.committed && t.problem !== "hung" && t.problem !== "crashed" ? [page(this.nameOf(t), t.view.webContents)] : []),
      ...t.popups.filter((p) => !p.win.isDestroyed()).map((p) => page(p.win.getTitle() || t.title, p.win.webContents)),
    ];
  }

  /** A tab as the person knows it: the shell by what it shows. */
  private nameOf(t: Tab): string {
    return (t.shell && this.alive(t) && ownTitle(t.view.webContents)) || t.title;
  }

  /** Closes a tab without asking its page: the client's own doing (a Space signed out or removed, a tab that only carried a download), or asked already (`leave`). */
  close(connId: string, id: string): void {
    const key = connId.toLowerCase();
    const pages = this.pageTabs.get(key) ?? [];
    const page = pages.find((p) => p.id === id);
    if (page) {
      this.pageTabs.set(key, pages.filter((p) => p !== page));
      if (this.activePage === page) this.activePage = null;
      this.o.onPageCommand?.(connId, id, "close");
      this.o.onChange();
      return;
    }
    const list = this.tabs.get(key) ?? [];
    const tab = list.find((t) => t.id === id);
    if (!tab) return;
    this.tabs.set(key, list.filter((t) => t !== tab));
    if (this.active === tab) this.active = null;
    this.destroy(tab);
    this.layout();
    this.o.onChange();
  }

  private closeAll(connId: string): void {
    for (const t of this.list(connId)) this.close(connId, t.id);
  }

  /** A Space removed or moved: its tabs and sign-in view go. */
  forget(connId: string): void {
    this.closeAll(connId);
    this.endSignIn(connId);
    this.closeShell(connId);
    this.tabs.delete(connId.toLowerCase());
    this.pageTabs.delete(connId.toLowerCase());
  }

  command(connId: string, id: string, c: Exclude<TabCommand, "close">): void {
    const page = this.page(connId, id);
    if (page) {
      // Back and Forward are off (the page keeps one entry); Reload mounts that page afresh; the browser gets its address on the Space.
      if (c === "reload") this.o.onPageCommand?.(connId, id, "reload");
      if (c === "browser" && page.url) this.o.openExternal(page.url);
      return;
    }
    const tab = this.tab(connId, id);
    if (!tab || !this.alive(tab)) return;
    const wc = tab.view.webContents;
    if (c === "back" && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
    else if (c === "forward" && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
    else if (c === "reload") {
      if (tab.problem) {
        tab.problem = null;
        this.layout();
        // Turned away to `/pair`: its own address, not that one.
        const at = wc.getURL();
        this.load(tab, at && responseProblem(at, 200, tab.space) !== "unpaired" ? at : tab.home);
      } else if (tab.steady) tab.steady.start(wc.getURL() || tab.home, () => wc.reload());
      else wc.reload();
    } else if (c === "browser") this.o.openExternal(browserUrl(wc.getURL() || undefined, tab.home));
    this.o.onChange();
  }

  /** The shown view's picture and where it sits, for a screenshot (the window's own capture leaves it out). */
  async capture(): Promise<{ image: NativeImage; rect: Rect } | null> {
    const tab = this.active;
    if (!tab || this.attached !== tab.view || !this.alive(tab)) return null;
    return { image: await this.picture(tab), rect: tab.view.getBounds() };
  }

  /** The page of the tab in front as it is seen, with the client's settings where they stand over it. */
  private async picture(tab: Tab): Promise<NativeImage> {
    const own = await tab.view.webContents.capturePage();
    return tab.id === SHELL_TAB && this.win ? this.o.settings.picture(own, screen.getDisplayMatching(this.win.getBounds()).scaleFactor) : own;
  }

  retheme(): void {
    for (const t of this.all()) {
      if (!this.alive(t)) continue;
      t.view.setBackgroundColor(this.o.background());
      // A page that follows prefers-color-scheme changes colour now: looked at once it has restyled, and again in case it fades.
      setTimeout(() => void this.lookTint(t), TINT_SETTLE_MS);
      setTimeout(() => void this.lookTint(t), TINT_SETTLE_MS * 4);
    }
  }

  /**
   * The colour the bar takes for a tab (src/shared/tint.ts, docs/electron-desktop.md#the-bar-follows-the-app):
   * its page's `theme-color`, else its background, with the page's fade when the background is fading
   * to it; the window is told only when either changes. Answers whether the colour changed.
   */
  private setTint(tab: Tab, part: { meta?: string | null; page?: string | null; fade?: TintFade | null }): boolean {
    if ("meta" in part) tab.meta = part.meta;
    if ("page" in part) tab.page = part.page;
    const next = tab.meta ?? tab.page ?? undefined;
    const fade = next && !tab.meta && part.fade ? part.fade : undefined;
    const moved = next !== tab.tint;
    if (!moved && fade?.ms === tab.fade?.ms && fade?.ease === tab.fade?.ease) return false;
    tab.tint = next;
    tab.fade = fade;
    this.o.onChange();
    return moved;
  }

  /** A look at a tab's page for its colours (`TINT_PROBE_SCRIPT`): cheap, never throws, an answer for a document gone or an older look dropped. */
  private async lookTint(tab: Tab): Promise<void> {
    if (tab.id === SIGNIN_TAB || tab.shell || !this.alive(tab)) return;
    const doc = tab.docs ?? 0;
    const seq = (tab.looks = (tab.looks ?? 0) + 1);
    let answer: unknown = null;
    try {
      answer = await Promise.race([tab.view.webContents.executeJavaScript(TINT_PROBE_SCRIPT).catch(() => null), new Promise((r) => setTimeout(() => r(null), TINT_ANSWER_MS))]);
    } catch {
      return;
    }
    if (!Array.isArray(answer) || !this.alive(tab) || (tab.docs ?? 0) !== doc || tab.looks !== seq) return;
    this.setTint(tab, readTintProbe(answer));
  }

  /**
   * Waits for the tab's page to change its colours by itself, with no navigation (`TINT_WATCH_SCRIPT`:
   * an app's own light/dark switch). The watch answers with a look the page took in the frame that
   * shows the change, and the bar takes it at once, so it turns with the page; two later looks
   * (`TINT_SETTLE_MS` and four times that) make sure of the colour in case the page goes on
   * restyling. Then it waits again: at once when the colour changed (a second click on the page's
   * switch is followed as fast), else `TINT_SETTLE_MS` later, so a page that mutates its root without
   * pause, its colour the same, costs one look in that time, never a hot loop. One watch per tab and
   * document; an answer for a document gone is dropped (the next document's `dom-ready` arms its
   * own), and a watch that fails is not retried until then.
   */
  private watchTint(tab: Tab): void {
    if (tab.id === SIGNIN_TAB || tab.shell || !this.alive(tab)) return;
    const doc = tab.docs ?? 0;
    if (tab.watching === doc) return;
    tab.watching = doc;
    const here = () => this.alive(tab) && (tab.docs ?? 0) === doc;
    const same = () => here() && tab.watching === doc;
    tab.view.webContents.executeJavaScript(TINT_WATCH_SCRIPT).then(
      (answer) => {
        if (!same()) return;
        tab.watching = undefined;
        if (!Array.isArray(answer)) return;
        // Newer than any look still on its way: that one is dropped.
        tab.looks = (tab.looks ?? 0) + 1;
        const moved = this.setTint(tab, readTintProbe(answer));
        for (const t of tab.settle ?? []) clearTimeout(t);
        tab.settle = [TINT_SETTLE_MS, TINT_SETTLE_MS * 4].map((ms) => setTimeout(() => void (here() && this.lookTint(tab)), ms));
        if (moved) this.watchTint(tab);
        else setTimeout(() => void (here() && this.watchTint(tab)), TINT_SETTLE_MS);
      },
      () => {
        if (same()) tab.watching = undefined;
      },
    );
  }

  /**
   * The new windows of a page of a tab (the tab's own, or a window it opened): the decision, then
   * the window opened by Chromium itself (`allow`), so `window.opener`, `postMessage` and
   * BroadcastChannel work between them, on the tab's session with a tab's hardening, the same
   * rules again for its own links and windows, and closed with the tab.
   */
  private windowsOf(space: Space, tab: Tab, wc: WebContents): void {
    let input = 0;
    wc.on("input-event", (_e, i) => {
      if (GESTURE_INPUTS.has(i.type)) input = Date.now();
    });
    const leave = (url: string) => (/^https?:/i.test(url) ? this.o.openLink(space.conn.id, url) : this.o.openExternal(url));
    wc.setWindowOpenHandler((d: HandlerDetails): WindowOpenHandlerResponse => {
      if (tab.shell && Date.now() - input < GESTURE_MS && sameOrigin(d.url, space.conn.url)) {
        this.fromShell(space, d.url, leave);
        return { action: "deny" };
      }
      // The panel's own page (a built-in's `/?page=settings` from a page on the Space's origin): the panel.
      if (Date.now() - input < GESTURE_MS && this.o.panelLink?.(space.conn.id, d.url)) return { action: "deny" };
      tab.popups = tab.popups.filter((p) => !p.win.isDestroyed());
      const name = d.frameName && !/^_(blank|self|parent|top)$/i.test(d.frameName) ? d.frameName : "";
      const same = name ? tab.popups.find((p) => p.name === name) : undefined;
      const ask = { url: d.url, from: wc.getURL() || tab.home, origins: this.ownOrigins(tab), gesture: Date.now() - input < GESTURE_MS, open: tab.popups.length, named: !!same };
      const decision = decidePopup(ask);
      this.o.log(`view: ${tab.id} ${popupLogLine(ask, decision)}`);
      if (decision === "external") leave(d.url);
      if (decision === "reuse" && same) {
        if (d.url && !/^about:blank/i.test(d.url)) void same.win.loadURL(d.url).catch(() => {});
        // A test run's windows stay hidden.
        if (!this.o.quiet) {
          same.win.show();
          same.win.focus();
        }
      }
      if (decision !== "window") return { action: "deny" };
      return {
        action: "allow",
        outlivesOpener: false,
        overrideBrowserWindowOptions: {
          ...popupSize(d.features),
          title: tab.title,
          show: !this.o.quiet,
          autoHideMenuBar: true,
          backgroundColor: this.o.background(),
          webPreferences: {
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            nodeIntegrationInSubFrames: false,
            webSecurity: true,
            allowRunningInsecureContent: false,
            webviewTag: false,
            spellcheck: false,
            navigateOnDragDrop: false,
            safeDialogs: true,
            scrollBounce: true,
            backgroundThrottling: !this.o.quiet,
            devTools: this.o.devTools,
          },
        },
      };
    });
    wc.on("did-create-window", (child, d) => {
      const name = d.frameName && !/^_(blank|self|parent|top)$/i.test(d.frameName) ? d.frameName : "";
      const entry: Popup = { win: child, name };
      tab.popups.push(entry);
      child.on("closed", () => {
        tab.popups = tab.popups.filter((p) => p.win !== child);
      });
      const cwc = child.webContents;
      child.on("close", (e) => {
        if (this.gone || entry.free) return;
        e.preventDefault();
        void this.o.leave.may(entry, () => this.pagesOf({ ...tab, committed: false, popups: [entry] }), () => child).then((ok) => ok && this.closeWindow(entry));
      });
      cwc.on("will-prevent-unload", (e) => {
        if (this.gone || entry.free || this.o.leave.now(child.getTitle() || tab.title, child)) e.preventDefault();
      });
      cwc.on("did-navigate", () => {
        entry.committed = true;
      });
      cwc.on("will-navigate", (e) => {
        if (e.isMainFrame && this.o.panelLink?.(space.conn.id, e.url)) return e.preventDefault();
        const n = tabNavigation(e.url, e.isMainFrame, cwc.getURL() || tab.home, this.ownOrigins(tab));
        if (n === "allow") return;
        e.preventDefault();
        if (n === "external") leave(e.url);
      });
      cwc.on("will-attach-webview", (e) => e.preventDefault());
      this.windowsOf(space, tab, cwc);
      this.o.log(`view: ${tab.id} opened a window (${tab.popups.length} open)`);
    });
  }

  /**
   * A loaded page that shows nothing (no text, nothing drawn) or never answers is not left as a bare
   * ground: two looks a few seconds apart (app-view.ts `blankProblem`), then the tab's card with
   * Reload and Open in Browser. A new load starts the looks again.
   */
  private watchBlank(tab: Tab): void {
    const wc = tab.view.webContents;
    const at = (tab.loads = (tab.loads ?? 0) + 1);
    const looks: PageProbe[] = [];
    const look = async () => {
      if (!this.alive(tab) || tab.loads !== at || tab.loading || tab.problem || tab.id === SIGNIN_TAB) return;
      const answer = await Promise.race([wc.executeJavaScript(PROBE_SCRIPT).catch(() => null), new Promise((r) => setTimeout(() => r(null), BLANK_ANSWER_MS))]);
      if (!this.alive(tab) || tab.loads !== at || tab.loading || tab.problem) return;
      const counts = Array.isArray(answer) && answer.length === 2 ? (answer as number[]) : null;
      looks.push(counts ? { answered: true, text: Number(counts[0]) || 0, things: Number(counts[1]) || 0 } : { answered: false });
      if (counts && (counts[0]! > 0 || counts[1]! > 0)) return;
      const p = blankProblem(looks);
      if (p) {
        this.o.log(`view: ${tab.id} ${p === "hung" ? "does not answer" : "shows nothing"}`);
        tab.problem = p;
        this.layout();
        this.o.onChange();
        return;
      }
      setTimeout(() => void look(), BLANK_LOOK_MS);
    };
    setTimeout(() => void look(), BLANK_LOOK_MS);
  }

  private alive(t: Tab): boolean {
    try {
      return !t.view.webContents.isDestroyed();
    } catch {
      return false;
    }
  }

  private destroy(t: Tab): void {
    for (const p of t.popups.splice(0)) this.closeWindow(p);
    // In front: it stays there until what replaces it has drawn (`settle` closes it).
    if (this.attached === t.view && this.win && !this.win.isDestroyed()) {
      this.retired.push(t);
      return;
    }
    if (this.onWindow.delete(t.view)) {
      try {
        this.win?.contentView.removeChildView(t.view);
      } catch {}
    }
    this.closePage(t);
  }

  private closeWindow(p: Popup): void {
    p.free = true;
    if (!p.win.isDestroyed()) p.win.close();
  }

  private closePage(t: Tab): void {
    try {
      if (!t.view.webContents.isDestroyed()) t.view.webContents.close();
    } catch (e) {
      this.o.log(`view: closing ${t.id}: ${(e as Error).message}`);
    }
  }

  /** Something of the Space the shell opens beside itself: one of its own pages in a tab, or an app or a file in its tab. */
  private fromShell(space: Space, url: string, leave: (url: string) => void): void {
    if (!isPanelAddress(url, space.conn.url)) return leave(url);
    if (/#\//.test(url) || !isShellPage(url, space.conn.url)) return this.o.shellTab(space.conn.id, url);
    this.o.panelLink?.(space.conn.id, url);
  }

  private create(space: Space, t: { id: string; title: string; icon?: string; url: string; shell?: boolean }): Tab {
    const view = new WebContentsView({
      webPreferences: {
        session: space.session,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
        spellcheck: false,
        navigateOnDragDrop: false,
        safeDialogs: true,
        scrollBounce: true,
        backgroundThrottling: !this.o.quiet,
        devTools: this.o.devTools,
      },
    });
    view.setBackgroundColor(this.o.background());
    // `--phone --size`: the page asks its screen whether it is a phone's (src/web/by-finger.ts).
    const { screenSize } = this.o;
    if (screenSize && t.shell) view.webContents.on("did-navigate", () => void view.webContents.executeJavaScript(`Object.defineProperties(screen, { width: { value: ${screenSize.width} }, height: { value: ${screenSize.height} } }); 0`).catch(() => {}));
    const tab: Tab = { id: t.id, connId: space.conn.id, title: t.title, ...(t.icon ? { icon: t.icon } : {}), home: t.url, origins: tabOrigins(t.url), framed: [], space: space.conn.url, view, loading: true, problem: null, crashes: [], popups: [], order: ++this.order };
    const wc = view.webContents;
    const leave = (url: string) => (/^https?:/i.test(url) ? this.o.openLink(space.conn.id, url) : this.o.openExternal(url));
    if (t.shell) {
      tab.shell = followShell(wc, { space: space.conn.url, connId: space.conn.id, wants: this.o.shellWants, window: () => (t.id === SHELL_TAB ? this.o.shellWindow(space.conn.id) : null), mic: this.o.shellMic, update: this.o.shellUpdate, frames: () => this.o.shellFrames(space.conn.id), said: (...said) => this.o.shellSaid(space.conn.id, ...said) });
      if (t.id === SHELL_TAB) this.o.settings.follow(wc, space.conn.url);
      this.shellRules(space, tab, wc, leave);
    } else this.appRules(space, tab, wc, t, leave);
    this.tintOf(tab, wc);
    this.common(space, tab, wc, t);
    if (space.conn.paired) this.steadyOf(space, tab, wc);
    this.load(tab, t.url);
    return tab;
  }

  private load(tab: Tab, url: string): void {
    if (tab.steady) return tab.steady.start(url);
    void tab.view.webContents.loadURL(url).catch(() => {});
  }

  private steadyOf(space: Space, tab: Tab, wc: WebContents): void {
    const steady = new PageLoad({
      load: (url) => {
        if (this.alive(tab)) void wc.loadURL(url).catch(() => {});
      },
      stop: () => this.alive(tab) && wc.stop(),
      renew: () => space.steady.renew(),
      failed: () => {
        if (!this.alive(tab)) return;
        this.o.log(`view: ${tab.id} nothing came`);
        tab.problem = "offline";
        tab.loading = false;
        tab.left = false;
        this.layout();
        this.o.onChange();
      },
    });
    tab.steady = steady;
    wc.on("did-navigate", () => steady.came());
    wc.on("dom-ready", () => steady.over());
    wc.on("destroyed", () => steady.over());
    // -3: stopped by us, or another load took its place.
    wc.on("did-fail-load", (_e, code, _d, _url, isMainFrame) => isMainFrame && code !== -3 && steady.over());
  }

  /** The Space's connections are likely dead (main/index.ts `revive`): a load under way begins again, and its shell's pages look at theirs, as after a browser's own `online`. */
  revive(connId: string): void {
    for (const t of this.all()) {
      if (t.connId.toLowerCase() !== connId.toLowerCase() || !this.alive(t)) continue;
      t.steady?.retry();
      if (t.shell && !t.problem && isPanelAddress(t.view.webContents.getURL(), t.space)) void t.view.webContents.executeJavaScript(`window.dispatchEvent(new Event("online"))`).catch(() => {});
    }
  }

  /**
   * A page of the shell stays on the panel's addresses; anything else of the Space it leads to in its
   * own place (an app that cannot be framed), and any other site, leaves as from an app's tab. Off the
   * Space (an access layer's sign-in) links stay, so a sign-in can complete.
   */
  private shellRules(space: Space, tab: Tab, wc: WebContents, leave: (url: string) => void): void {
    wc.on("will-navigate", (e) => {
      if (!e.isMainFrame) return;
      if (/^aispace:/i.test(e.url)) {
        e.preventDefault();
        return this.o.clientLink(e.url);
      }
      const at = wc.getURL() || tab.home;
      if (!isPanelAddress(at, space.conn.url)) return;
      if (isPanelAddress(e.url, space.conn.url)) return;
      e.preventDefault();
      if (tabNavigation(e.url, true, at, tab.origins) !== "cancel") leave(e.url);
    });
    wc.on("did-navigate", (_e, url, status) => {
      if (sameOrigin(url, space.conn.url)) this.o.onShellPage(space.conn.id, status);
    });
    this.windowsOf(space, tab, wc);
  }

  private appRules(space: Space, tab: Tab, wc: WebContents, t: { id: string; url: string }, leave: (url: string) => void): void {
    wc.on("will-navigate", (e) => {
      // The panel's own page is the client's panel, not this tab (the sign-in view alone ends on it).
      if (e.isMainFrame && t.id !== SIGNIN_TAB && this.o.panelLink?.(space.conn.id, e.url)) return e.preventDefault();
      // Electron cannot tell a click from a script here; a navigation the page starts away from its
      // own origins counts as a click (a sign-in starts with a server redirect, which stays).
      const d = tabNavigation(e.url, e.isMainFrame, wc.getURL() || t.url, tab.origins);
      if (d === "allow") return;
      e.preventDefault();
      if (d === "external") leave(e.url);
    });
    // The app's own origin, as the Space's package gateway hands it out: the main frame's server
    // redirect from the tab's own origin to the package-session path (app-view.ts `redirectOrigin`).
    let from = t.url;
    wc.on("did-start-navigation", (e) => {
      if (e.isMainFrame && !e.isSameDocument) from = e.url;
    });
    wc.on("did-redirect-navigation", (e) => {
      if (!e.isMainFrame) return;
      const own = redirectOrigin(from, e.url, tab.origins, space.conn.paired ? space.conn.url : undefined);
      if (own) {
        tab.origins = [...tab.origins, own];
        this.o.log(`view: ${t.id} the app's own origin ${own} (redirected from ${origin(from) ?? "?"})`);
      }
      from = e.url;
    });
    // A new window the page asks for: a window of the client on the app's own origins, the browser
    // for anything else, nothing without the person's gesture (app-view.ts `decidePopup`).
    this.windowsOf(space, tab, wc);
  }

  /**
   * The bar's colour for an app's tab: the page's `theme-color` as Electron reports it, and a look at
   * the page (its meta and background) once its document is ready, after each load and in-page
   * navigation, and whenever the page changes its colours by itself (`watchTint`, armed once its
   * document is ready); a new document starts with none until its page reports.
   */
  private tintOf(tab: Tab, wc: WebContents): void {
    // The bar over the shell wears the shell's own theme (`shellSaid`), as over the panel's frame.
    if (tab.id === SIGNIN_TAB || tab.shell) return;
    wc.on("did-change-theme-color", (_e, color) => this.setTint(tab, { meta: parseTint(color) }));
    wc.on("did-navigate", () => {
      tab.docs = (tab.docs ?? 0) + 1;
      this.setTint(tab, { meta: null, page: null });
    });
    wc.on("dom-ready", () => {
      void this.lookTint(tab);
      this.watchTint(tab);
    });
    wc.on("did-stop-loading", () => void this.lookTint(tab));
    wc.on("did-navigate-in-page", (_e, _url, isMainFrame) => {
      if (isMainFrame) setTimeout(() => void this.lookTint(tab), TINT_SETTLE_MS);
    });
  }

  private common(space: Space, tab: Tab, wc: WebContents, t: { id: string }): void {
    // HTML fullscreen (a slide show, a video): the view covers the whole window, bar included; Escape returns.
    wc.on("enter-html-full-screen", () => {
      tab.fullscreen = true;
      this.layout();
    });
    wc.on("leave-html-full-screen", () => {
      tab.fullscreen = false;
      this.layout();
    });
    wc.on("will-attach-webview", (e) => e.preventDefault());
    wc.on("did-start-loading", () => {
      tab.loading = true;
      this.o.onChange();
    });
    wc.on("did-stop-loading", () => {
      tab.loading = false;
      this.o.onChange();
      this.watchBlank(tab);
    });
    // Reload, Back, a link, another address for the tab: the page objects, and the event waits for the answer.
    wc.on("will-prevent-unload", (e) => {
      if (!this.gone && !tab.left && !this.o.leave.now(this.nameOf(tab), this.win)) return tab.steady?.over();
      e.preventDefault();
      tab.left = !!tab.steady?.under;
      tab.steady?.asked();
    });
    // A page stuck in a script: shown as such (with Reload) until it answers again.
    wc.on("unresponsive", () => {
      if (tab.problem) return;
      tab.problem = "hung";
      this.layout();
      this.o.onChange();
    });
    wc.on("responsive", () => {
      if (tab.problem !== "hung") return;
      tab.problem = null;
      this.layout();
      this.o.onChange();
    });
    wc.on("page-title-updated", () => this.o.onChange());
    wc.on("did-navigate", (_e, url, status) => {
      tab.committed = true;
      tab.left = false;
      tab.problem = t.id === SIGNIN_TAB ? null : responseProblem(url, status, space.conn.url);
      if (t.id === SIGNIN_TAB && sameOrigin(url, space.conn.url) && status >= 200 && status < 300) this.o.onSignInPage?.(space.conn.id);
      this.layout();
      this.o.onChange();
      this.o.onPage(space.conn.id, t.id, url, status);
    });
    wc.on("did-navigate-in-page", () => this.o.onChange());
    wc.on("did-fail-load", (_e, code, description, _url, isMainFrame) => {
      if (!isMainFrame) return;
      const p = failProblem(code);
      if (!p) return;
      this.o.log(`view: ${t.id} failed to load (${code} ${description})`);
      tab.problem = p;
      tab.loading = false;
      this.layout();
      this.o.onChange();
    });
    wc.on("render-process-gone", (_e, d) => {
      this.o.log(`view: ${t.id} page process gone (${d.reason})`);
      const next = crashReload(tab.crashes, Date.now());
      if (!next) {
        tab.problem = "crashed";
        this.layout();
        this.o.onChange();
        return;
      }
      tab.crashes = next.recent;
      setTimeout(() => {
        if (this.alive(tab)) this.load(tab, wc.getURL() || tab.home);
      }, next.delayMs);
    });
    wc.on("before-input-event", (e, input) => {
      const k = viewKey({ type: input.type, key: input.key, meta: input.meta, control: input.control, alt: input.alt, shift: input.shift }, this.o.platform);
      if (!k) return;
      e.preventDefault();
      this.command(space.conn.id, t.id, k);
    });
  }

  /** The tab in front is a picture drawn by the window's page (`freeze`): its view is off the window. */
  private frozen = false;
  /**
   * The tab in front, as a picture (a data URL), for the window's page to draw under something of
   * its own that must be over the page (the downloads list), as a view
   * always draws over the window's page. The view stays in front until the page says it drew the
   * picture (`frozenDrawn`), so the swap shows no frame without either. Null with no tab.
   */
  async freeze(): Promise<string | null> {
    const tab = this.active;
    if (!tab || tab.problem || !this.alive(tab) || !this.attached || this.attached !== tab.view || this.leaving) return null;
    const shot = await this.picture(tab).catch(() => null);
    if (!shot || shot.isEmpty()) return null;
    // A phone's screen has as many dots as a large monitor and a slower processor: a PNG of it takes a second.
    return this.o.phone() ? `data:image/jpeg;base64,${shot.toJPEG(80).toString("base64")}` : shot.toDataURL();
  }

  /** The window's page drew the picture `freeze` gave it: the view leaves the window. */
  frozenDrawn(): void {
    if (this.frozen || !this.active || this.attached !== this.active.view) return;
    this.frozen = true;
    this.layout();
  }

  /** The view comes back in front of its picture; resolves once it is there (the page then lets go of the picture). */
  thaw(): Promise<void> {
    if (!this.frozen) return Promise.resolve();
    this.frozen = false;
    const done = this.settled();
    this.layout();
    return done;
  }

  /** Resolves when the window shows what layout last wanted (or a second has passed). */
  private settled(): Promise<void> {
    return new Promise((res) => {
      const timer = setTimeout(res, 1000);
      this.waiters.push(() => {
        clearTimeout(timer);
        res();
      });
    });
  }

  /** A view on the window at a place: added on top when it is not on it yet (or brought to the top). */
  private place(view: WebContentsView, r: Rect, top = false): void {
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    try {
      if (!this.onWindow.has(view) || top) win.contentView.addChildView(view);
      this.onWindow.add(view);
      view.setBounds(r);
    } catch (e) {
      this.o.log(`view: layout: ${(e as Error).message}`);
    }
  }

  /** The window shows what layout wants: every other view leaves it, closed tabs' pages close, waiters go on. */
  private settle(): void {
    const win = this.win;
    for (const v of [...this.onWindow]) {
      if (v === this.attached) continue;
      this.onWindow.delete(v);
      try {
        if (win && !win.isDestroyed()) win.contentView.removeChildView(v);
      } catch {}
    }
    for (const t of this.retired.splice(0)) {
      if (t.view === this.attached) {
        this.retired.push(t);
        continue;
      }
      this.closePage(t);
    }
    const shell = [...this.shells.values()].find((t) => t.view === this.attached);
    this.o.settings.under(win && shell && !shell.fullscreen && this.alive(shell) ? { win, wc: shell.view.webContents, bounds: shell.view.getBounds() } : null);
    for (const w of this.waiters.splice(0)) w();
  }

  /**
   * The view in front and its place (the rectangle the window's page reports under its bar, or the
   * whole window in HTML fullscreen), or none (no tab, a problem shown instead, a picture of it). No
   * change of page shows a frame that is neither the page before nor the page after
   * (docs/electron-desktop.md#no-flashes-between-pages):
   * - a tab coming to the front is in front at once, a new one on its view's themed ground until
   *   its page draws;
   * - a tab leaving for the window's page (the panel) stays until that page has drawn (`reveal`);
   * - a closed tab's view stays in front until what replaces it is there (`retired`).
   */
  private layout(): void {
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    const tab = this.active;
    const [width, height] = win.getContentSize();
    const content = { width: width ?? 0, height: height ?? 0 };
    const r = tab && !tab.problem && !this.frozen && this.alive(tab) ? (tab.fullscreen ? viewRect({ x: 0, y: 0, ...content }, content) : viewRect(this.rect, content)) : null;
    const want = tab && r ? tab : null;
    if (want && r && want.view === this.attached) {
      this.leaving = false;
      this.place(want.view, r);
      this.settle();
      return;
    }
    // In front at once, a new tab on its view's themed ground until its page draws.
    if (want && r) {
      this.leaving = false;
      this.place(want.view, r, true);
      this.attached = want.view;
      this.settle();
      this.focusShell();
      this.o.onChange();
      return;
    }
    if (!this.attached) return this.settle();
    // The picture of the tab is drawn already (`frozenDrawn`): the view leaves at once.
    if (this.frozen || !this.o.reveal) {
      this.attached = null;
      this.settle();
      this.o.onChange();
      return;
    }
    if (this.leaving) return;
    this.leaving = true;
    this.o.onChange();
    void this.o.reveal().then(() => {
      // A tab asked for since then keeps the view until it is ready (it cleared `leaving`).
      if (!this.leaving) return;
      this.attached = null;
      this.leaving = false;
      this.settle();
      this.o.onChange();
    });
  }
}
