/**
 * "Import from Chrome" (docs/browser.md#sign-ins-from-chrome): a sheet on the browser's window where the
 * person picks a profile and sites, and their cookies are set in the client's browser. Only a press in
 * that sheet starts it; no command, route or agent's task can. What is kept is the choice, not a value.
 */
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { app, BrowserWindow, dialog, nativeTheme, type Session, shell } from "electron";
import { IMPORT, type ImportAct, type ImportProblem, type ImportView, parseImportAct } from "../../shared/browser.ts";
import type { Ctx } from "../ctx.ts";
import { ChromeError, chromeCookies, chromeKey, chromeProfiles, chromeSites } from "./chrome-cookies.ts";

const SETTINGS = "browser";
type Kept = { profile: string; sites: string[] };

/** Chrome's folder; a development run may name a made-up one. */
const chromeRoot = () => (!app.isPackaged && process.env.AI_SPACE_CHROME_ROOT) || join(homedir(), "Library/Application Support/Google/Chrome");

/** The password Chrome keeps in the Keychain; macOS asks the person first. Undefined when they said no. */
function keychainPassword(): Promise<string | undefined> {
  if (!app.isPackaged && process.env.AI_SPACE_CHROME_ROOT) return Promise.resolve(process.env.AI_SPACE_CHROME_PASSWORD);
  return new Promise((resolve) => {
    execFile("/usr/bin/security", ["find-generic-password", "-w", "-a", "Chrome", "-s", "Chrome Safe Storage"], { timeout: 120_000 }, (e, out) => resolve(e ? undefined : out.replace(/\n$/, "") || undefined));
  });
}

export class ChromeImport {
  private win: BrowserWindow | null = null;
  private state: Pick<ImportView, "profiles" | "profile" | "sites" | "chosen" | "busy" | "problem" | "done"> = { profiles: [], profile: "", sites: [], chosen: [], busy: false };

  constructor(
    private readonly ctx: Ctx,
    /** The cookies are in: pages opened before are loaded again. */
    private readonly brought: () => void,
  ) {}

  open(parent: BrowserWindow, into: Session): void {
    if (this.win && !this.win.isDestroyed()) return this.win.focus();
    const win = new BrowserWindow({
      parent,
      modal: true,
      width: 520,
      height: 560,
      resizable: false,
      show: false,
      backgroundColor: nativeTheme.shouldUseDarkColors ? "#2c2c2e" : "#ffffff",
      webPreferences: { preload: join(app.getAppPath(), "dist", "browser-preload.cjs"), partition: "browser-bar", sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, spellcheck: false },
    });
    this.win = win;
    win.webContents.on("will-navigate", (e) => e.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.ipc.on(IMPORT.act, (_e, raw) => {
      const a = parseImportAct(raw);
      if (a) void this.pressed(a, into);
    });
    win.once("ready-to-show", () => win.show());
    win.on("closed", () => { this.win = null; });
    this.state = { profiles: [], profile: "", sites: [], chosen: [], busy: true };
    win.webContents.on("did-finish-load", () => this.draw());
    void win.loadFile(join(app.getAppPath(), "dist", "renderer", "browser", "import.html"));
    void this.start();
  }

  private kept(): Kept | undefined {
    const k = this.ctx.settings.feature<Partial<Kept>>(SETTINGS);
    return k && typeof k.profile === "string" && Array.isArray(k.sites) ? { profile: k.profile, sites: k.sites.filter((s) => typeof s === "string") } : undefined;
  }

  private async start(): Promise<void> {
    await this.trying(async () => {
      this.state.profiles = await chromeProfiles(chromeRoot());
      const kept = this.kept();
      const first = this.state.profiles.find((p) => p.dir === kept?.profile) ?? this.state.profiles[0];
      if (!first) throw new ChromeError("absent");
      await this.pick(first.dir);
    });
  }

  /**
   * macOS answers no for an app that reads another's folder, without asking the person. A folder they
   * choose themselves in the system's panel is open to this app; only Chrome's own is taken.
   */
  private async choose(): Promise<void> {
    if (!this.win) return;
    const { filePaths } = await dialog.showOpenDialog(this.win, { defaultPath: chromeRoot(), properties: ["openDirectory", "showHiddenFiles"], message: this.ctx.i18n.t("browserImportFolderSay") });
    if (filePaths[0] === chromeRoot()) await this.start();
  }

  private async pick(dir: string): Promise<void> {
    this.state = { ...this.state, profile: dir, sites: [], chosen: [] };
    this.state.sites = await chromeSites(chromeRoot(), dir);
    const kept = this.kept();
    this.state.chosen = kept?.profile === dir ? kept.sites : [];
  }

  private async pressed(a: ImportAct, into: Session): Promise<void> {
    if (a.do === "close") return this.win?.close();
    if (a.do === "settings") return void shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles");
    if (this.state.busy) return;
    if (a.do === "folder") return this.choose();
    if (a.do === "profile") return this.trying(() => this.pick(a.dir));
    if (a.do !== "import") return;
    const sites = a.sites.filter((s) => this.state.sites.some((x) => x.site === s));
    if (!sites.length) return;
    this.state.chosen = sites;
    await this.trying(async () => {
      const password = await keychainPassword();
      if (!password) return "key";
      const { cookies, unread } = await chromeCookies(chromeRoot(), this.state.profile, sites, chromeKey(password));
      const set = await Promise.allSettled(cookies.map((c) => into.cookies.set(c)));
      await into.cookies.flushStore();
      const kept = set.filter((r) => r.status === "fulfilled").length;
      const missed = unread + set.length - kept;
      // Counts only: neither a value nor a site's name goes to the log.
      this.ctx.log(`browser: ${kept} cookies from Chrome, ${missed} not`);
      if (!kept) return "none";
      await this.ctx.settings.setFeature(SETTINGS, { profile: this.state.profile, sites } satisfies Kept);
      this.state.done = this.ctx.i18n.t(missed ? "browserImportDoneSome" : "browserImportDone", { sites: sites.length, missed });
      this.brought();
      return undefined;
    });
  }

  private async trying(work: () => Promise<ImportProblem | undefined | void>): Promise<void> {
    this.state = { ...this.state, busy: true, problem: undefined, done: undefined };
    this.draw();
    try {
      this.state.problem = (await work()) ?? undefined;
    } catch (e) {
      this.state.problem = e instanceof ChromeError ? e.why : "format";
      this.ctx.log(`browser: import from Chrome: ${this.state.problem}`);
    }
    this.state.busy = false;
    this.draw();
  }

  private draw(): void {
    if (!this.win || this.win.isDestroyed()) return;
    const t = this.ctx.i18n.t;
    const view: ImportView = {
      ...this.state,
      dark: nativeTheme.shouldUseDarkColors,
      words: {
        title: t("browserImport"), body: t("browserImportBody"), profile: t("browserImportProfile"), search: t("browserImportSearch"), all: t("browserImportAll"), import: t("browserImportGo"), importing: t("browserImportBusy"), cancel: t("browserImportCancel"), close: t("browserImportClose"), settings: t("browserImportSettings"), folder: t("browserImportFolder"), empty: t("browserImportEmpty"),
        denied: t("browserImportDenied", { brand: this.ctx.brand }), absent: t("browserImportAbsent"), format: t("browserImportFormat"), key: t("browserImportKey"), none: t("browserImportNone"),
      },
    };
    this.win.webContents.send(IMPORT.view, view);
  }
}
