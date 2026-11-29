/**
 * The tray icon (the menu bar on macOS), as the Mac's menu bar extra: the saved Spaces with their
 * state (one to pick), the unread count and the agents working of the Space on show, Open,
 * Preferences, Quit. On Windows and Linux a click opens the window. The icons are assets/
 * (scripts/render-tray.cjs draws them from docs/logo.svg).
 */
import { Menu, nativeImage, Tray } from "electron";
import { join } from "node:path";

import { type TrayActions, type TrayModel, trayTemplate } from "./tray-menu.ts";

export type { TrayActions, TrayModel };

export class AppTray {
  /** The icon shown, and its menu, for a self-test run (src/main/selftest.ts) to look at and click. */
  static current: { tray: Tray; menu: Menu; size: { width: number; height: number } } | null = null;
  private size = { width: 0, height: 0 };
  private tray: Tray | null = null;
  constructor(
    private readonly assetsDir: string,
    private readonly actions: TrayActions,
  ) {}

  get shown() {
    return this.tray !== null;
  }

  show(m: TrayModel): void {
    if (!this.tray) {
      const mac = process.platform === "darwin";
      const image = nativeImage.createFromPath(join(this.assetsDir, mac ? "trayTemplate.png" : "tray.png"));
      if (mac) image.setTemplateImage(true);
      this.size = image.getSize();
      this.tray = new Tray(image);
      if (!mac) this.tray.on("click", () => this.actions.open());
    }
    this.tray.setToolTip(m.tooltip);
    const menu = Menu.buildFromTemplate(trayTemplate(m, this.actions));
    this.tray.setContextMenu(menu);
    AppTray.current = { tray: this.tray, menu, size: this.size };
  }

  hide(): void {
    this.tray?.destroy();
    this.tray = null;
    AppTray.current = null;
  }
}
