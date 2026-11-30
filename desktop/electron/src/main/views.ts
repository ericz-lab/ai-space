/**
 * Pages of a Space shown inside the window (the Mac's app tabs, `PanelSession` with a home): one
 * `WebContentsView` per tab, laid over the rectangle the window's page reports under its bar, and
 * the Space's own sign-in page the same way. Each view runs in its Space's session
 * (src/main/spaces.ts), sandboxed, with context isolation, no Node and no preload, so a page has no
 * bridge. Tabs stay alive per Space while another Space or the panel is shown.
 *
 * A page of the panel (a built-in's, `/?page=settings`, or a chat page) is a tab too, of another
 * kind (`page`): the bundled panel in page mode on the client's own origin for that Space
 * (`aispace-ui://space-<id>/?page=…`, src/shared/open.ts `pageTab`), so in the window's own session,
 * where that origin is served (its requests go through the Space's session, src/main/proxy.ts; its
 * sockets through ws-bridge.ts), with the same hardening and no preload, as the panel's frame; the
 * Settings tab alone has one (`pagePreload`, src/preload/page.ts), for the client's own sections
 * among the Space's (src/shared/client-settings.ts). Every
 * link and window it asks for goes to `pageLink`, which applies the one rule (another built-in's
 * tab, an app's tab, the panel, the browser); it never navigates itself away.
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
import { SETTINGS_TAB } from "../shared/client-settings.ts";
import { pageNeedsLoad, pageSectionHash, spaceAddress } from "../shared/open.ts";
import { blankProblem, browserUrl, decidePopup, failProblem, GESTURE_MS, type LoadProblem, type PageProbe, popupLogLine, popupSize, PROBE_SCRIPT, type Rect, redirectOrigin, responseProblem, tabNavigation, tabOrigins, viewKey, viewRect } from "../shared/app-view.ts";

/** How long after a load, and between, the tab looks at a page that may show nothing; how long a look waits for the page. */
const BLANK_LOOK_MS = 4000;
const BLANK_ANSWER_MS = 3000;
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
  /** A page of the panel (a built-in's, a chat), on the client's own origin for the Space. */
  page?: boolean;
  /** Its view has shown a page (a main-frame navigation committed): a first load that became a download did not. */
  committed?: boolean;
  /** The page is in HTML fullscreen: its view covers the whole window, bar included. */
  fullscreen?: boolean;
};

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
  /**
   * A link or window a page tab of the panel asks for (`aispace-ui://space-<id>/…` or any other
   * address): the one rule decides (src/main/index.ts `pageLink`). `navigate` is the tab's own page
   * moving (a link without a target, `location.assign`), which never happens in the tab.
   */
  pageLink?: (connId: string, url: string, from: { id: string; navigate: boolean }) => void;
  openExternal: (url: string) => void;
  /** The Settings tab's bridge (dist/page-preload.cjs): that tab alone gets it. */
  pagePreload?: string;
  onChange: () => void;
  /** The sign-in view reached the Space's own origin again. */
  onSignInPage?: (connId: string) => void;
  /** A tab opened only to carry a download was closed (`dropCarrier`): the window goes back to what it showed before. */
  onCarrierClosed?: (connId: string, id: string) => void;
};

export class Views {
  private readonly tabs = new Map<string, Tab[]>();
  private signins = new Map<string, Tab>();
  private win: BrowserWindow | null = null;
  private active: Tab | null = null;
  private attached: WebContentsView | null = null;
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
    });
  }

  list(connId: string | undefined): TabView[] {
    if (!connId) return [];
    return (this.tabs.get(connId.toLowerCase()) ?? []).map((t) => this.viewOf(t));
  }

  private viewOf(t: Tab): TabView {
    const h = this.alive(t) ? t.view.webContents.navigationHistory : undefined;
    const at = this.alive(t) ? t.view.webContents.getURL() || t.home : t.home;
    // A page of the panel is shown by its address on the Space, as a browser has it.
    return { id: t.id, title: t.title, ...(t.icon ? { icon: t.icon } : {}), url: t.page ? spaceAddress(at, t.space) : at, loading: t.loading, canGoBack: !!h?.canGoBack(), canGoForward: !!h?.canGoForward(), problem: t.problem };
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

  /**
   * Opens a page as a tab (or loads it in the tab already open for it) and shows it. A page of the
   * panel already open is only shown, unless the address says more than its page (`pageNeedsLoad`).
   */
  open(space: Space, t: { id: string; title: string; icon?: string; url: string; page?: boolean }): void {
    const key = space.conn.id.toLowerCase();
    let tab = this.tab(key, t.id);
    if (tab && this.alive(tab)) {
      const now = tab.view.webContents.getURL();
      // A Settings tab asked for at a section moves there in place (its link), without loading again.
      const hash = t.page ? pageSectionHash(t.url) : null;
      if (hash) void tab.view.webContents.executeJavaScript(`location.hash = ${JSON.stringify(hash)}`).catch(() => {});
      else if (t.page ? pageNeedsLoad(now, t.url) : now !== t.url) void tab.view.webContents.loadURL(t.url).catch(() => {});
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
    const tab = connId && id ? this.tab(connId, id) : undefined;
    this.show(tab ?? null);
  }

  get shown(): { connId: string; id: string } | null {
    return this.active ? { connId: this.active.connId, id: this.active.id } : null;
  }

  private show(tab: Tab | null): void {
    this.active = tab;
    this.layout();
    this.o.onChange();
  }

  setBounds(rect: Rect | null): void {
    const z = this.win && !this.win.isDestroyed() ? this.win.webContents.getZoomFactor() : 1;
    this.rect = rect && z !== 1 ? { x: rect.x * z, y: rect.y * z, width: rect.width * z, height: rect.height * z } : rect;
    this.layout();
  }

  close(connId: string, id: string): void {
    const key = connId.toLowerCase();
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
    for (const t of [...(this.tabs.get(connId.toLowerCase()) ?? [])]) this.close(connId, t.id);
  }

  /** A Space removed or moved: its tabs and sign-in view go. */
  forget(connId: string): void {
    this.closeAll(connId);
    this.endSignIn(connId);
    this.tabs.delete(connId.toLowerCase());
  }

  command(connId: string, id: string, c: TabCommand): void {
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
    } else if (c === "browser") this.o.openExternal(tab.page ? spaceAddress(wc.getURL() || tab.home, tab.space) : browserUrl(wc.getURL() || undefined, tab.home));
    this.o.onChange();
  }

  /** The page tabs of the panel that are loaded (a Space's, or every Space's): Preferences › Appearance and a focus reach them as the panel's frame. */
  pages(connId?: string): WebContents[] {
    const out: WebContents[] = [];
    for (const [k, list] of this.tabs) {
      if (connId && k !== connId.toLowerCase()) continue;
      for (const t of list) if (t.page && this.alive(t)) out.push(t.view.webContents);
    }
    return out;
  }

  /** The tab a page's view is (its sender), with its Space: the Settings tab's calls are checked by it (src/main/ipc.ts). */
  tabOf(wc: { id: number }): { id: string; connId: string } | undefined {
    for (const list of this.tabs.values()) for (const t of list) if (this.alive(t) && t.view.webContents.id === wc.id) return { id: t.id, connId: t.connId };
    return undefined;
  }

  /** The Settings tabs that are loaded: the client's state goes to them as to the window's page. */
  settingsPages(): WebContents[] {
    const out: WebContents[] = [];
    for (const list of this.tabs.values()) for (const t of list) if (t.id === SETTINGS_TAB && t.page && this.alive(t)) out.push(t.view.webContents);
    return out;
  }

  /** The page tab shown, if one is. */
  shownPage(): WebContents | null {
    const t = this.active;
    return t?.page && this.alive(t) ? t.view.webContents : null;
  }

  /** The shown view's picture and where it sits, for a screenshot (the window's own capture leaves it out). */
  async capture(): Promise<{ image: NativeImage; rect: Rect } | null> {
    const tab = this.active;
    if (!tab || this.attached !== tab.view || !this.alive(tab)) return null;
    return { image: await tab.view.webContents.capturePage(), rect: tab.view.getBounds() };
  }

  retheme(): void {
    for (const list of this.tabs.values()) for (const t of list) if (this.alive(t)) t.view.setBackgroundColor(this.o.background());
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
    if (this.attached === t.view) {
      this.attached = null;
      try {
        this.win?.contentView.removeChildView(t.view);
      } catch {}
    }
    try {
      if (!t.view.webContents.isDestroyed()) t.view.webContents.close();
    } catch (e) {
      this.o.log(`view: closing ${t.id}: ${(e as Error).message}`);
    }
  }

  private create(space: Space, t: { id: string; title: string; icon?: string; url: string; page?: boolean }): Tab {
    const view = new WebContentsView({
      webPreferences: {
        // A page of the panel is on the client's own origin, served in the window's own session.
        ...(t.page ? {} : { session: space.session }),
        // The Settings tab draws the client's own sections too: it alone has their bridge.
        ...(t.page && t.id === SETTINGS_TAB && this.o.pagePreload ? { preload: this.o.pagePreload } : {}),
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
        backgroundThrottling: !this.o.quiet,
        devTools: this.o.devTools,
      },
    });
    view.setBackgroundColor(this.o.background());
    const tab: Tab = { id: t.id, connId: space.conn.id, title: t.title, ...(t.icon ? { icon: t.icon } : {}), home: t.url, origins: tabOrigins(t.url), space: space.conn.url, view, loading: true, problem: null, crashes: [], popups: [], ...(t.page ? { page: true } : {}) };
    const wc = view.webContents;
    const leave = (url: string) => (/^https?:/i.test(url) ? this.o.openLink(space.conn.id, url) : this.o.openExternal(url));
    if (t.page) this.pageRules(space, tab, wc);
    else this.appRules(space, tab, wc, t, leave);
    this.common(space, tab, wc, t);
    void wc.loadURL(t.url).catch(() => {});
    return tab;
  }

  /**
   * A page of the panel never leaves itself: its links and windows (a tile of another built-in, an
   * app, `/` for ✕ on the page, a chat's link) go to `pageLink`, which applies the one rule. Its
   * title follows the page's ("Settings · ai-space" → "Settings"; a chat page's is its agent's).
   */
  private pageRules(space: Space, tab: Tab, wc: WebContents): void {
    wc.on("will-navigate", (e) => {
      if (!e.isMainFrame) return;
      e.preventDefault();
      this.o.pageLink?.(space.conn.id, e.url, { id: tab.id, navigate: true });
    });
    wc.on("will-frame-navigate", (e) => {
      // A frame of the page (a widget, a backdrop) stays on the scheme or a page's own content.
      if (e.isMainFrame || e.url.startsWith("aispace-ui:") || /^(about|data|blob):/i.test(e.url)) return;
      e.preventDefault();
      this.o.pageLink?.(space.conn.id, e.url, { id: tab.id, navigate: false });
    });
    wc.setWindowOpenHandler((d) => {
      this.o.pageLink?.(space.conn.id, d.url, { id: tab.id, navigate: false });
      return { action: "deny" };
    });
    wc.on("page-title-updated", (_e, title) => {
      const name = title.replace(/\s*·\s*ai-space\s*$/i, "").trim();
      if (name && name !== tab.title) {
        tab.title = name;
        this.o.onChange();
      }
    });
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

  /** Attach the shown view over the page's rectangle, or detach it (no tab, no rectangle, a problem shown instead). */
  private frozen = false;
  /**
   * The tab in front, as a picture (a data URL), and its view taken off the window until `thaw`:
   * the window's page draws the picture under something of its own that must be over the page
   * (the bar's screen switcher), as a view always draws over the window's page. Null with no tab.
   */
  async freeze(): Promise<string | null> {
    const tab = this.active;
    if (!tab || tab.problem || !this.alive(tab) || !this.attached) return null;
    const shot = await tab.view.webContents.capturePage().catch(() => null);
    if (!shot || shot.isEmpty()) return null;
    this.frozen = true;
    this.layout();
    return shot.toDataURL();
  }

  thaw(): void {
    if (!this.frozen) return;
    this.frozen = false;
    this.layout();
  }

  private layout(): void {
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    const tab = this.active;
    const [width, height] = win.getContentSize();
    const content = { width: width ?? 0, height: height ?? 0 };
    const r = tab && !tab.problem && !this.frozen && this.alive(tab) ? (tab.fullscreen ? viewRect({ x: 0, y: 0, ...content }, content) : viewRect(this.rect, content)) : null;
    const want = tab && r ? tab.view : null;
    if (this.attached && this.attached !== want) {
      const old = this.attached;
      this.attached = null;
      try {
        win.contentView.removeChildView(old);
      } catch {}
    }
    if (want && r) {
      try {
        if (this.attached !== want) {
          win.contentView.addChildView(want);
          this.attached = want;
        }
        want.setBounds(r);
      } catch (e) {
        this.o.log(`view: layout: ${(e as Error).message}`);
      }
    }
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
