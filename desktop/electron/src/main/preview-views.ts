/**
 * The Develop page's Preview in the client (docs/electron-desktop.md#the-develop-preview): one
 * `WebContentsView` per develop session, owned here and laid over the place the panel's Preview tab
 * reports, so any page shows (one that refuses frames too), an element of any page can be picked,
 * and the page can be captured. The rules are src/shared/preview.ts.
 *
 * The previewed page is untrusted code. It runs in a session of its own per Space
 * (`persist:preview-<space>`: a dev site's sign-in survives, the Space's cookies are never there),
 * sandboxed, with context isolation, no Node, no preload and no webview, every permission refused,
 * downloads and new windows sent to the system browser, certificate errors never bypassed, only
 * http(s) (and ws) requests, never the Space's own origin or its ports on loopback, and loopback
 * only when the Space is on this computer or the person typed the address here.
 *
 * A native view always draws over the window's page. So the view is on the window only while the
 * panel's place for it is clear; when a dialog or menu of the panel, or a card of the window's page,
 * comes over that place, the panel is handed a picture of the page and draws it there, and the view
 * leaves the window once the picture is drawn (`freeze`); it comes back before the picture goes.
 */
import { readFile } from "node:fs/promises";
import { type BrowserWindow, type Session, session as electronSession, type WebContents, WebContentsView } from "electron";
import { MAX_CHAT_IMAGE_BYTES } from "../../../../src/space/agents/images.ts";
import { cleanPick } from "../../../../src/space/develop/preview-rules.ts";
import { type NativeCommand, type NativeEvent, type NativeLog, type NativePlace, type NativeShot, type NativeView, logCounts, pushLog } from "../../../../src/space/develop/preview-native.ts";
import { GESTURE_MS } from "../shared/app-view.ts";
import { safeExternalUrl } from "../shared/platform.ts";
import { consoleLog, elementShot, type Emulation, evict, FREEZE_WAIT_MS, PickGate, type PreviewCheck, type PreviewMode, type PreviewSpace, previewAddress, previewLayout, previewMode, previewRequest, refusedLog, requestLog } from "../shared/preview.ts";
import { jpegWithin } from "./voice-system.ts";

/** The isolated world the picker runs in: not the page's (0), nor Electron's preload world (999). */
export const PICK_WORLD = 1207;

/** Inputs that count as the person's gesture for a new window. */
const GESTURE_INPUTS = new Set(["mouseDown", "mouseUp", "keyDown", "rawKeyDown", "char", "gestureTap", "touchStart", "touchEnd"]);

type Entry = {
  key: string;
  conn: string;
  session: number;
  view: WebContentsView;
  space: PreviewSpace;
  place: NativePlace | null;
  shell: "clear" | "covered" | "hidden";
  mode: PreviewMode;
  onWindow: boolean;
  /** A picture of the page is drawn in the panel (the view is off the window, or about to leave). */
  frozen: boolean;
  /** The view leaves once the panel says it drew the picture, or after `FREEZE_WAIT_MS`. */
  thawed?: () => void;
  emulation: string;
  /** The person typed a loopback address into this view: loopback stays allowed in it. */
  loopbackOk: boolean;
  logs: NativeLog[];
  gate: PickGate;
  failed: string | null;
  input: number;
};

export type PreviewViewsOptions = {
  log(line: string): void;
  /** A link or a download leaving the preview: the system browser (index.ts `external`, nothing in a test run). */
  openExternal(url: string): void;
  /** A page objects to a navigation (unsaved changes): whether it goes on. */
  leave(name: string): boolean;
  background(): string;
  quiet: boolean;
  /** The picker's bundle (dist/preview-pick.js). */
  pickScript(): Promise<string>;
  win(): BrowserWindow | null;
  /** The client's gates for a Space's views: its panel on show, no app's tab in front, the window shown. */
  gates(conn: string): { selected: boolean; appInFront: boolean; windowShown: boolean };
  /** An event for a Space's panel frame (the window's page hands it on). */
  push(conn: string, event: NativeEvent): void;
  /** Chromium's own user agent, without Electron's or the client's tokens. */
  userAgent(): string;
};

export const previewPartition = (conn: string) => `persist:preview-${conn.toLowerCase()}`;

export class PreviewViews {
  private readonly entries = new Map<string, Entry>();
  private readonly lastShown = new Map<string, number>();
  private readonly sessions = new Set<Session>();
  /** Each Space's panel document: another one is the panel loaded again, which forgets its views. */
  private readonly docs = new Map<string, number>();
  /** Permissions pages asked for, once each per origin: the list a later decision starts from. */
  readonly asked = new Set<string>();
  private watched = new WeakSet<BrowserWindow>();
  private script: Promise<string> | null = null;

  constructor(private readonly o: PreviewViewsOptions) {}

  private keyOf = (conn: string, session: number) => `${conn.toLowerCase()}:${session}`;

  private find(conn: string, session: number): Entry | undefined {
    return this.entries.get(this.keyOf(conn, session));
  }

  /** The panel's Preview tab opened: the panel document says who it is (another one forgets the Space's views). */
  hello(conn: string, doc: number): void {
    const key = conn.toLowerCase();
    const was = this.docs.get(key);
    this.docs.set(key, doc);
    if (was !== undefined && was !== doc) this.forget(conn, false);
  }

  /** The session's view, made when it has none; its state. */
  show(conn: string, session: number, space: PreviewSpace): NativeView {
    let e = this.find(conn, session);
    if (e && this.alive(e)) e.space = space;
    else e = this.create(conn, session, space);
    this.lastShown.set(e.key, Date.now());
    for (const k of evict(this.lastShown, e.key)) {
      const old = this.entries.get(k);
      if (old) this.destroy(old);
    }
    return this.viewOf(e);
  }

  go(conn: string, session: number, raw: string, typed: boolean): PreviewCheck {
    const e = this.find(conn, session);
    if (!e || !this.alive(e)) return { ok: false, reason: "invalid" };
    const c = previewAddress(raw, { space: e.space, typed });
    if (!c.ok) return c;
    if (c.loopback && typed) e.loopbackOk = true;
    e.failed = null;
    void e.view.webContents.loadURL(c.url).catch(() => {});
    this.apply(e);
    return c;
  }

  command(conn: string, session: number, c: NativeCommand): void {
    const e = this.find(conn, session);
    if (!e || !this.alive(e)) return;
    const wc = e.view.webContents;
    const h = wc.navigationHistory;
    if (c === "back" && h.canGoBack()) h.goBack();
    else if (c === "forward" && h.canGoForward()) h.goForward();
    else if (c === "reload") {
      if (e.failed) {
        e.failed = null;
        this.apply(e);
        const at = wc.getURL();
        if (at && !at.startsWith("chrome-error:")) void wc.loadURL(at).catch(() => {});
        else wc.reload();
      } else wc.reload();
    } else if (c === "stop") wc.stop();
    else if (c === "browser") {
      const url = safeExternalUrl(wc.getURL());
      if (url) this.o.openExternal(url);
    } else if (c === "devtools") {
      if (wc.isDevToolsOpened()) wc.devToolsWebContents?.focus();
      else wc.openDevTools({ mode: "detach", activate: true });
    }
    this.tell(e);
  }

  /** Where the panel wants the page (the window page's coordinates), and whether something of the window's page is over it. */
  place(conn: string, session: number, place: NativePlace, shell: Entry["shell"]): void {
    const e = this.find(conn, session);
    if (!e || !this.alive(e)) return;
    e.place = place;
    e.shell = shell;
    if (place.rect) this.lastShown.set(e.key, Date.now());
    this.watchWindow();
    this.apply(e);
  }

  /** Every view's gates again: the window, the Space on show, an app's tab in front. */
  refresh(): void {
    for (const e of this.entries.values()) this.apply(e);
  }

  /** The panel drew the picture: the view may leave. */
  frozenDrawn(conn: string, session: number): void {
    const e = this.find(conn, session);
    e?.thawed?.();
  }

  async pick(conn: string, session: number, on: boolean): Promise<boolean> {
    const e = this.find(conn, session);
    if (!e || !this.alive(e)) return false;
    const wc = e.view.webContents;
    if (!on) {
      if (e.gate.cancel()) {
        void wc.executeJavaScriptInIsolatedWorld(PICK_WORLD, [{ code: "globalThis.__spacePreviewPick?.stop()" }]).catch(() => {});
        this.tell(e);
      }
      return true;
    }
    if (e.mode !== "show" || e.failed) return false;
    const id = e.gate.press();
    this.tell(e);
    const code = await this.pickCode();
    if (!code) {
      e.gate.cancel();
      this.tell(e);
      return false;
    }
    wc.focus();
    wc.executeJavaScriptInIsolatedWorld(PICK_WORLD, [{ code: `${code}\n;globalThis.__spacePreviewPick.start()` }]).then(
      (raw: unknown) => {
        if (!e.gate.take(id)) return;
        this.tell(e);
        const element = raw ? cleanPick(raw) : null;
        this.o.push(e.conn, element ? { session: e.session, picked: element } : { session: e.session, cancelled: true });
      },
      () => {
        if (!e.gate.take(id)) return;
        this.tell(e);
        this.o.push(e.conn, { session: e.session, cancelled: true });
      },
    );
    return true;
  }

  /** The page as shown (or one element of it, found again by its selector and scrolled into view) as a picture for the composer. */
  async capture(conn: string, session: number, selector: string | null): Promise<NativeShot | null> {
    const e = this.find(conn, session);
    if (!e || !this.alive(e) || e.failed) return null;
    // Asked from a menu over the page: the view comes back once the menu has gone.
    for (let i = 0; i < 24 && !e.onWindow; i++) await new Promise((r) => setTimeout(r, 50));
    if (!e.onWindow) return null;
    await new Promise((r) => setTimeout(r, 100));
    const wc = e.view.webContents;
    const bounds = e.view.getBounds();
    let rect: { x: number; y: number; width: number; height: number } | undefined;
    if (selector) {
      const code = await this.pickCode();
      const box = code ? await wc.executeJavaScriptInIsolatedWorld(PICK_WORLD, [{ code: `${code}\n;globalThis.__spacePreviewPick.box(${JSON.stringify(selector)})` }]).catch(() => null) : null;
      if (!box || typeof box !== "object") return null;
      const b = box as { x: unknown; y: unknown; w: unknown; h: unknown };
      if (![b.x, b.y, b.w, b.h].every((v) => typeof v === "number" && Number.isFinite(v))) return null;
      const scale = this.scaleOf(e) * wc.getZoomFactor();
      const r = elementShot({ x: b.x as number, y: b.y as number, w: b.w as number, h: b.h as number }, scale, bounds);
      if (!r) return null;
      rect = r;
    }
    const img = await wc.capturePage(rect).catch(() => null);
    if (!img || img.isEmpty()) return null;
    const png = img.toPNG();
    let host = "page";
    try {
      host = new URL(wc.getURL()).host.replace(/[^\w.-]/g, "-") || "page";
    } catch {}
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
    if (png.length <= MAX_CHAT_IMAGE_BYTES) return { name: `preview-${host}-${stamp}.png`, mediaType: "image/png", data: png.toString("base64") };
    const jpeg = jpegWithin(img);
    return jpeg ? { name: `preview-${host}-${stamp}.jpg`, mediaType: "image/jpeg", data: Buffer.from(jpeg).toString("base64") } : null;
  }

  logs(conn: string, session: number): { page: string; logs: NativeLog[] } {
    const e = this.find(conn, session);
    return e && this.alive(e) ? { page: e.view.webContents.getURL(), logs: e.logs } : { page: "", logs: [] };
  }

  clearLogs(conn: string, session: number): void {
    const e = this.find(conn, session);
    if (!e) return;
    e.logs = [];
    this.tell(e);
  }

  /** A Space's views go (the panel loaded again, the Space removed); with `clear`, its preview data too. */
  forget(conn: string, clear: boolean): void {
    for (const e of [...this.entries.values()]) if (e.conn.toLowerCase() === conn.toLowerCase()) this.destroy(e);
    if (clear) void electronSession.fromPartition(previewPartition(conn)).clearStorageData().catch(() => {});
  }

  closeAll(): void {
    for (const e of [...this.entries.values()]) this.destroy(e);
  }

  /** The views open, for a driven flow and the log. */
  list(): { conn: string; session: number; url: string; mode: PreviewMode; onWindow: boolean; bounds: { x: number; y: number; width: number; height: number } | null }[] {
    return [...this.entries.values()].map((e) => ({ conn: e.conn, session: e.session, url: this.alive(e) ? e.view.webContents.getURL() : "", mode: e.mode, onWindow: e.onWindow, bounds: e.onWindow ? e.view.getBounds() : null }));
  }

  webContentsOf(conn: string, session: number): WebContents | null {
    const e = this.find(conn, session);
    return e && this.alive(e) ? e.view.webContents : null;
  }

  // ---------------------------------------------------------------- the view on the window

  private apply(e: Entry): void {
    const win = this.o.win();
    if (!win || win.isDestroyed() || !this.alive(e)) return;
    const g = this.o.gates(e.conn);
    const mode = previewMode({ place: e.place, shell: e.shell, ...g, failed: !!e.failed });
    e.mode = mode;
    if (mode === "show") {
      const [w, h] = win.getContentSize();
      const lay = e.place?.rect ? previewLayout(e.place.rect, e.place.width, win.webContents.getZoomFactor(), { width: w ?? 0, height: h ?? 0 }) : null;
      if (!lay) return this.off(e, false);
      e.thawed = undefined;
      this.emulate(e, lay.emulation);
      try {
        if (!e.onWindow) win.contentView.addChildView(e.view);
        e.onWindow = true;
        e.view.setBounds(lay.bounds);
      } catch (err) {
        this.o.log(`preview: layout: ${(err as Error).message}`);
      }
      // The picture goes once the view is back in front of it.
      if (e.frozen) {
        e.frozen = false;
        setTimeout(() => this.o.push(e.conn, { session: e.session, frozen: null }), 50);
      }
      return;
    }
    if (mode === "freeze") return void this.freeze(e);
    this.off(e, true);
  }

  /** The view leaves the window; with `drop`, the panel lets go of any picture of it. */
  private off(e: Entry, drop: boolean): void {
    e.thawed = undefined;
    const win = this.o.win();
    if (e.onWindow && win && !win.isDestroyed()) {
      try {
        win.contentView.removeChildView(e.view);
      } catch {}
    }
    e.onWindow = false;
    if (drop && e.frozen) {
      e.frozen = false;
      this.o.push(e.conn, { session: e.session, frozen: null });
    }
  }

  /** Something is over the view's place: the panel draws the page's picture there, then the view leaves. */
  private async freeze(e: Entry): Promise<void> {
    if (!e.onWindow || e.thawed) return;
    let left = false;
    const leave = () => {
      if (left) return;
      left = true;
      // A change since (the cover gone) already put the view back.
      if (e.mode === "freeze") this.off(e, false);
    };
    e.thawed = leave;
    const shot = await Promise.race([e.view.webContents.capturePage().catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 600))]);
    this.o.log(`preview: session ${e.session} covered: ${shot && !shot.isEmpty() ? "its picture drawn in its place" : "no picture"}`);
    if (e.thawed !== leave || e.mode !== "freeze") return;
    if (!shot || shot.isEmpty()) return leave();
    e.frozen = true;
    this.o.push(e.conn, { session: e.session, frozen: shot.toDataURL() });
    setTimeout(leave, FREEZE_WAIT_MS);
  }

  private emulate(e: Entry, em: Emulation | null): void {
    const key = em ? `${em.width}x${em.height}@${em.scale.toFixed(4)}` : "";
    if (key === e.emulation) return;
    e.emulation = key;
    const wc = e.view.webContents;
    if (!em) return wc.disableDeviceEmulation();
    wc.enableDeviceEmulation({ screenPosition: "mobile", screenSize: { width: em.width, height: em.height }, viewPosition: { x: 0, y: 0 }, deviceScaleFactor: 0, viewSize: { width: em.width, height: em.height }, scale: em.scale });
  }

  private scaleOf(e: Entry): number {
    const m = /@([\d.]+)$/.exec(e.emulation);
    return m ? Number(m[1]) : 1;
  }

  private watchWindow(): void {
    const win = this.o.win();
    if (!win || this.watched.has(win)) return;
    this.watched.add(win);
    const again = () => setTimeout(() => this.refresh(), 0);
    for (const ev of ["show", "hide", "minimize", "restore", "resize"] as const) win.on(ev as "show", again);
    win.webContents.on("zoom-changed", again);
    win.on("closed", () => this.closeAll());
  }

  // ---------------------------------------------------------------- one view

  private create(conn: string, session: number, space: PreviewSpace): Entry {
    const ses = this.sessionOf(conn);
    const view = new WebContentsView({
      webPreferences: {
        session: ses,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        nodeIntegrationInWorker: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
        spellcheck: false,
        navigateOnDragDrop: false,
        safeDialogs: true,
        backgroundThrottling: !this.o.quiet,
        devTools: true,
      },
    });
    view.setBackgroundColor(this.o.background());
    const e: Entry = { key: this.keyOf(conn, session), conn, session, view, space, place: null, shell: "clear", mode: "hide", onWindow: false, frozen: false, emulation: "", loopbackOk: false, logs: [], gate: new PickGate(), failed: null, input: 0 };
    this.entries.set(e.key, e);
    this.rules(e, view.webContents);
    this.o.log(`preview: view for session ${session} of ${conn}`);
    return e;
  }

  private rules(e: Entry, wc: WebContents): void {
    const note = (line: NativeLog | null) => {
      if (!line) return;
      e.logs = pushLog(e.logs, line);
      this.tell(e);
    };
    // Every navigation of the page and its frames: the same rule as its requests.
    const guard = (ev: { url: string; preventDefault(): void }) => {
      const why = previewRequest(ev.url, { space: e.space, loopbackOk: e.loopbackOk });
      if (!why) return;
      ev.preventDefault();
      this.o.log(`preview: session ${e.session} navigation refused (${why})`);
      note(refusedLog(ev.url, why, Date.now()));
    };
    wc.on("will-navigate", guard);
    wc.on("will-frame-navigate", guard);
    wc.on("will-redirect", guard);
    wc.on("will-attach-webview", (ev) => ev.preventDefault());
    wc.on("will-prevent-unload", (ev) => {
      if (this.o.leave(wc.getTitle() || wc.getURL())) ev.preventDefault();
    });
    wc.on("input-event", (_ev, i) => {
      if (GESTURE_INPUTS.has(i.type)) e.input = Date.now();
    });
    // New windows: the system browser after the person's click, as for any other site; nothing without one.
    wc.setWindowOpenHandler((d) => {
      const url = safeExternalUrl(d.url);
      if (url && /^https?:/i.test(url) && Date.now() - e.input < GESTURE_MS) {
        this.o.log(`preview: session ${e.session} new window → browser`);
        this.o.openExternal(url);
      }
      return { action: "deny" };
    });
    // A certificate error is never let through (Chromium's own answer, said here so it is plain).
    wc.on("certificate-error", (ev, url, error, _cert, cb) => {
      ev.preventDefault();
      cb(false);
      note(requestLog({ url, method: "GET", error: `net::${error.replace(/^net::/, "")}` }, Date.now()));
    });
    wc.on("did-start-navigation", (d) => {
      if (!d.isMainFrame || d.isSameDocument) return;
      if (e.gate.cancel()) this.o.push(e.conn, { session: e.session, cancelled: true });
      // A new load after a failed one: shown again (a failure hides it once more).
      if (e.failed) {
        e.failed = null;
        this.apply(e);
      }
      this.tell(e);
    });
    wc.on("did-start-loading", () => this.tell(e));
    wc.on("did-stop-loading", () => this.tell(e));
    wc.on("did-navigate", () => this.tell(e));
    wc.on("did-navigate-in-page", () => this.tell(e));
    wc.on("page-title-updated", () => this.tell(e));
    wc.on("did-fail-load", (_ev, code, description, _url, isMainFrame) => {
      // -3 is a load replaced by another.
      if (!isMainFrame || code === -3) return;
      e.failed = description || `error ${code}`;
      this.apply(e);
      this.tell(e);
    });
    wc.on("render-process-gone", (_ev, d) => {
      e.failed = `crashed (${d.reason})`;
      e.gate.cancel();
      this.apply(e);
      this.tell(e);
    });
    wc.on("console-message", (d) => note(consoleLog({ level: d.level, message: d.message, sourceId: d.sourceId, lineNumber: d.lineNumber }, Date.now())));
  }

  /** The Space's preview session: made once, with every guard on. */
  private sessionOf(conn: string): Session {
    const ses = electronSession.fromPartition(previewPartition(conn));
    if (this.sessions.has(ses)) return ses;
    this.sessions.add(ses);
    ses.setUserAgent(this.o.userAgent());
    ses.setSpellCheckerEnabled(false);
    // Every permission refused; what was asked is kept for a later decision.
    ses.setPermissionRequestHandler((wc, permission, cb, details) => {
      const origin = (() => {
        try {
          return new URL(details.requestingUrl || wc.getURL()).origin;
        } catch {
          return "?";
        }
      })();
      const k = `${origin} ${permission}`;
      if (!this.asked.has(k)) {
        this.asked.add(k);
        this.o.log(`preview: ${origin} asked for ${permission}: refused`);
      }
      cb(false);
    });
    ses.setPermissionCheckHandler(() => false);
    ses.setDevicePermissionHandler(() => false);
    ses.setDisplayMediaRequestHandler((_req, cb) => cb({}));
    // A download: the system browser, as any other site's file (the client keeps no preview file).
    ses.on("will-download", (ev, item, wc) => {
      ev.preventDefault();
      const url = safeExternalUrl(item.getURL());
      const e = this.byContents(wc?.id);
      if (url && /^https?:/i.test(url)) this.o.openExternal(url);
      this.o.log(`preview: a download ${url ? "sent to the browser" : "refused"}`);
      if (e) {
        e.logs = pushLog(e.logs, { kind: "request", text: `download ${url ? "sent to the system browser" : "refused"}: ${item.getFilename().slice(0, 200)}`, source: "", at: Date.now() });
        this.tell(e);
      }
    });
    const loopbackOk = (id: number | undefined) => {
      const e = this.byContents(id);
      if (e) return e.loopbackOk;
      // A service worker has no page: as loose as the loosest view of this Space.
      return [...this.entries.values()].some((x) => x.conn.toLowerCase() === conn.toLowerCase() && x.loopbackOk);
    };
    const spaceOf = (id: number | undefined): PreviewSpace | null => this.byContents(id)?.space ?? [...this.entries.values()].find((x) => x.conn.toLowerCase() === conn.toLowerCase())?.space ?? null;
    ses.webRequest.onBeforeRequest((d, cb) => {
      const space = spaceOf(d.webContentsId);
      // No view of this Space to say what its Space is: nothing loads.
      if (!space) return cb({ cancel: true });
      const why = previewRequest(d.url, { space, loopbackOk: loopbackOk(d.webContentsId) });
      if (!why) return cb({});
      const e = this.byContents(d.webContentsId);
      const line = refusedLog(d.url, why, Date.now());
      if (e && line) {
        e.logs = pushLog(e.logs, line);
        this.tell(e);
      }
      cb({ cancel: true });
    });
    ses.webRequest.onCompleted((d) => {
      const e = this.byContents(d.webContentsId);
      const line = e ? requestLog({ url: d.url, method: d.method, statusCode: d.statusCode }, Date.now()) : null;
      if (e && line) {
        e.logs = pushLog(e.logs, line);
        this.tell(e);
      }
    });
    ses.webRequest.onErrorOccurred((d) => {
      const e = this.byContents(d.webContentsId);
      const line = e ? requestLog({ url: d.url, method: d.method, error: d.error }, Date.now()) : null;
      if (e && line) {
        e.logs = pushLog(e.logs, line);
        this.tell(e);
      }
    });
    return ses;
  }

  private byContents(id: number | undefined): Entry | undefined {
    if (id === undefined) return undefined;
    for (const e of this.entries.values()) if (this.alive(e) && e.view.webContents.id === id) return e;
    return undefined;
  }

  private viewOf(e: Entry): NativeView {
    const wc = e.view.webContents;
    const url = wc.getURL();
    return { url: url.startsWith("chrome-error:") ? "" : url, title: wc.getTitle(), loading: wc.isLoading(), canGoBack: wc.navigationHistory.canGoBack(), canGoForward: wc.navigationHistory.canGoForward(), failed: e.failed, picking: e.gate.picking, counts: logCounts(e.logs) };
  }

  private pending = new Set<Entry>();
  /** The panel is told the view's state, at most once a tick. */
  private tell(e: Entry): void {
    if (this.pending.has(e)) return;
    this.pending.add(e);
    setTimeout(() => {
      this.pending.delete(e);
      if (this.alive(e)) this.o.push(e.conn, { session: e.session, view: this.viewOf(e) });
    }, 0);
  }

  private pickCode(): Promise<string> {
    this.script ??= this.o.pickScript().catch((err) => {
      this.o.log(`preview: the picker: ${(err as Error).message}`);
      this.script = null;
      return "";
    });
    return this.script;
  }

  private alive(e: Entry): boolean {
    try {
      return !e.view.webContents.isDestroyed();
    } catch {
      return false;
    }
  }

  private destroy(e: Entry): void {
    this.entries.delete(e.key);
    this.lastShown.delete(e.key);
    this.off(e, true);
    try {
      if (!e.view.webContents.isDestroyed()) e.view.webContents.close();
    } catch {}
    this.o.log(`preview: closed the view of session ${e.session}`);
  }
}

/** The picker's bundle beside the main process's. */
export const readPickScript = (path: string) => readFile(path, "utf8");
