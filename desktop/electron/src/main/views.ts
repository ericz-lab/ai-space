/**
 * Pages of a Space shown inside the window (the Mac's app tabs, `PanelSession` with a home): one
 * `WebContentsView` per tab, laid over the rectangle the window's page reports under its bar, and
 * the Space's own sign-in page the same way. Each view runs in its Space's session
 * (src/main/spaces.ts), sandboxed, with context isolation, no Node and no preload, so a page has no
 * bridge. Tabs stay alive per Space while another Space or the panel is shown.
 *
 * A built-in's page (`/?page=settings`, a chat page) is a tab of another kind with no view at all
 * (`PageTab`): the panel's own document of that Space, already running in the window's page, shows
 * it (src/web/host-pages.ts, docs/electron-desktop.md#the-panels-own-pages). Selecting one only
 * takes the view in front away, as the Panel does; the main process tells the panel which page to
 * show, and the panel tells which ones are open (`setPages`).
 *
 * Where a link goes is core's `decideNavigation` (src/core/navigation.ts, the Mac's
 * NavigationPolicy) over the tab's own origins (app-view.ts `tabOrigins`: the origin it was opened
 * at and the app's own origin the Space's package gateway redirected it to): the page stays in its
 * tab, a link the person clicks to another origin leaves it, to that app's tab when it is one of
 * the Space's apps (`openLink`) or else to the system browser; a redirect or script navigation stays, so an access layer's sign-in can complete. A page
 * whose process ends is loaded again after a wait (core's `crashReload`). Certificate errors are
 * never bypassed.
 */
import { type BrowserWindow, type HandlerDetails, nativeImage, type NativeImage, type WebContents, WebContentsView, type WindowOpenHandlerResponse } from "electron";
import { crashReload } from "../core/navigation.ts";
import { origin, sameOrigin } from "../core/url.ts";
import { carrierAction } from "../shared/downloads.ts";
import { parseTint, readTintProbe, TINT_PROBE_SCRIPT, TINT_WATCH_SCRIPT, type TintFade } from "../shared/tint.ts";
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
import type { Space } from "./spaces.ts";

export const SIGNIN_TAB = "signin";

type Tab = {
  id: string;
  connId: string;
  title: string;
  icon?: string;
  home: string;
  /** Its own origins (app-view.ts `tabOrigins`): the one its address has, and the app's own one a redirect of the Space's gave it. */
  origins: string[];
  space: string;
  view: WebContentsView;
  loading: boolean;
  problem: LoadProblem | null;
  crashes: number[];
  /** Loads finished so far: a look at a blank page belongs to one load. */
  loads?: number;
  /** Windows its pages opened on the app's own origin (`decidePopup`), with their names, and whether each has shown a page yet. */
  popups: { win: BrowserWindow; name: string; committed?: boolean }[];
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
  devTools: boolean;
  /** A screenshot run: the window is hidden, the views must keep drawing. */
  quiet: boolean;
  background: () => string;
  log: (line: string) => void;
  /** A link leaving a page: an app's tab, or the system browser. */
  openLink: (connId: string, url: string) => void;
  /**
   * An address of the Space's own panel page (`/`, `/?page=settings`, `/#order=12`), asked for by a
   * page of a tab on the Space's origin (a package app, another page of the Space): the one rule takes
   * it (a built-in's tab, or the client's panel) and answers true, so the Space's own panel page never
   * loads in the tab or a window of its own.
   */
  panelLink?: (connId: string, url: string) => boolean;
  openExternal: (url: string) => void;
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

export class Views {
  private readonly tabs = new Map<string, Tab[]>();
  /** Each Space's built-in pages as tabs (no view: the panel's document shows them). */
  private readonly pageTabs = new Map<string, PageTab[]>();
  /** The page tab in front (the panel's frame shows it); null when a view's tab or the panel is. */
  private activePage: PageTab | null = null;
  private order = 0;
  private signins = new Map<string, Tab>();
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
    win.on("closed", () => {
      this.win = null;
      this.attached = null;
      this.onWindow.clear();
    });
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
    return { id: t.id, title: t.title, ...(t.icon ? { icon: t.icon } : {}), url: at, loading: t.loading, canGoBack: !!h?.canGoBack(), canGoForward: !!h?.canGoForward(), problem: t.problem, ...(t.tint ? { tint: t.tint } : {}), ...(t.tint && t.fade ? { tintFade: t.fade } : {}) };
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
    for (const list of [...this.tabs.values(), [...this.signins.values()]])
      for (const t of list) {
        if (this.alive(t) && t.view.webContents.id === wc.id) return t.origins;
        if (t.popups.some((p) => !p.win.isDestroyed() && p.win.webContents.id === wc.id)) return t.origins;
      }
    return undefined;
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
    for (const list of this.tabs.values())
      for (const t of list) {
        if (this.alive(t) && t.view.webContents.id === wc.id) {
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
          setTimeout(() => !p.win.isDestroyed() && p.win.close(), 0);
          return "window";
        }
      }
    return null;
  }

  tab(connId: string, id: string): Tab | undefined {
    if (id === SIGNIN_TAB) return this.signins.get(connId.toLowerCase());
    return this.tabs.get(connId.toLowerCase())?.find((t) => t.id === id);
  }

  /** Opens a page as a tab (or loads it in the tab already open for it) and shows it. */
  open(space: Space, t: { id: string; title: string; icon?: string; url: string }): void {
    const key = space.conn.id.toLowerCase();
    let tab = this.tab(key, t.id);
    if (tab && this.alive(tab)) {
      if (tab.view.webContents.getURL() !== t.url) void tab.view.webContents.loadURL(t.url).catch(() => {});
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

  /** A page tab in front: no view, so the one in front leaves (over the panel's frame, as for the Panel). */
  private showPage(p: PageTab): void {
    this.active = null;
    this.activePage = p;
    this.layout();
    this.o.onChange();
  }

  /** The tab whose view is on screen, in front or leaving (state.ts `onScreen`). */
  get onScreen(): string | null {
    if (!this.attached) return null;
    for (const list of this.tabs.values()) for (const t of list) if (t.view === this.attached) return t.id;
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
  }

  setBounds(rect: Rect | null): void {
    const z = this.win && !this.win.isDestroyed() ? this.win.webContents.getZoomFactor() : 1;
    this.rect = rect && z !== 1 ? { x: rect.x * z, y: rect.y * z, width: rect.width * z, height: rect.height * z } : rect;
    this.layout();
  }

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

  closeAll(connId: string): void {
    for (const t of this.list(connId)) this.close(connId, t.id);
  }

  /** A Space removed or moved: its tabs and sign-in view go. */
  forget(connId: string): void {
    this.closeAll(connId);
    this.endSignIn(connId);
    this.tabs.delete(connId.toLowerCase());
    this.pageTabs.delete(connId.toLowerCase());
  }

  command(connId: string, id: string, c: TabCommand): void {
    const page = this.page(connId, id);
    if (page) {
      // Back and Forward are off (the page keeps one entry); Reload mounts that page afresh; the browser gets its address on the Space.
      if (c === "close") return this.close(connId, id);
      if (c === "reload") this.o.onPageCommand?.(connId, id, "reload");
      if (c === "browser" && page.url) this.o.openExternal(page.url);
      return;
    }
    const tab = this.tab(connId, id);
    if (!tab) return;
    if (c === "close") return this.close(connId, id);
    if (!this.alive(tab)) return;
    const wc = tab.view.webContents;
    if (c === "back" && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
    else if (c === "forward" && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
    else if (c === "reload") {
      if (tab.problem) {
        tab.problem = null;
        this.layout();
        void wc.loadURL(wc.getURL() || tab.home).catch(() => {});
      } else wc.reload();
    } else if (c === "browser") this.o.openExternal(browserUrl(wc.getURL() || undefined, tab.home));
    this.o.onChange();
  }

  /** The shown view's picture and where it sits, for a screenshot (the window's own capture leaves it out). */
  async capture(): Promise<{ image: NativeImage; rect: Rect } | null> {
    const tab = this.active;
    if (!tab || this.attached !== tab.view || !this.alive(tab)) return null;
    return { image: await tab.view.webContents.capturePage(), rect: tab.view.getBounds() };
  }

  retheme(): void {
    for (const list of this.tabs.values())
      for (const t of list) {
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
    if (tab.id === SIGNIN_TAB || !this.alive(tab)) return;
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
    if (tab.id === SIGNIN_TAB || !this.alive(tab)) return;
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
      // The panel's own page (a built-in's `/?page=settings` from a page on the Space's origin): the panel.
      if (Date.now() - input < GESTURE_MS && this.o.panelLink?.(space.conn.id, d.url)) return { action: "deny" };
      tab.popups = tab.popups.filter((p) => !p.win.isDestroyed());
      const name = d.frameName && !/^_(blank|self|parent|top)$/i.test(d.frameName) ? d.frameName : "";
      const same = name ? tab.popups.find((p) => p.name === name) : undefined;
      const ask = { url: d.url, from: wc.getURL() || tab.home, origins: tab.origins, gesture: Date.now() - input < GESTURE_MS, open: tab.popups.length, named: !!same };
      const decision = decidePopup(ask);
      this.o.log(`view: ${tab.id} ${popupLogLine(ask, decision)}`);
      if (decision === "external") leave(d.url);
      if (decision === "reuse" && same) {
        if (d.url && !/^about:blank/i.test(d.url)) void same.win.loadURL(d.url).catch(() => {});
        same.win.show();
        same.win.focus();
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
      const entry: Tab["popups"][number] = { win: child, name };
      tab.popups.push(entry);
      child.on("closed", () => {
        tab.popups = tab.popups.filter((p) => p.win !== child);
      });
      const cwc = child.webContents;
      cwc.on("did-navigate", () => {
        entry.committed = true;
      });
      cwc.on("will-navigate", (e) => {
        if (e.isMainFrame && this.o.panelLink?.(space.conn.id, e.url)) return e.preventDefault();
        const n = tabNavigation(e.url, e.isMainFrame, cwc.getURL() || tab.home, tab.origins);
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
    for (const p of t.popups.splice(0)) if (!p.win.isDestroyed()) p.win.close();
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

  private closePage(t: Tab): void {
    try {
      if (!t.view.webContents.isDestroyed()) t.view.webContents.close();
    } catch (e) {
      this.o.log(`view: closing ${t.id}: ${(e as Error).message}`);
    }
  }

  private create(space: Space, t: { id: string; title: string; icon?: string; url: string }): Tab {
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
    const tab: Tab = { id: t.id, connId: space.conn.id, title: t.title, ...(t.icon ? { icon: t.icon } : {}), home: t.url, origins: tabOrigins(t.url), space: space.conn.url, view, loading: true, problem: null, crashes: [], popups: [], order: ++this.order };
    const wc = view.webContents;
    const leave = (url: string) => (/^https?:/i.test(url) ? this.o.openLink(space.conn.id, url) : this.o.openExternal(url));
    this.appRules(space, tab, wc, t, leave);
    this.tintOf(tab, wc);
    this.common(space, tab, wc, t);
    void wc.loadURL(t.url).catch(() => {});
    return tab;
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
      const own = redirectOrigin(from, e.url, tab.origins);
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
    if (tab.id === SIGNIN_TAB) return;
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
      tab.problem = t.id === SIGNIN_TAB ? null : responseProblem(url, status, space.conn.url);
      if (t.id === SIGNIN_TAB && sameOrigin(url, space.conn.url) && status >= 200 && status < 300) this.o.onSignInPage?.(space.conn.id);
      this.layout();
      this.o.onChange();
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
        if (this.alive(tab)) void wc.loadURL(wc.getURL() || tab.home).catch(() => {});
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
    const shot = await tab.view.webContents.capturePage().catch(() => null);
    if (!shot || shot.isEmpty()) return null;
    return shot.toDataURL();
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

/** The window's picture with the view's drawn over it where it sits (both BGRA bitmaps at the window's scale). */
export function composeShot(base: NativeImage, overlay: NativeImage, rect: Rect, scale: number): NativeImage {
  const bs = base.getSize(scale);
  const os = overlay.getSize(scale);
  const out = Buffer.from(base.toBitmap({ scaleFactor: scale }));
  const src = overlay.toBitmap({ scaleFactor: scale });
  if (out.length !== bs.width * bs.height * 4 || src.length !== os.width * os.height * 4) return base;
  const x0 = Math.round(rect.x * scale);
  const y0 = Math.round(rect.y * scale);
  const rows = Math.min(os.height, bs.height - y0);
  const cols = Math.min(os.width, bs.width - x0);
  for (let y = 0; y < rows; y++) src.copy(out, ((y0 + y) * bs.width + x0) * 4, y * os.width * 4, (y * os.width + cols) * 4);
  return nativeImage.createFromBitmap(out, { width: bs.width, height: bs.height, scaleFactor: scale });
}
