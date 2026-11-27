/**
 * 开机时自动打开 (launch at login), per system:
 *
 * - macOS and Windows: Electron's `app.setLoginItemSettings` (macOS 13+: the app's own login item;
 *   Windows: the Run key, started with `--hidden` so it comes up in the tray without a window).
 * - Linux: an XDG autostart entry, `~/.config/autostart/<executable>.desktop`.
 *
 * Only a packaged app registers itself: from a development checkout the executable would be the
 * bare Electron binary, so there the dry item only remembers the choice (and says so in the log).
 * `AI_SPACE_LOGIN_DRY=1` makes a packaged app dry too. Electron's `app` and the file system are
 * passed in; nothing here imports Electron.
 */
import { join } from "node:path";

export interface LoginItem {
  get(): Promise<boolean>;
  set(on: boolean): Promise<{ ok: true } | { ok: false; message: string }>;
  /** True when nothing is registered with the system (development, tests). */
  readonly dry: boolean;
}

export const HIDDEN_FLAG = "--hidden";

/** The XDG autostart entry for this client. */
export function autostartEntry(o: { name: string; exec: string }): string {
  const quote = (s: string) => (/[\s"'\\$`]/.test(s) ? `"${s.replace(/(["\\$`])/g, "\\$1")}"` : s);
  return ["[Desktop Entry]", "Type=Application", `Name=${o.name}`, `Exec=${quote(o.exec)} ${HIDDEN_FLAG}`, "X-GNOME-Autostart-enabled=true", "NoDisplay=true", ""].join("\n");
}

export class DryLoginItem implements LoginItem {
  readonly dry = true;
  readonly calls: boolean[] = [];
  constructor(
    private on = false,
    private readonly log: (line: string) => void = () => {},
  ) {}
  async get() {
    return this.on;
  }
  async set(on: boolean) {
    this.calls.push(on);
    this.on = on;
    this.log(`login item: ${on ? "on" : "off"} (not registered: development build)`);
    return { ok: true as const };
  }
}

type AppLike = {
  getLoginItemSettings(o?: { args?: string[] }): { openAtLogin: boolean };
  setLoginItemSettings(o: { openAtLogin: boolean; args?: string[] }): void;
};

/** macOS and Windows, through Electron. */
export class ElectronLoginItem implements LoginItem {
  readonly dry = false;
  constructor(
    private readonly app: AppLike,
    private readonly platform: NodeJS.Platform,
  ) {}
  private args() {
    return this.platform === "win32" ? { args: [HIDDEN_FLAG] } : {};
  }
  async get() {
    return this.app.getLoginItemSettings(this.args()).openAtLogin;
  }
  async set(on: boolean) {
    try {
      this.app.setLoginItemSettings({ openAtLogin: on, ...this.args() });
      return { ok: true as const };
    } catch (e) {
      return { ok: false as const, message: (e as Error).message ?? String(e) };
    }
  }
}

type Fs = { write(path: string, text: string): Promise<void>; remove(path: string): Promise<void>; exists(path: string): Promise<boolean> };

/** Linux: the autostart file. */
export class AutostartLoginItem implements LoginItem {
  readonly dry = false;
  constructor(
    private readonly o: { configHome: string; executable: string; name: string; exec: string },
    private readonly fs: Fs,
  ) {}
  get path() {
    return join(this.o.configHome, "autostart", `${this.o.executable}.desktop`);
  }
  async get() {
    return this.fs.exists(this.path);
  }
  async set(on: boolean) {
    try {
      if (on) await this.fs.write(this.path, autostartEntry({ name: this.o.name, exec: this.o.exec }));
      else await this.fs.remove(this.path);
      return { ok: true as const };
    } catch (e) {
      return { ok: false as const, message: (e as Error).message ?? String(e) };
    }
  }
}
