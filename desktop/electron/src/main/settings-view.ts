/**
 * The client's settings over the new shell's Settings page (docs/electron-desktop.md#settings-in-the-shell):
 * one view of the client's own renderer (src/renderer/settings/), with the bridge for the settings'
 * channels, laid over the content area the page keeps for it (src/shared/settings-view.ts). The
 * page only says which section is open and where the area is; its word is checked, the view stays
 * inside the page's view and whole, and it goes as soon as the page navigates, ends, covers the
 * area with something of its own, or is no longer in front (src/main/views.ts tells).
 *
 * The view stands there clear and takes no press until its page has drawn the section, ground and
 * all, in one frame; what the shell's page had there stays until then. It leaves at once, put aside
 * past the window's edge, where it draws nothing, so it never comes back with an old picture; taken
 * off the window instead, its page would be slowed as a hidden one and late the next time.
 */
import { type BrowserWindow, type NativeImage, type WebContents, WebContentsView } from "electron";
import { crashReload } from "../core/navigation.ts";
import { type Rect, type ViewKey, viewKey } from "../shared/app-view.ts";
import type { ClientSection, ShellHosts } from "../shared/client-settings.ts";
import type { Platform } from "../shared/platform.ts";
import { isSettingsUrl, SETTINGS_URL } from "../shared/scheme.ts";
import { dropsInput, edgeScript, givenScript, moved, placeRect, type PlaceSay, placeScript, readPlace, type SectionItem, type SettingsPlace, type SettingsShow, type ShellKey, shellKey } from "../shared/settings-view.ts";
import { isShellPage } from "../shared/shell-page.ts";
import { composeShot } from "./compose.ts";
import { push } from "./ipc.ts";

/** The shell's view in front, as views.ts has it on the window. */
export type ShellFront = { win: BrowserWindow; wc: WebContents; bounds: Rect };

export type SettingsViewOptions = {
  preload: string;
  platform: Platform;
  devTools: boolean;
  quiet: boolean;
  log: (line: string) => void;
  /** The group's title over the sections, in the client's language. */
  title: () => string;
  /** A key of the window or of the page around the view, pressed in it. */
  onKey: (key: ViewKey | ShellKey) => void;
  openExternal: (url: string) => void;
  /** Another section is on show, or none. */
  onChange: () => void;
};

/** A page of the shell and what it last said. `doc` counts its documents; `loaded` is when the one there was ready; `tab` when Tab was last pressed in it. */
type Page = { wc: WebContents; space: string; doc: number; loaded: number; say: PlaceSay; tab: number };

const NOTHING: PlaceSay = { hosts: false, place: null };
/** A page that has not said it has a place this long after it was ready is an older Server's. */
const HOSTS_MS = 1500;
/** The shell waits no longer than this for the view's page to load. */
const LOAD_MS = 600;
/** How far from the window's edge the view is put aside. */
const ASIDE = 100;
/** The page is told of the section over it once the window has surely drawn it: it takes away what stood there then. */
const SEEN_MS = 120;
/** The keyboard follows the page's word into the view only right after a Tab in the page. */
const TAB_MS = 500;

export class SettingsView {
  private readonly pages = new Map<number, Page>();
  private items: SectionItem[] = [];
  private front: ShellFront | null = null;
  private view: WebContentsView | null = null;
  /** The view is over the page, else put aside. */
  private over = false;
  private win: BrowserWindow | null = null;
  private asked: SettingsShow | null = null;
  private turns = 0;
  private loaded = Promise.withResolvers<void>();
  private shown: ClientSection | null = null;
  private place: SettingsPlace | null = null;
  private movedAt = 0;
  /** The keyboard was last in the view, not in the page around it. */
  private within = false;
  private crashes: number[] = [];

  constructor(private readonly o: SettingsViewOptions) {}

  /** The view's page, the one page beside the window's that may call the settings' channels. */
  page(): WebContents | null {
    const wc = this.view?.webContents;
    return wc && !wc.isDestroyed() ? wc : null;
  }

  /** The section on show. */
  get section(): ClientSection | null {
    return this.shown;
  }

  setItems(items: SectionItem[]): void {
    this.items = items;
    this.tellAll();
  }

  /** Every page of the shell in the window's place is followed; `space` is its Space's address. */
  follow(wc: WebContents, space: string): void {
    const page: Page = { wc, space, doc: 0, loaded: 0, say: NOTHING, tab: 0 };
    this.pages.set(wc.id, page);
    const id = wc.id;
    const gone = () => {
      page.doc++;
      page.loaded = 0;
      page.say = NOTHING;
      this.lay();
    };
    wc.on("did-navigate", () => {
      gone();
      this.tell(page);
    });
    wc.on("dom-ready", () => {
      page.loaded = Date.now();
      this.tell(page);
      void this.listen(page, page.doc);
      this.foresee(page);
    });
    wc.on("did-navigate-in-page", () => this.foresee(page));
    // The page's own px stay the same then, so it has nothing new to say.
    wc.on("zoom-changed", () => setTimeout(() => this.lay(), 0));
    wc.on("render-process-gone", gone);
    wc.on("destroyed", () => {
      gone();
      this.pages.delete(id);
    });
    if (process.env.AI_SPACE_CONSOLE === "1") wc.on("console-message", (e) => console.error(`[shell] ${e.level}: ${e.message}`));
    wc.on("focus", () => {
      this.within = false;
    });
    wc.on("before-input-event", (_e, input) => {
      if (input.type === "keyDown" && input.key === "Tab") page.tab = Date.now();
    });
  }

  /** Whether that page has a place for the client's settings. */
  hosts(wc: WebContents | undefined): ShellHosts {
    const page = wc && this.pages.get(wc.id);
    if (!page) return "loading";
    if (page.say.hosts) return "hosts";
    return page.loaded && Date.now() - page.loaded > HOSTS_MS ? "none" : "loading";
  }

  /** Loads the view's page before the shell goes to its Settings, so the section is there as the page is; not for longer than a moment. */
  async prepare(): Promise<void> {
    this.ensure();
    await Promise.race([this.loaded.promise, new Promise((r) => setTimeout(r, LOAD_MS))]);
  }

  /** What is in front now; called on every change of the window's views. */
  under(front: ShellFront | null): void {
    this.front = front;
    this.lay();
  }

  /** The view's own calls (src/shared/ipc.ts `clientSettings.*`). */
  open(): SettingsShow | null {
    this.loaded.resolve();
    return this.asked;
  }
  onDrawn(turn: unknown): void {
    if (!this.asked || turn !== this.asked.turn || !this.over || this.shown === this.asked.section) return;
    this.movedAt = Date.now();
    this.shown = this.asked.section;
    setTimeout(() => this.tellAll(), SEEN_MS);
    this.o.onChange();
  }
  /** Tab leaves the view: the page's focus goes to its stop at that end, and the same Tab on from there. */
  async leave(edge: unknown): Promise<void> {
    const wc = this.front?.wc;
    if (!this.shown || !wc || (edge !== "start" && edge !== "end")) return;
    await wc.mainFrame.executeJavaScript(edgeScript(edge)).catch(() => {});
    if (wc.isDestroyed()) return;
    wc.focus();
    const modifiers: "shift"[] = edge === "start" ? ["shift"] : [];
    for (const type of ["keyDown", "keyUp"] as const) wc.sendInputEvent({ type, keyCode: "Tab", modifiers });
  }

  /** The window has the focus again: back in the view, when it was there. */
  focus(): boolean {
    if (!this.shown || !this.within) return false;
    this.page()?.focus();
    return true;
  }

  /** A picture of the shell with the view's drawn in where it stands. */
  async picture(shell: NativeImage, scale: number): Promise<NativeImage> {
    const wc = this.page();
    if (!this.shown || !wc || !this.front || !this.view) return shell;
    const r = this.view.getBounds();
    const { x, y } = this.front.bounds;
    const own = await wc.capturePage().catch(() => null);
    return own && !own.isEmpty() ? composeShot(shell, own, { ...r, x: r.x - x, y: r.y - y }, scale) : shell;
  }

  // ---------------------------------------------------------------- the page around it

  private tell(page: Page): void {
    if (!this.items.length || page.wc.isDestroyed() || !isShellPage(page.wc.getURL(), page.space)) return;
    const shown = page.wc === this.front?.wc ? this.shown : null;
    void page.wc.mainFrame.executeJavaScript(givenScript({ title: this.o.title(), items: this.items, shown })).catch(() => {});
  }
  private tellAll(): void {
    for (const p of this.pages.values()) this.tell(p);
  }

  private async listen(page: Page, doc: number): Promise<void> {
    let last: string | null = null;
    while (page.doc === doc && !page.wc.isDestroyed() && isShellPage(page.wc.getURL(), page.space)) {
      const answer: unknown = await page.wc.mainFrame.executeJavaScript(placeScript(last)).catch(() => null);
      if (page.doc !== doc || !Array.isArray(answer)) return;
      last = typeof answer[0] === "string" ? answer[0] : null;
      const was = page.say.place;
      page.say = readPlace(last);
      this.lay();
      const now = page.say.place;
      if (now && now.focus > (was?.focus ?? 0) && page.wc === this.front?.wc) this.enter(page, now.end);
    }
  }

  private enter(page: Page, end: boolean): void {
    if (!this.shown || Date.now() - page.tab > TAB_MS) return;
    this.page()?.focus();
    push(this.page(), "clientSettings.enter", end ? "end" : "start");
  }

  /** The page is at its Settings: the view's page loads now, so a section picked there is drawn at once. */
  private foresee(page: Page): void {
    if (/#\/settings(?:\/|$)/.test(page.wc.getURL())) this.ensure();
  }

  // ---------------------------------------------------------------- the view

  private ensure(): WebContentsView {
    if (this.view && !this.view.webContents.isDestroyed()) return this.view;
    const view = new WebContentsView({
      webPreferences: {
        preload: this.o.preload,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        sandbox: true,
        webSecurity: true,
        webviewTag: false,
        spellcheck: false,
        navigateOnDragDrop: false,
        scrollBounce: true,
        backgroundThrottling: !this.o.quiet,
        devTools: this.o.devTools,
      },
    });
    this.view = view;
    this.loaded = Promise.withResolvers<void>();
    view.setBackgroundColor("#00000000");
    const wc = view.webContents;
    if (process.env.AI_SPACE_CONSOLE === "1") wc.on("console-message", (e) => console.error(`[settings view] ${e.level}: ${e.message}`));
    const stay = (e: { url: string; preventDefault(): void }) => {
      if (!isSettingsUrl(e.url)) e.preventDefault();
    };
    wc.on("will-navigate", stay);
    wc.on("will-frame-navigate", stay);
    wc.on("will-redirect", stay);
    wc.on("will-attach-webview", (e) => e.preventDefault());
    wc.setWindowOpenHandler(({ url }) => {
      this.o.openExternal(url);
      return { action: "deny" };
    });
    wc.on("focus", () => {
      this.within = true;
    });
    wc.on("before-mouse-event", (e, mouse) => {
      if (dropsInput(mouse, this.still())) e.preventDefault();
    });
    wc.on("before-input-event", (e, input) => {
      if (dropsInput(input, this.still())) return e.preventDefault();
      const k = viewKey(input, this.o.platform) ?? shellKey(input, this.o.platform);
      if (!k) return;
      e.preventDefault();
      if (k === "k" || k === "b") this.front?.wc.focus();
      this.o.onKey(k);
    });
    wc.on("render-process-gone", (_e, d) => {
      this.o.log(`settings view: process gone (${d.reason})`);
      this.hide();
      if (this.win && !this.win.isDestroyed()) this.win.contentView.removeChildView(view);
      this.view = null;
      this.asked = null;
      wc.close();
      const next = crashReload(this.crashes, Date.now());
      if (!next) return;
      this.crashes = next.recent;
      setTimeout(() => this.lay(), next.delayMs);
    });
    // The zoom is kept for its address, which it has only now.
    wc.on("dom-ready", () => this.lay());
    void wc.loadURL(SETTINGS_URL).catch((e: Error) => this.o.log(`settings view: ${e.message}`));
    return view;
  }

  /** How long the view has stood still under the pointer, as itself. */
  private still(): number {
    return this.shown ? Date.now() - this.movedAt : 0;
  }

  private ask(section: ClientSection | null, narrow: boolean): void {
    this.asked = { section, narrow, turn: ++this.turns };
    push(this.page(), "clientSettings.show", this.asked);
  }

  private lay(): void {
    const f = this.front;
    const place = f && !f.wc.isDestroyed() ? (this.pages.get(f.wc.id)?.say.place ?? null) : null;
    const r = f && place ? placeRect(place, f.bounds, f.wc.getZoomFactor()) : null;
    if (!f || !place || !r || f.win.isDestroyed()) return this.hide();
    const view = this.ensure();
    if (moved(this.place, place)) this.movedAt = Date.now();
    this.place = place;
    const narrow = place.left === 0;
    // Over the page already, the section before stays until this one is drawn.
    if (this.asked?.section !== place.section || this.asked.narrow !== narrow) this.ask(place.section, narrow);
    const zoom = f.wc.getZoomFactor();
    if (view.webContents.getZoomFactor() !== zoom) view.webContents.setZoomFactor(zoom);
    view.setBounds(r);
    this.over = true;
    // The shell's own view is put on the window again now and then (views.ts), over this one.
    if (f.win.contentView.children.at(-1) !== view) f.win.contentView.addChildView(view);
    this.win = f.win;
  }

  private hide(): void {
    this.place = null;
    if (!this.over || !this.view) return;
    this.over = false;
    const focused = !!this.page()?.isFocused();
    const b = this.view.getBounds();
    this.view.setBounds({ ...b, x: -b.width - ASIDE });
    this.ask(null, this.asked?.narrow ?? false);
    const around = this.front?.wc;
    if (focused && around && !around.isDestroyed()) around.focus();
    if (!this.shown) return;
    this.shown = null;
    this.tellAll();
    this.o.onChange();
  }
}
