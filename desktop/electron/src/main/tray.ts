/**
 * The tray icon (the menu bar on macOS): the client keeps running there with the window closed, so
 * the capsule key keeps working. Its menu: open, settings, quit. On Windows and Linux a click opens
 * the window. The icons are assets/ (scripts/render-tray.cjs draws them from docs/logo.svg).
 */
import { Menu, nativeImage, Tray } from "electron";
import { join } from "node:path";
import { BRAND } from "../brand.ts";
import { type Lang, t } from "../shared/i18n.ts";

export type TrayActions = { open: () => void; settings: () => void; quit: () => void };

export class AppTray {
  private tray: Tray | null = null;

  constructor(
    private readonly assetsDir: string,
    private readonly actions: TrayActions,
  ) {}

  get shown() {
    return this.tray !== null;
  }

  show(lang: Lang): void {
    if (!this.tray) {
      const mac = process.platform === "darwin";
      const image = nativeImage.createFromPath(join(this.assetsDir, mac ? "trayTemplate.png" : "tray.png"));
      if (mac) image.setTemplateImage(true);
      this.tray = new Tray(image);
      this.tray.setToolTip(BRAND.name);
      if (!mac) this.tray.on("click", () => this.actions.open());
    }
    this.tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: t(lang, "tray.open", { brand: BRAND.name }), click: () => this.actions.open() },
        { label: t(lang, "tray.settings"), click: () => this.actions.settings() },
        { type: "separator" },
        { label: t(lang, "tray.quit"), click: () => this.actions.quit() },
      ]),
    );
  }

  hide(): void {
    this.tray?.destroy();
    this.tray = null;
  }
}
