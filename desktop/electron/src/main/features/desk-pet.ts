/**
 * The desk pet (docs/electron-desktop.md#the-desk-pet; the Mac's Desktop/DeskPet.swift). In the
 * window it is the web panel's own pet, which the panel draws inside its frame. On the desktop it
 * walks and rests along the bottom of the screen in a transparent window over every app that takes
 * the pointer only over the sprite (src/renderer/overlay/pet.tsx). Either way it shows the selected
 * Space's mood (`GET /api/pets/mood`, through the Space's session); a click on the desktop pet
 * opens the chat or the inbox the mood points at in the main window. It stops while the screen is
 * locked or asleep, and while it is not on the desktop. Preferences › Desk Pet: where (in the
 * window, on the desktop, off) and its size; where it was left is kept as a fraction of the
 * screen's width. On the desktop, or off, the panel's own pet is hidden (src/renderer/panel/panel.html).
 */
import { app, type BrowserWindow, Menu, nativeTheme, powerMonitor, screen } from "electron";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { decodeMood, type PetMood, sayText, shownMood } from "../../../../linux/src/core/pet.ts";
import { panelPetHidden, parsePetSettings, PET_PLACES, PET_SIZES, petClick, type PetPlace, petPixels, petRuns, petShown, type PetSettings, type PetSize, petWindow, spotChanged } from "../../shared/desk-pet.ts";
import { type OrnamentShot, overlaySupport, overlayUsable, parseOrnamentShot, type Rect } from "../../shared/overlay.ts";
import type { Ctx, Feature } from "../ctx.ts";
import { createOverlay, onCall, onMessage, passThrough, setInputShape, showOverlay } from "../overlay-window.ts";

declare module "../../shared/ipc.ts" {
  interface Invokes {
    /** Preferences › Desk Pet: where it is, and its size on the desktop. */
    "deskPet.set": (patch: { place?: PetPlace; size?: PetSize }) => Result<true>;
  }
}

/** What Preferences › Desk Pet and the panel's frame read (`state.features.deskPet`). */
export type PetPrefsView = { support: ReturnType<typeof overlaySupport>; place: PetPlace; size: PetSize; panelPetHidden: boolean };

const NAME = "deskPet";
const MOOD_EVERY_MS = 30_000;

export const deskPetFeature: Feature = {
  name: NAME,
  register(ctx) {
    new DeskPet(ctx).start();
  },
};

class DeskPet {
  private win: BrowserWindow | null = null;
  private ready = false;
  private locked = false;
  private asleep = false;
  private mood: PetMood | undefined;
  private line: string | undefined;
  private moodTimer: ReturnType<typeof setTimeout> | undefined;
  private moodOf: string | undefined;
  private readonly support: ReturnType<typeof overlaySupport>;
  private readonly shot: OrnamentShot | undefined;

  constructor(private readonly ctx: Ctx) {
    this.support = overlaySupport(ctx.platform, process.env, process.argv);
    const s = parseOrnamentShot(process.argv);
    this.shot = s?.kind === "pet" ? s : undefined;
  }

  private get settings(): PetSettings {
    const s = parsePetSettings(this.ctx.settings.feature(NAME));
    return this.shot ? { ...s, place: "desktop", spot: 0.5 } : s;
  }

  private save(patch: Partial<PetSettings>): Promise<void> {
    return this.ctx.settings.setFeature(NAME, { ...parsePetSettings(this.ctx.settings.feature(NAME)), ...patch });
  }

  private state() {
    const s = this.settings;
    return { place: s.place, usable: overlayUsable(this.support) && (!this.ctx.flags.screenshot || !!this.shot), hasSpace: !!this.ctx.spaces.selected(), locked: this.locked, asleep: this.asleep };
  }

  start(): void {
    const { ctx } = this;
    ctx.ipc.handle("deskPet.set", async (_e, patch) => {
      if (!patch || typeof patch !== "object") return { ok: false, error: "invalid" };
      const next: Partial<PetSettings> = {};
      if (patch.place !== undefined) {
        if (!PET_PLACES.includes(patch.place)) return { ok: false, error: "invalid" };
        next.place = patch.place;
      }
      if (patch.size !== undefined) {
        if (!(patch.size in PET_SIZES)) return { ok: false, error: "invalid" };
        next.size = patch.size;
      }
      if (!Object.keys(next).length) return { ok: false, error: "invalid" };
      await this.save(next);
      return { ok: true, data: true };
    });
    ctx.menu.add("space", { id: "desk-pet-place", label: () => ctx.i18n.t(this.settings.place === "desktop" ? "petToWindow" : "petToDesktop") }, () => void this.save({ place: this.settings.place === "desktop" ? "window" : "desktop" }));

    ctx.settings.onChange((s, prev) => {
      if (JSON.stringify(s.features[NAME]) !== JSON.stringify(prev.features[NAME])) ctx.menu.rebuild();
      this.publish();
      this.sync();
      this.push();
    });
    // Another Space chosen: its mood, at once.
    ctx.spaces.onChange(() => {
      this.sync();
      if (this.win && this.moodOf !== ctx.spaces.selected()?.conn.id) void this.readMood();
    });
    nativeTheme.on("updated", () => this.push());
    // Nothing runs while nobody can see it.
    const power = (locked: boolean | undefined, asleep: boolean | undefined) => () => {
      if (locked !== undefined) this.locked = locked;
      if (asleep !== undefined) this.asleep = asleep;
      this.sync();
      this.push();
      if (!this.locked && !this.asleep) void this.readMood();
    };
    powerMonitor.on("lock-screen", power(true, undefined));
    powerMonitor.on("unlock-screen", power(false, undefined));
    powerMonitor.on("suspend", power(undefined, true));
    powerMonitor.on("resume", power(undefined, false));
    const replace = () => this.place();
    screen.on("display-added", replace);
    screen.on("display-removed", replace);
    screen.on("display-metrics-changed", replace);
    this.publish();
    this.sync();
  }

  /** What Preferences and the panel's frame see. */
  private publish(): void {
    const s = this.settings;
    const view: PetPrefsView = { support: this.support, place: s.place, size: s.size, panelPetHidden: panelPetHidden(s.place) };
    this.ctx.state.feature(NAME, view);
  }

  // ------------------------------------------------------------ the window

  private bounds(): Rect {
    const area = screen.getPrimaryDisplay().workArea;
    const r = petWindow(area, this.settings.size);
    // A screenshot keeps to a strip of the screen, so the picture shows the pet and not the whole width.
    return this.shot ? { ...r, x: area.x + 80, width: 560 } : r;
  }

  private sync(): void {
    const shown = petShown(this.state());
    if (shown && !this.win) this.show();
    else if (!shown && this.win) {
      const w = this.win;
      this.win = null;
      w.destroy();
    }
    this.schedule();
  }

  private place(): void {
    if (this.win && !this.win.isDestroyed()) this.win.setBounds(this.bounds());
  }

  private show(): void {
    const { ctx } = this;
    const win = createOverlay({
      distDir: join(app.getAppPath(), "dist"),
      page: "pet.html",
      ...(this.shot ? { query: { shot: this.shot.state } } : {}),
      bounds: this.bounds(),
      platform: ctx.platform,
      support: this.support,
      quiet: !!ctx.flags.screenshot,
      devTools: ctx.flags.devtools,
    });
    this.win = win;
    this.ready = false;
    win.on("closed", () => {
      if (this.win === win) this.win = null;
    });
    passThrough(win, ctx.platform, true);
    onCall(win, "pet.ready", () => {
      this.ready = true;
      this.push();
      if (this.shot) void this.takeShot(this.shot);
      else void this.readMood();
      return true;
    });
    onMessage(win, "pet.pass", (_e, through) => passThrough(win, ctx.platform, through === true));
    onMessage(win, "pet.shape", (_e, rects) => {
      if (Array.isArray(rects)) setInputShape(win, ctx.platform, rects.slice(0, 4).filter(isRect));
    });
    onMessage(win, "pet.moved", (_e, spot) => {
      if (typeof spot !== "number" || !Number.isFinite(spot) || this.shot) return;
      const f = Math.min(Math.max(spot, 0), 1);
      if (spotChanged(this.settings.spot, f)) void this.save({ spot: f });
    });
    // What a click opens is the mood the main process read, never what the page says.
    onCall(win, "pet.open", () => {
      const cmd = petClick(this.mood?.open);
      if (!cmd) return { opened: false };
      ctx.nav.panel(cmd);
      return { opened: true };
    });
    onCall(win, "pet.menu", () => {
      const t = ctx.i18n.t;
      Menu.buildFromTemplate([
        { label: t("petToWindow"), click: () => void this.save({ place: "window" }) },
        { label: t("petHide"), click: () => void this.save({ place: "off" }) },
        { type: "separator" },
        { label: t("preferences"), click: () => ctx.windows.show("/preferences/desk-pet") },
      ]).popup({ window: win });
      return true;
    });
    win.once("ready-to-show", () => showOverlay(win, !!ctx.flags.screenshot));
  }

  private push(): void {
    const w = this.win;
    if (!w || !this.ready || w.isDestroyed()) return;
    const s = this.settings;
    w.webContents.send("pet.state", {
      running: petRuns(this.state()),
      px: petPixels(s.size),
      ...(s.spot !== undefined ? { spot: s.spot } : {}),
      dark: nativeTheme.shouldUseDarkColors,
      lang: this.ctx.i18n.lang(),
      ...(this.mood ? { mood: this.mood } : {}),
      ...(this.line ? { line: this.line } : {}),
    });
  }

  // ------------------------------------------------------------ the mood

  /** Every 30 seconds while the pet walks on the desktop (the panel reads its own pet's). */
  private schedule(): void {
    clearTimeout(this.moodTimer);
    this.moodTimer = undefined;
    if (!petRuns(this.state())) return;
    this.moodTimer = setTimeout(() => void this.readMood(), MOOD_EVERY_MS);
  }

  private async readMood(): Promise<void> {
    const sp = this.ctx.spaces.selected();
    if (!sp || !petShown(this.state())) return;
    this.moodOf = sp.conn.id;
    try {
      const m = shownMood(decodeMood(await sp.client.get("/api/pets/mood")));
      this.mood = m;
      this.line = m ? sayText(m.say, this.ctx.i18n.lang()) : undefined;
    } catch {
      // An older Space has no mood: the pet rests and walks as without one.
      this.mood = undefined;
      this.line = undefined;
    }
    this.push();
    this.schedule();
  }

  // ------------------------------------------------------------ screenshots (dev/ornament-shots.ts)

  private async takeShot(shot: OrnamentShot): Promise<void> {
    const w = this.win!;
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    for (let i = 0; i < 50 && this.ctx.spaces.selected()?.monitor.status.kind !== "ready"; i++) await wait(100);
    await this.readMood();
    // "done" begins with a jump played once; the picture is taken in the middle of it.
    await wait(shot.state === "done" ? 300 : 1400);
    const image = await w.webContents.capturePage();
    await writeFile(shot.out, image.toPNG());
    console.log(`[ornament] ${shot.out}`);
    app.exit(0);
  }
}

const isRect = (r: unknown): r is Rect => {
  const o = r as Rect;
  return !!o && [o.x, o.y, o.width, o.height].every((n) => typeof n === "number" && Number.isFinite(n) && Math.abs(n) < 100_000);
};
