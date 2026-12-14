/**
 * The tray icon (the menu bar on macOS): the saved Spaces with their
 * state, the turns running and the unread threads, Quick Chat, Open, Settings, Quit
 * (src/main/tray-menu.ts). On macOS the unread count of the Space on show stands beside the icon;
 * the tooltip says every Space's together, everywhere. While an agent works the icon carries a dot (src/shared/tray-icon.ts).
 * On Windows and Linux a click opens the window. The icons are assets/ (scripts/render-tray.cjs
 * draws them from docs/logo.svg).
 */
import { Menu, type NativeImage, nativeImage, Tray } from "electron";
import { join } from "node:path";
import { withDot } from "../shared/tray-icon.ts";

import { type TrayActions, type TrayModel, trayTemplate } from "./tray-menu.ts";

export type { TrayActions, TrayModel };

export class AppTray {
  /** The icon shown, and its menu, for a self-test run (src/main/drive/selftest.ts) to look at and click. */
  static current: { tray: Tray; menu: Menu; size: { width: number; height: number } } | null = null;
  private size = { width: 0, height: 0 };
  private tray: Tray | null = null;
  private images: { idle: NativeImage; working: NativeImage } | null = null;
  private working = false;
  private readonly mac = process.platform === "darwin";
  constructor(
    private readonly assetsDir: string,
    private readonly actions: TrayActions,
  ) {}

  get shown() {
    return this.tray !== null;
  }

  private load(): { idle: NativeImage; working: NativeImage } {
    if (this.images) return this.images;
    const idle = nativeImage.createFromPath(join(this.assetsDir, this.mac ? "trayTemplate.png" : "tray.png"));
    const working = nativeImage.createEmpty();
    const size = idle.getSize();
    this.size = size;
    for (const scaleFactor of idle.getScaleFactors().length ? idle.getScaleFactors() : [1]) {
      const width = Math.round(size.width * scaleFactor);
      const height = Math.round(size.height * scaleFactor);
      // The template is black on clear (macOS tints it); the coloured icon gets the panel's green (BGRA).
      const dot = withDot(new Uint8Array(idle.toBitmap({ scaleFactor })), width, height, this.mac ? [0, 0, 0, 255] : [0x44, 0xb3, 0x2f, 0xff]);
      working.addRepresentation({ scaleFactor, buffer: nativeImage.createFromBitmap(Buffer.from(dot), { width, height, scaleFactor }).toPNG() });
    }
    if (this.mac) {
      idle.setTemplateImage(true);
      working.setTemplateImage(true);
    }
    this.images = { idle, working: working.isEmpty() ? idle : working };
    return this.images;
  }

  show(m: TrayModel): void {
    const images = this.load();
    if (!this.tray) {
      this.tray = new Tray(m.working ? images.working : images.idle);
      this.working = m.working;
      if (!this.mac) this.tray.on("click", () => this.actions.open());
    }
    if (m.working !== this.working) {
      this.working = m.working;
      this.tray.setImage(m.working ? images.working : images.idle);
    }
    if (this.mac) this.tray.setTitle(m.title);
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
