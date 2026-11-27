/**
 * Apps shown inside the main window (docs/electron-desktop.md#apps-inside-the-window): one
 * `WebContentsView` per app, owned here and laid over the rectangle the page reports under its app
 * bar. The few most recent stay alive (detached) so going back to one is instant.
 *
 * Every view runs in its own session partition, sandboxed, with context isolation, no Node, no
 * preload (so no bridge and no IPC), web security on. The rules (src/shared/app-view.ts):
 *
 * - Navigation stays in the view only on the view's origins (the Space's, the app's, and what their
 *   own redirects led to); any other link and every popup that is not on them go to the system
 *   browser.
 * - The client's credential is attached in the partition's request hook, only to the Space's exact
 *   origin and only for the Space's own pages or a plain page load; it never goes in a URL, a cookie
 *   or a file, and is taken off again if a redirect would carry it elsewhere.
 * - Permissions: clipboard writing; the microphone for the view's origins once the system granted it;
 *   everything else is refused. Downloads go to the Downloads folder. Certificate errors are never
 *   bypassed (nothing here handles `certificate-error`, so Electron refuses them).
 */
import { type BrowserWindow, nativeImage, type NativeImage, session as electronSession, systemPreferences, type WebContents, WebContentsView } from "electron";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  type AppCommand,
  type AppViewState,
  attachCredential,
  downloadName,
  evict,
  failProblem,
  type LoadProblem,
  navigationDecision,
  originOf,
  Origins,
  popupDecision,
  type Rect,
  redirectDecision,
  responseProblem,
  touch,
  viewKey,
  viewRect,
} from "../shared/app-view.ts";

export const APP_PARTITION = "persist:space-apps";

type Entry = {
  id: string;
  address: string;
  view: WebContentsView;
  origins: Origins;
  /** The URL the main frame is going to now (the source of a redirect). */
  pending: string | null;
  loading: boolean;
  problem: LoadProblem | null;
};

export type SpaceForViews = { origin: string; bearer: () => Promise<string | undefined> };

export type AppViewsOptions = {
  platform: "darwin" | "win32" | "linux";
  /** The system browser (a stub under the developer drive). */
  openExternal: (url: string) => void;
  onState: (s: AppViewState) => void;
  /** The page background behind a view while it loads. */
  background: () => string;
  downloads: () => string;
  devTools: boolean;
  /** A screenshot or a drive: the window is hidden, the view must keep drawing. */
  quiet?: boolean;
  log: (line: string) => void;
  /** How many views stay alive. */
  keep?: number;
};

export class AppViews {
  private readonly entries = new Map<string, Entry>();
  private order: string[] = [];
  private active: string | null = null;
  private rect: Rect | null = null;
  private win: BrowserWindow | null = null;
  private attached: WebContentsView | null = null;
  private space: SpaceForViews | null = null;
  /** The credential last attached, kept in memory only, to take it off a request that must not carry it. */
  private lastCredential: string | undefined;

  constructor(private readonly o: AppViewsOptions) {}

  /** The partition's hooks; once, after the app is ready. */
  setup(): void {
    const ses = electronSession.fromPartition(APP_PARTITION);
    ses.webRequest.onBeforeSendHeaders((details, done) => {
      const headers = { ...details.requestHeaders };
      const space = this.space;
      let initiator = "";
      try {
        initiator = details.frame?.url || details.referrer || "";
      } catch {
        initiator = details.referrer || "";
      }
      const auth = Object.keys(headers).find((k) => k.toLowerCase() === "authorization");
      if (space && attachCredential({ url: details.url, method: details.method, resourceType: details.resourceType, initiator }, space.origin)) {
        void space.bearer().then(
          (bearer) => {
            if (bearer && !auth) {
              headers.Authorization = `Bearer ${bearer}`;
              this.lastCredential = bearer;
            }
            done({ requestHeaders: headers });
          },
          () => done({ requestHeaders: headers }),
        );
        return;
      }
      // Never let the credential reach another origin (a redirect keeps the headers it had).
      if (auth && this.lastCredential && headers[auth] === `Bearer ${this.lastCredential}`) delete headers[auth];
      done({ requestHeaders: headers });
    });
    ses.setPermissionRequestHandler((wc, permission, cb, details) => {
      if (permission === "clipboard-sanitized-write") return cb(true);
      if (permission === "media") {
        const types = (details as { mediaTypes?: string[] }).mediaTypes ?? [];
        const entry = this.entryOf(wc);
        if (!entry || !entry.origins.has(originOf(details.requestingUrl)) || types.length === 0 || types.some((t) => t !== "audio")) return cb(false);
        void this.microphone().then(cb, () => cb(false));
        return;
      }
      cb(false);
    });
    ses.setPermissionCheckHandler((wc, permission, origin, details) => {
      if (permission === "clipboard-sanitized-write") return true;
      if (permission === "media" && (details as { mediaType?: string }).mediaType === "audio") {
        const entry = wc ? this.entryOf(wc) : undefined;
        return !!entry && entry.origins.has(originOf(origin)) && this.micStatus() === "granted";
      }
      return false;
    });
    ses.setDevicePermissionHandler(() => false);
    ses.on("will-download", (_e, item) => {
      item.setSavePath(freePath(this.o.downloads(), item.getFilename()));
      this.o.log(`app view: download to ${this.o.downloads()}`);
    });
  }

  /** Show an app at its address in the window (a new view, or the one kept alive). */
  open(win: BrowserWindow, id: string, address: string, space: SpaceForViews): void {
    if (win.isDestroyed()) return;
    if (this.win && this.win !== win) this.reset();
    this.win = win;
    if (this.space && this.space.origin !== space.origin) this.reset();
    this.space = space;
    let entry = this.entries.get(id);
    if (entry && entry.address !== address) {
      this.close(id);
      entry = undefined;
    }
    if (!entry) entry = this.create(id, address, space.origin);
    this.active = id;
    const e = evict(touch(this.order, id), this.o.keep ?? 3);
    this.order = e.order;
    for (const old of e.close) this.close(old);
    this.layout();
    this.push();
  }

  /** The page's rectangle under the app bar (null: hide). */
  setBounds(rect: Rect | null): void {
    // The page measures in CSS pixels; the window's zoom (1 unless changed) turns them into DIPs.
    const z = this.win && !this.win.isDestroyed() ? this.win.webContents.getZoomFactor() : 1;
    this.rect = rect && z !== 1 ? { x: rect.x * z, y: rect.y * z, width: rect.width * z, height: rect.height * z } : rect;
    this.layout();
  }

  /** The page left the app: detach the view, keep it alive. */
  hide(): void {
    this.active = null;
    this.layout();
  }

  get activeId(): string | null {
    return this.active;
  }

  command(c: AppCommand): void {
    const entry = this.active ? this.entries.get(this.active) : undefined;
    if (!entry || !this.alive(entry)) return;
    const wc = entry.view.webContents;
    if (c === "back" && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
    else if (c === "forward" && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
    else if (c === "reload") {
      if (entry.problem) {
        // A load that never committed reloads what was tried, else the app's address.
        const again = entry.pending ?? (wc.getURL() || entry.address);
        entry.problem = null;
        this.layout();
        void wc.loadURL(again).catch(() => {});
      } else wc.reload();
    } else if (c === "browser") {
      // The page as it is, when it is on the app's own origin (another origin, the gateway's, has no session in the browser).
      const now = wc.getURL();
      const appOrigin = originOf(entry.address);
      this.o.openExternal(appOrigin && originOf(now) === appOrigin && appOrigin !== this.space?.origin ? now : entry.address);
    }
    this.push();
  }

  /** Cmd/Ctrl+R, [ and ] while an app is shown and the window's own page has focus. */
  keys(wc: WebContents): void {
    wc.on("before-input-event", (e, input) => {
      if (!this.active) return;
      const k = viewKey({ type: input.type, key: input.key, meta: input.meta, control: input.control, alt: input.alt, shift: input.shift }, this.o.platform);
      if (!k) return;
      e.preventDefault();
      this.command(k);
    });
  }

  /** Close every view (the Space changed, the window closed). */
  reset(): void {
    for (const id of [...this.entries.keys()]) this.close(id);
    this.order = [];
    this.active = null;
  }

  /** The theme changed: the ground behind a loading page follows. */
  retheme(): void {
    for (const e of this.entries.values()) if (this.alive(e)) e.view.setBackgroundColor(this.o.background());
  }

  /** The shown view's picture and where it sits, for a screenshot (capturePage of the window leaves it out). */
  async capture(): Promise<{ image: NativeImage; rect: Rect } | null> {
    const entry = this.active ? this.entries.get(this.active) : undefined;
    if (!entry || this.attached !== entry.view || !this.alive(entry)) return null;
    return { image: await entry.view.webContents.capturePage(), rect: entry.view.getBounds() };
  }

  /** A view is attached over the page now. */
  showsView(): boolean {
    return !!this.attached;
  }

  /** The developer drive: the shown view's contents (to prove what a page can and cannot do). */
  activeContents(): WebContents | null {
    const entry = this.active ? this.entries.get(this.active) : undefined;
    return entry && this.alive(entry) ? entry.view.webContents : null;
  }

  private entryOf(wc: WebContents): Entry | undefined {
    for (const e of this.entries.values()) if (this.alive(e) && e.view.webContents === wc) return e;
    return undefined;
  }

  private create(id: string, address: string, spaceOrigin: string): Entry {
    const view = new WebContentsView({
      webPreferences: {
        partition: APP_PARTITION,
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
    const entry: Entry = { id, address, view, origins: new Origins(spaceOrigin, address), pending: address, loading: true, problem: null };
    this.entries.set(id, entry);
    const wc = view.webContents;
    const external = (url: string) => this.o.openExternal(url);

    wc.on("will-navigate", (e) => {
      const where = navigationDecision(e.url, entry.origins);
      if (where === "view") return;
      e.preventDefault();
      if (where === "external") external(e.url);
    });
    wc.on("will-redirect", (e) => {
      if (!e.isMainFrame) return;
      const d = redirectDecision(entry.pending, e.url, entry.origins);
      if (d.learn) entry.origins.learn(e.url);
      if (d.where === "view") {
        entry.pending = e.url;
        return;
      }
      e.preventDefault();
      if (d.where === "external") external(e.url);
    });
    wc.on("did-start-navigation", (e) => {
      if (e.isMainFrame && !e.isSameDocument) entry.pending = e.url;
    });
    wc.setWindowOpenHandler(({ url }) => {
      const where = popupDecision(url, entry.origins);
      if (where === "view") void wc.loadURL(url).catch(() => {});
      else if (where === "external") external(url);
      return { action: "deny" };
    });
    wc.on("will-attach-webview", (e) => e.preventDefault());
    wc.on("did-start-loading", () => {
      entry.loading = true;
      this.push(entry);
    });
    wc.on("did-stop-loading", () => {
      entry.loading = false;
      this.push(entry);
    });
    wc.on("did-navigate", (_e, url, status) => {
      entry.problem = this.space ? responseProblem(url, status, this.space.origin) : null;
      if (entry.problem) this.o.log(`app view: ${id} answered ${status}`);
      this.layout();
      this.push(entry);
    });
    wc.on("did-navigate-in-page", () => this.push(entry));
    wc.on("did-fail-load", (_e, code, description, _url, isMainFrame) => {
      if (!isMainFrame) return;
      const p = failProblem(code);
      if (!p) return;
      this.o.log(`app view: ${id} failed to load (${code} ${description})`);
      entry.problem = p;
      entry.loading = false;
      this.layout();
      this.push(entry);
    });
    wc.on("render-process-gone", (_e, d) => {
      this.o.log(`app view: ${id} page process gone (${d.reason})`);
      entry.problem = "error";
      this.layout();
      this.push(entry);
    });
    this.keys(wc);
    void wc.loadURL(address).catch(() => {});
    return entry;
  }

  /**
   * Close one view. Idempotent and safe at any point of a teardown: the window, its content view and
   * the view's contents may already be destroyed (the window closing destroys its children), so
   * every step checks first and a failure of one step never stops the others.
   */
  private close(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    this.order = this.order.filter((x) => x !== id);
    if (this.active === id) this.active = null;
    if (this.attached === entry.view) {
      this.attached = null;
      this.detach(entry.view);
    }
    try {
      const wc = entry.view.webContents;
      if (wc && !wc.isDestroyed()) wc.close();
    } catch (e) {
      this.o.log(`app view: closing ${id}: ${(e as Error).message}`);
    }
  }

  private detach(view: WebContentsView): void {
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    try {
      win.contentView.removeChildView(view);
    } catch (e) {
      this.o.log(`app view: detaching: ${(e as Error).message}`);
    }
  }

  /** The window is going away: forget it first, so nothing below touches it, then close every view. */
  windowClosed(win: BrowserWindow): void {
    if (this.win !== win) return;
    this.attached = null;
    this.win = null;
    this.reset();
  }

  private alive(entry: Entry): boolean {
    try {
      return this.entries.get(entry.id) === entry && !entry.view.webContents.isDestroyed();
    } catch {
      return false;
    }
  }

  /** Attach the shown view over the page's rectangle, or detach it (no app, no rectangle, an error state shown). */
  private layout(): void {
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    const entry = this.active ? this.entries.get(this.active) : undefined;
    const [width, height] = win.getContentSize();
    const r = entry && !entry.problem ? viewRect(this.rect, { width: width ?? 0, height: height ?? 0 }) : null;
    const want = entry && r ? entry.view : null;
    if (this.attached && this.attached !== want) {
      const old = this.attached;
      this.attached = null;
      this.detach(old);
    }
    if (want && r) {
      try {
        if (this.attached !== want) {
          win.contentView.addChildView(want);
          this.attached = want;
        }
        want.setBounds(r);
      } catch (e) {
        this.o.log(`app view: layout: ${(e as Error).message}`);
      }
    }
  }

  private push(entry?: Entry): void {
    const e = entry ?? (this.active ? this.entries.get(this.active) : undefined);
    if (!e || e.id !== this.active || !this.alive(e)) return;
    const h = e.view.webContents.navigationHistory;
    this.o.onState({ id: e.id, loading: e.loading, canGoBack: h.canGoBack(), canGoForward: h.canGoForward(), problem: e.problem });
  }

  private micStatus(): string {
    if (this.o.platform === "linux") return "granted";
    try {
      return systemPreferences.getMediaAccessStatus("microphone");
    } catch {
      return "unknown";
    }
  }

  /** The system's microphone permission, asked for on macOS the first time. */
  private async microphone(): Promise<boolean> {
    const s = this.micStatus();
    if (s === "granted") return true;
    if (s === "not-determined" && this.o.platform === "darwin") return systemPreferences.askForMediaAccess("microphone");
    return false;
  }
}

/** A free file name for a download in the folder. */
export const freePath = (dir: string, name: string) => join(dir, downloadName(name, (n) => existsSync(join(dir, n))));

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
