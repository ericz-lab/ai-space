/**
 * The main window's size, place, maximized and full screen, kept in a file of their own beside the
 * settings (src/shared/window-state.ts has the rules). Saved a moment after a change and as the window
 * goes, at once each time: a quitting client waits for nothing.
 */
import { type BrowserWindow, powerMonitor, screen } from "electron";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseWindow, placeWindow, type WindowKept, type WindowPlace } from "../shared/window-state.ts";

const SETTLED_MS = 400;

export class WindowMemory {
  private kept: WindowKept | null = null;

  constructor(
    private readonly path: string,
    private readonly log: (line: string) => void,
  ) {
    try {
      this.kept = parseWindow(readFileSync(path, "utf8"));
    } catch {
      /* the first start */
    }
  }

  place(): WindowPlace {
    const main = screen.getPrimaryDisplay();
    return placeWindow(this.kept, [main, ...screen.getAllDisplays().filter((d) => d.id !== main.id)].map((d) => d.workArea));
  }

  /** Follow a window from its first showing on (a start at login makes it hidden): maximized or full screen as it was, then what the person changes. */
  follow(win: BrowserWindow): void {
    win.once("show", () => {
      let wants = this.kept?.fullScreen === true;
      const save = () => {
        clearTimeout(timer);
        if (win.isDestroyed()) return;
        this.save({ bounds: win.getNormalBounds(), maximized: win.isMaximized(), fullScreen: wants || win.isFullScreen() });
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const later = () => {
        clearTimeout(timer);
        timer = setTimeout(save, SETTLED_MS);
      };
      if (this.kept?.maximized) win.maximize();
      if (wants) {
        const enter = () => !win.isDestroyed() && win.setFullScreen(true);
        // Behind a locked screen (a restart for an update at night) macOS does not take a window to full screen.
        if (powerMonitor.getSystemIdleState(1) === "locked") powerMonitor.once("unlock-screen", enter);
        else enter();
      }
      win.on("enter-full-screen", () => {
        wants = false;
        later();
      });
      for (const ev of ["resize", "move", "maximize", "unmaximize", "leave-full-screen"] as const) win.on(ev as "resize", later);
      win.on("close", save);
      win.on("closed", () => clearTimeout(timer));
    });
  }

  private save(now: WindowKept): void {
    if (JSON.stringify(now) === JSON.stringify(this.kept)) return;
    this.kept = now;
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(now)}\n`, { mode: 0o600 });
      renameSync(tmp, this.path);
    } catch (e) {
      this.log(`window: its place was not saved: ${(e as Error).message}`);
    }
  }
}
