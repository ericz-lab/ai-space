/**
 * The floating ball (docs/electron-desktop.md#the-floating-ball; the Mac's Desktop/FloatingBall.swift):
 * a small round window over every app. Resting the pointer on it opens a dial of four sections
 * (Keep, Space Assistant, Todo and Design Studio by default; each Space sets its own in Settings,
 * and a section may be empty). A click on a section opens Quick Chat on its agent beside the ball;
 * a picture dropped on a section opens Quick Chat on it with the picture; a picture dropped on the
 * hub goes to Space Assistant the same way (this client has no picture-share flow). Drag the ball
 * to move it: its place is kept and held inside a display's work area, again when the displays
 * change. Right-click: Settings, Hide. It never takes the keyboard, and clicks outside what it
 * draws go through (src/main/overlay-window.ts).
 *
 * Quick Chat is another feature's (src/main/features/quick-chat.ts): the ball calls
 * `ctx.commands.run("quickChat.open", request)` (src/shared/floating-ball.ts `QuickChatRequest`,
 * Quick Chat's own `QuickChatOpen`).
 */
import { app, BrowserWindow, Menu, nativeTheme, screen } from "electron";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Catalogue, decodeCatalogue } from "../../core/catalogue.ts";
import { agentFor, dialCenter, resolveDial, setting } from "../../core/floating-ball.ts";
import {
  type BallSettings,
  ballCenter,
  ballRect,
  ballWindow,
  DIAL_DIAMETER,
  DIAL_WINDOW,
  DIAMETER,
  decodeImage,
  dialItems,
  dialWindow,
  displayAt,
  dragged,
  isDrag,
  isSlotValue,
  outsideDial,
  parseBallSettings,
  placeBall,
  type Point,
  type QuickChatRequest,
  hubRequest,
  SECTIONS,
  type Section,
  sectionRequest,
  slotChoices,
  slotValue,
  CLOSE_TICKS,
  ticksAway,
} from "../../shared/floating-ball.ts";
import { circleStrips, type OrnamentShot, overlaySupport, overlayUsable, parseOrnamentShot, type Rect } from "../../shared/overlay.ts";
import type { Ctx, Feature } from "../ctx.ts";
import { createOverlay, onCall, onMessage, passThrough, setInputShape, showOverlay } from "../overlay-window.ts";
import { desktopSelftest, selftestHooks } from "../selftest-hooks.ts";
import { driveBallFlicker } from "./ball-flicker.ts";

declare module "../../shared/ipc.ts" {
  interface Invokes {
    /** Settings › Floating Ball: show or hide it, or set one section of a Space (`value`: "" default, "-" none, an entry key). */
    "floatingBall.set": (patch: { enabled: boolean } | { space: string; section: string; value: string }) => Result<true>;
  }
}

/** What Settings › Floating Ball draws (`state.features.floatingBall`). */
export type BallPrefsView = {
  support: ReturnType<typeof overlaySupport>;
  enabled: boolean;
  space?: { id: string; name: string };
  sections: { section: Section; value: string; choices: { value: string; label: string }[] }[];
};

const NAME = "floatingBall";
const CATALOGUE_AGE_MS = 60_000;
const QUICK_CHAT = "quickChat.open";

export const floatingBallFeature: Feature = {
  name: NAME,
  register(ctx) {
    new FloatingBall(ctx).start();
  },
};

class FloatingBall {
  private win: BrowserWindow | null = null;
  private ready = false;
  /** The ball's top-left on the screen, as it stands now (while dragged too). */
  private origin: Point = { x: 0, y: 0 };
  private open = false;
  /** The window's bounds are the dial's (they follow `open` once the page has hidden what it drew, `reshape`). */
  private fitted = false;
  /** A change of the window's bounds waiting for the page to hide what it draws. */
  private morph: { id: number; timer: ReturnType<typeof setTimeout> } | null = null;
  private morphs = 0;
  private center: Point = { x: 0, y: 0 };
  private dragging = false;
  private press: { pressed: Point; start: Point; moved: boolean; timer: ReturnType<typeof setInterval> } | null = null;
  private watch: ReturnType<typeof setInterval> | null = null;
  private ticksOutside = 0;
  private readonly catalogues = new Map<string, { at: number; catalogue: Catalogue; loading?: boolean }>();
  private readonly support: ReturnType<typeof overlaySupport>;
  private readonly shot: OrnamentShot | undefined;
  /** What the window was last told: clicks through (forwarding), its input shape (Linux). The desktop self-test reads them. */
  private through: boolean | null = null;
  private lastShape: Rect[] | null = null;
  private presses = 0;

  constructor(private readonly ctx: Ctx) {
    this.support = overlaySupport(ctx.platform, process.env, process.argv);
    const s = parseOrnamentShot(process.argv);
    this.shot = s?.kind === "ball" ? s : undefined;
  }

  private get settings(): BallSettings {
    return parseBallSettings(this.ctx.settings.feature(NAME));
  }

  private save(patch: Partial<BallSettings>): Promise<void> {
    return this.ctx.settings.setFeature(NAME, { ...this.settings, ...patch });
  }

  private get wanted(): boolean {
    if (this.shot) return true;
    if (this.ctx.flags.screenshot) return false;
    return this.settings.enabled && overlayUsable(this.support);
  }

  start(): void {
    const { ctx } = this;
    ctx.ipc.handle("floatingBall.set", async (_e, patch) => {
      if (!patch || typeof patch !== "object") return { ok: false, error: "invalid" };
      if ("enabled" in patch && typeof patch.enabled === "boolean") {
        await this.save({ enabled: patch.enabled });
        return { ok: true, data: true };
      }
      if ("space" in patch && typeof patch.space === "string" && ctx.connections.get(patch.space) && SECTIONS.includes(patch.section as Section) && isSlotValue(patch.value)) {
        const s = this.settings;
        const id = ctx.connections.get(patch.space)!.id;
        await this.save({ slots: { ...s.slots, [id]: setting(patch.section as Section, patch.value || undefined, s.slots[id]) } });
        return { ok: true, data: true };
      }
      return { ok: false, error: "invalid" };
    });
    ctx.commands.register("floating-ball", () => void this.save({ enabled: !this.settings.enabled }));
    ctx.menu.add("space", { id: "floating-ball-toggle", label: () => ctx.i18n.t(this.settings.enabled ? "ballHide" : "ballShow") }, () => void this.save({ enabled: !this.settings.enabled }));

    ctx.settings.onChange((s, prev) => {
      if (JSON.stringify(s.features[NAME]) !== JSON.stringify(prev.features[NAME])) ctx.menu.rebuild();
      this.sync();
      this.push();
      this.publish();
    });
    ctx.spaces.onChange(() => {
      void this.catalogue();
      this.push();
      this.publish();
    });
    nativeTheme.on("updated", () => this.push());
    const replace = () => {
      if (!this.win || this.press) return;
      this.collapse();
      this.place();
    };
    screen.on("display-added", replace);
    screen.on("display-removed", replace);
    screen.on("display-metrics-changed", replace);
    this.publish();
    void this.catalogue();
    this.sync();
    if (desktopSelftest()) selftestHooks.ball = { win: () => this.win, again: () => (this.hide(), this.sync()), state: () => ({ open: this.fitted, through: this.through, shape: this.ctx.platform === "linux" ? this.lastShape : null, origin: this.origin, presses: this.presses, passes: [...this.passes] }) };
  }

  // ------------------------------------------------------------ the window

  private sync(): void {
    if (this.wanted && !this.win) this.show();
    else if (!this.wanted && this.win) this.hide();
  }

  private displays() {
    const all = screen.getAllDisplays();
    return { all, primary: screen.getPrimaryDisplay() };
  }

  /** The ball at its kept place, on a display that still has it. */
  private place(): void {
    const { all, primary } = this.displays();
    // The recorded open and close (dev/ball-flicker.ts): at the right edge, where the dial opens shifted inwards.
    const wa = primary.workArea;
    const saved = this.shot?.state === "flicker" ? { x: wa.x + wa.width - DIAMETER - 12, y: wa.y + 200 } : this.shot ? { x: wa.x + 40, y: wa.y + 40 } : this.settings.origin;
    this.origin = placeBall(saved, all, primary);
    // A change of bounds on its way (`reshape`) puts the window at the new place itself.
    if (this.win && !this.fitted && !this.morph) this.win.setBounds(ballWindow(this.origin));
    this.shape();
  }

  private show(): void {
    const { ctx } = this;
    this.place();
    const win = createOverlay({
      distDir: join(app.getAppPath(), "dist"),
      page: "ball.html",
      ...(this.shot && this.shot.state !== "flicker" ? { query: { shot: this.shot.state } } : {}),
      bounds: ballWindow(this.origin),
      platform: ctx.platform,
      support: this.support,
      quiet: !!ctx.flags.screenshot && this.shot?.state !== "flicker",
      devTools: ctx.flags.devtools,
    });
    this.win = win;
    this.ready = false;
    win.on("closed", () => {
      if (this.win === win) this.win = null;
      this.stopWatch();
    });
    onCall(win, "ball.ready", () => {
      this.ready = true;
      this.push();
      if (this.shot) void this.takeShot(this.shot);
      return true;
    });
    onCall(win, "ball.expand", (_e, dragging) => {
      this.expand(dragging === true);
      return true;
    });
    onMessage(win, "ball.hidden", (_e, id) => {
      if (typeof id === "number") this.reshaped(id);
    });
    onMessage(win, "ball.pass", (_e, through, why) => this.pass(win, through === true, typeof why === "string" ? why : ""));
    onMessage(win, "ball.dragEnd", () => {
      this.dragging = false;
      this.push();
    });
    onCall(win, "ball.press", () => {
      this.startPress();
      return true;
    });
    onCall(win, "ball.release", (_e, section) => {
      this.release(SECTIONS.includes(section as Section) ? (section as Section) : undefined);
      return true;
    });
    onCall(win, "ball.drop", (_e, section, image) => this.drop(SECTIONS.includes(section as Section) ? (section as Section) : undefined, image));
    onCall(win, "ball.menu", () => {
      this.menu();
      return true;
    });
    win.once("ready-to-show", () => showOverlay(win, !!ctx.flags.screenshot && this.shot?.state !== "flicker"));
    this.shape();
  }

  private hide(): void {
    this.collapse();
    if (this.morph) clearTimeout(this.morph.timer);
    this.morph = null;
    this.fitted = false;
    const w = this.win;
    this.win = null;
    w?.destroy();
  }

  /** On Linux the window takes the pointer only where it draws: the ball, or the dial's disc. */
  private shape(): void {
    if (!this.win || this.morph) return;
    const size = this.fitted ? DIAL_WINDOW : this.win.getBounds().width;
    const r = this.fitted ? DIAL_DIAMETER / 2 : DIAMETER / 2;
    this.lastShape = circleStrips(size / 2, size / 2, r + 2);
    setInputShape(this.win, this.ctx.platform, this.lastShape);
  }

  /** The desktop self-test's record of the page's hit-test answers (only kept in a self-test run). */
  private readonly passes: string[] = [];
  private pass(win: BrowserWindow, through: boolean, why = ""): void {
    if (desktopSelftest()) {
      this.passes.push(`${Math.round(performance.now())} ${through ? "through" : "takes"}${why ? ` (${why})` : ""}`);
      if (this.passes.length > 20) this.passes.shift();
    }
    this.through = through;
    passThrough(win, this.ctx.platform, through);
  }

  /** What the page draws. */
  private push(): void {
    const w = this.win;
    if (!w || !this.ready || w.isDestroyed()) return;
    const { ctx } = this;
    const t = ctx.i18n.t;
    const sp = ctx.spaces.selected();
    const resolved = this.resolved();
    // An icon's path stays a path: the page turns it into the Space's own origin (src/renderer/shell/bridge.ts `spaceImage`).
    const items = dialItems(resolved, ctx.i18n.lang(), (icon) => icon);
    const b = w.getBounds();
    const center = this.fitted ? { x: this.center.x - b.x, y: this.center.y - b.y } : { x: b.width / 2, y: b.height / 2 };
    w.webContents.send("ball.state", {
      open: this.fitted,
      center,
      size: b.width,
      ...(this.morph ? { hide: this.morph.id } : {}),
      ...(sp ? { space: { id: sp.conn.id, url: sp.conn.url } } : {}),
      dragging: this.dragging,
      dark: nativeTheme.shouldUseDarkColors,
      lang: ctx.i18n.lang(),
      items,
      words: {
        label: t("floatingBall"),
        addInSettings: t("ballAddInSettings"),
        sendTo: t("ballSendTo", { name: "{name}" }),
        several: t("ballOnePicture"),
        notAPicture: t("ballNotAPicture"),
        unreadable: t("ballUnreadable"),
        tooLarge: t("ballTooLarge"),
      },
    });
  }

  // ------------------------------------------------------------ the dial

  private expand(dragging = false): void {
    const w = this.win;
    if (!w) return;
    this.dragging = dragging || this.dragging;
    if (this.open) return this.push();
    const { all, primary } = this.displays();
    const mid = ballCenter(this.origin);
    this.center = dialCenter(mid, displayAt(mid, all, primary).workArea);
    this.open = true;
    this.reshape();
    void this.catalogue();
    if (!this.shot) this.startWatch();
  }

  /** Back to the ball: at its place, or centred on `at` when the open dial is being dragged away. */
  private collapse(at?: Point): void {
    this.stopWatch();
    if (!this.open) return;
    this.open = false;
    this.dragging = false;
    if (at) this.origin = { x: Math.round(at.x - DIAMETER / 2), y: Math.round(at.y - DIAMETER / 2) };
    this.reshape();
  }

  /**
   * The window grows to the dial's or shrinks to the ball's with nothing drawn in it. The page draws
   * at places in its window, and the system shows new bounds and the page's next picture in no fixed
   * order: the closed ball drawn in the grown window (or the ball drawn while the window still has the
   * dial's place) lands at the window's corner for a frame or two, away from where the ball is. So
   * the page hides what it draws first (the open dial shrinks away) and says so once that is on the
   * screen (`ball.hidden`); then the bounds change, and the page draws again once its window has the
   * new size (ball.tsx `Ball`).
   * A page that does not answer gets the bounds anyway, after a moment.
   */
  private reshape(): void {
    if (this.morph) clearTimeout(this.morph.timer);
    this.morph = null;
    const w = this.win;
    if (!w || w.isDestroyed() || !this.ready) return this.fit();
    if (this.fitted === this.open) return this.push();
    const id = ++this.morphs;
    this.morph = { id, timer: setTimeout(() => this.reshaped(id), 400) };
    this.push();
  }

  private reshaped(id: number): void {
    if (!this.morph || this.morph.id !== id) return;
    clearTimeout(this.morph.timer);
    this.morph = null;
    this.fit();
  }

  /** The window's bounds for the dial open or closed, the pointer taken, the input shape (Linux), then what the page draws. */
  private fit(): void {
    this.fitted = this.open;
    const w = this.win;
    if (w && !w.isDestroyed()) {
      w.setBounds(this.open ? dialWindow(this.center) : ballWindow(this.origin));
      this.pass(w, false);
    }
    this.shape();
    this.push();
  }

  /** The dial closes a moment after the pointer leaves its disc; a drag in progress counts as the pointer. */
  private startWatch(): void {
    this.stopWatch();
    this.ticksOutside = 0;
    this.watch = setInterval(() => {
      if (!this.open || this.press || this.dragging) return;
      // The close delay starts once the dial is on the screen (`fitted`), not while it waits for the page.
      this.ticksOutside = ticksAway(this.ticksOutside, outsideDial(screen.getCursorScreenPoint(), this.center), this.fitted === this.open);
      if (this.ticksOutside >= CLOSE_TICKS) this.collapse();
    }, 100);
  }

  private stopWatch(): void {
    if (this.watch) clearInterval(this.watch);
    this.watch = null;
  }

  // ------------------------------------------------------------ click and move

  /** A press: a drag once it moves (the window follows the pointer, read by the main process so it never depends on the page's events), else a click. */
  private startPress(): void {
    this.presses++;
    if (this.press) return;
    const pressed = screen.getCursorScreenPoint();
    const p = { pressed, start: this.origin, moved: false, timer: setInterval(() => this.follow(), 16) };
    this.press = p;
  }

  private follow(): void {
    const p = this.press;
    const w = this.win;
    if (!p || !w) return;
    const now = screen.getCursorScreenPoint();
    if (!p.moved) {
      if (!isDrag(p.pressed, now)) return;
      p.moved = true;
      // Moving the open dial moves the ball: it closes around the hub and follows from there.
      if (this.open) this.collapse(this.center);
      p.start = this.origin;
    }
    this.origin = dragged(p.start, p.pressed, now);
    // Still the dial's window, hidden for the change to the ball's (`reshape`): that change puts it at the ball's place.
    if (this.fitted) return;
    const r = ballWindow(this.origin);
    w.setPosition(r.x, r.y);
  }

  private release(section: Section | undefined): void {
    const p = this.press;
    if (!p) return;
    clearInterval(p.timer);
    this.press = null;
    if (p.moved) return void this.settle();
    // The hub and the closed ball do nothing on a click; only a section opens something.
    if (this.open && section) this.openSection(section);
  }

  /** After a drag: back inside the work area of the display it was left on, and kept. */
  private async settle(): Promise<void> {
    const { all, primary } = this.displays();
    this.origin = placeBall(this.origin, all, primary);
    this.win?.setBounds(ballWindow(this.origin));
    if (!this.shot) await this.save({ origin: this.origin });
  }

  // ------------------------------------------------------------ the work

  private resolved() {
    const sp = this.ctx.spaces.selected();
    const cat = sp ? this.catalogues.get(sp.conn.id)?.catalogue : undefined;
    return resolveDial(cat, sp ? this.settings.slots[sp.conn.id] : undefined);
  }

  /** The selected Space's apps and agents, read again when older than a minute. */
  private async catalogue(): Promise<void> {
    const sp = this.ctx.spaces.selected();
    if (!sp || sp.monitor.status.kind !== "ready") return;
    const id = sp.conn.id;
    const had = this.catalogues.get(id);
    if (had && (had.loading || Date.now() - had.at < CATALOGUE_AGE_MS)) return;
    if (had) had.loading = true;
    try {
      const [apps, agents] = await Promise.all([sp.client.get("/api/apps"), sp.client.get("/api/agents")]);
      this.catalogues.set(id, { at: Date.now(), catalogue: decodeCatalogue({ apps, agents, widgets: { widgets: [] } }) });
      this.push();
      this.publish();
    } catch (e) {
      if (had) had.loading = false;
      this.ctx.log(`floating ball: catalogue of ${sp.conn.name}: ${(e as Error).message}`);
    }
  }

  private anchor() {
    return ballRect(this.origin);
  }

  private openSection(section: Section): void {
    const sp = this.ctx.spaces.selected();
    const d = this.resolved()[section];
    this.collapse();
    if (!sp) return;
    const title = d.entry ? dialItems(this.resolved(), this.ctx.i18n.lang(), () => undefined)[section].title : section;
    const req = sectionRequest(sp.conn.id, d, this.ctx.i18n.t("ballSaveTo", { name: title }), this.anchor());
    if (req) this.quickChat(req);
  }

  private drop(section: Section | undefined, raw: unknown): { ok: boolean; reason?: string } {
    this.dragging = false;
    const image = decodeImage(raw);
    if (!image) return { ok: false, reason: "unreadable" };
    const sp = this.ctx.spaces.selected();
    if (!sp) return { ok: false, reason: "no-space" };
    let req: QuickChatRequest | undefined;
    if (section) {
      const resolved = this.resolved();
      const title = dialItems(resolved, this.ctx.i18n.lang(), () => undefined)[section].title;
      req = sectionRequest(sp.conn.id, resolved[section], this.ctx.i18n.t("ballSaveTo", { name: title }), this.anchor(), image);
      if (!req) return { ok: false, reason: "no-agent" };
    } else {
      const cat = this.catalogues.get(sp.conn.id)?.catalogue;
      req = hubRequest(sp.conn.id, agentFor("assistant", cat?.agentInfo.map((a) => a.id) ?? []), this.anchor(), image);
    }
    this.collapse();
    this.quickChat(req);
    return { ok: true };
  }

  /** Quick Chat beside the ball. Another feature's command: missing, it is a logged no-op. */
  private quickChat(req: QuickChatRequest): void {
    this.ctx.log(`floating ball: ${QUICK_CHAT} ${req.agent ?? "(default agent)"}${req.images?.length ? " with a picture" : ""}${req.text ? " with a lead" : ""}`);
    this.ctx.commands.run(QUICK_CHAT, req);
  }

  private menu(): void {
    const w = this.win;
    if (!w) return;
    const t = this.ctx.i18n.t;
    this.collapse();
    Menu.buildFromTemplate([
      { label: t("preferences"), click: () => this.ctx.nav.settings("floating-ball") },
      { type: "separator" },
      { label: t("ballHide"), click: () => void this.save({ enabled: false }) },
    ]).popup({ window: w });
  }

  // ------------------------------------------------------------ Preferences

  private publish(): void {
    const { ctx } = this;
    const sp = ctx.spaces.selected();
    const cat = sp ? this.catalogues.get(sp.conn.id)?.catalogue : undefined;
    const s = this.settings;
    const lang = ctx.i18n.lang();
    const words = { byDefault: (name: string) => ctx.i18n.t("ballDefault", { name }), none: ctx.i18n.t("ballNone") };
    const view: BallPrefsView = {
      support: this.support,
      enabled: s.enabled,
      ...(sp ? { space: { id: sp.conn.id, name: sp.conn.name } } : {}),
      sections: sp && cat ? SECTIONS.map((section) => ({ section, value: slotValue(section, s.slots[sp.conn.id]), choices: slotChoices(cat, section, lang, words) })) : [],
    };
    ctx.state.feature(NAME, view);
  }

  // ------------------------------------------------------------ screenshots (dev/ornament-shots.ts)

  private async takeShot(shot: OrnamentShot): Promise<void> {
    const w = this.win!;
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    for (let i = 0; i < 50 && !this.catalogues.size; i++) {
      await this.catalogue();
      await wait(100);
    }
    if (shot.state === "quick-chat-click" || shot.state === "quick-chat-drop") return this.driveQuickChat(shot);
    if (shot.state === "flicker") {
      await wait(800);
      const r = await driveBallFlicker({ ball: () => w.getBounds(), expand: () => (this.expand(), dialWindow(this.center)), collapse: () => this.collapse(), out: shot.out });
      console.log(`[drive] ${r.ok ? "ok" : "fail"} ball flicker: ${r.detail}`);
      app.exit(r.ok ? 0 : 1);
      return;
    }
    if (shot.state !== "idle") this.expand(shot.state === "drag");
    if (shot.state === "hover" || shot.state === "empty" || shot.state === "drag") {
      const section: Section = shot.state === "empty" ? "design" : shot.state === "drag" ? "keep" : "assistant";
      w.webContents.send("ball.shot", { highlight: section });
    }
    await wait(900);
    const image = await w.webContents.capturePage();
    await writeFile(shot.out, image.toPNG());
    console.log(`[ornament] ${shot.out}`);
    app.exit(0);
  }

  /**
   * A driven flow (dev/ornament-shots.ts): the open dial, then what the page hands over for a click on
   * Keep (`ball.release` with its section) or for a picture dropped on Todo (`ball.drop`); Quick Chat
   * (another feature) must open on that section's agent beside the ball, with the picture as a
   * thumbnail in its field. Prints `[drive] ok|fail` and saves Quick Chat's picture.
   */
  private async driveQuickChat(shot: OrnamentShot): Promise<void> {
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const drop = shot.state === "quick-chat-drop";
    this.expand(false);
    await wait(400);
    // The app's own icon as the picture, a data URL as the page's FileReader gives a dropped file.
    const png = `data:image/png;base64,${(await readFile(join(app.getAppPath(), "..", "..", "src", "web", "public", "apple-touch-icon.png"))).toString("base64")}`;
    const anchor = this.anchor();
    if (drop) this.drop("todo", { name: "icon.png", dataUrl: png });
    else {
      this.press = { pressed: { x: 0, y: 0 }, start: this.origin, moved: false, timer: setInterval(() => {}, 1000) };
      this.release("keep");
    }
    const find = () => BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w.webContents.getURL().includes("/_desktop/quick-chat.html"));
    const read = async () => {
      const qc = find();
      if (!qc) return undefined;
      const r = (await qc.webContents.executeJavaScript(`({ name: document.querySelector('.chat-head .chat-name')?.innerText ?? '', thumbs: [...document.querySelectorAll('.chat-image-drafts img')].filter((i) => i.complete && i.naturalWidth > 0).length, field: document.querySelector('.chat-input textarea')?.value ?? '' })`).catch(() => undefined)) as { name: string; thumbs: number; field: string } | undefined;
      return r && { qc, ...r };
    };
    const want = drop ? "Planner" : "Keeper";
    let seen: Awaited<ReturnType<typeof read>>;
    for (let i = 0; i < 150; i++) {
      seen = await read();
      if (seen && seen.name.includes(want) && (!drop || seen.thumbs > 0)) break;
      await wait(100);
    }
    const b = seen?.qc.getBounds();
    // Beside the ball: the window's near edge 12 px from the ball's, side by side, overlapping it vertically.
    const beside = !!b && (Math.abs(b.x - (anchor.x + anchor.width + 12)) <= 1 || Math.abs(b.x + b.width + 12 - anchor.x) <= 1) && b.y < anchor.y + anchor.height && b.y + b.height > anchor.y;
    const ok = !!seen && seen.name.includes(want) && beside && (drop ? seen.thumbs === 1 : seen.thumbs === 0);
    console.log(`[drive] ${ok ? "ok" : "fail"} ball ${drop ? "drop on Todo" : "click on Keep"}: quick chat ${seen ? "open" : "missing"}; agent "${seen?.name.split("\n")[0] ?? ""}"; thumbnails ${seen?.thumbs ?? 0}; ball ${anchor.x},${anchor.y} ${anchor.width}x${anchor.height}; quick chat ${b ? `${b.x},${b.y} ${b.width}x${b.height}` : "-"}; beside ${beside}`);
    if (seen) await writeFile(shot.out, (await seen.qc.webContents.capturePage()).toPNG());
    app.exit(ok ? 0 : 1);
  }
}
