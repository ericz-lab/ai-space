/**
 * "Import from Chrome" (docs/browser.md#sign-ins-from-chrome): a sheet on the browser's window where the
 * person picks a Chrome profile, sites, and a profile here for them, a new one unless they choose another. Only a press in
 * that sheet starts it; no command, route or agent's task can. What is kept is the choice, not a value.
 */
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { app, BrowserWindow, dialog, nativeTheme, type Session } from "electron";
import { IMPORT, type ImportAct, type ImportProblem, type ImportView, NEW_PROFILE, parseImportAct } from "../../shared/browser.ts";
import { PERMISSION_HELP, type PermissionHelp } from "../../shared/permission-helper.ts";
import type { Ctx } from "../ctx.ts";
import { ChromeError, chromeCookies, chromeKey, chromeProfiles, chromeSites } from "./chrome-cookies.ts";
import type { Profiles } from "./profiles.ts";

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
  private state: Pick<ImportView, "profiles" | "profile" | "sites" | "chosen" | "into" | "busy" | "problem" | "done"> = { profiles: [], profile: "", sites: [], chosen: [], into: NEW_PROFILE, busy: false };

  constructor(
    private readonly ctx: Ctx,
    private readonly here: Profiles,
    private readonly sessionOf: (id: string) => Session,
    /** The cookies are in that profile: it comes up, and pages it had open are loaded again. */
    private readonly brought: (id: string) => void,
  ) {}

  open(parent: BrowserWindow): void {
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
      if (a) void this.pressed(a);
    });
    win.once("ready-to-show", () => win.show());
    win.on("closed", () => { this.win = null; });
    this.state = { profiles: [], profile: "", sites: [], chosen: [], into: NEW_PROFILE, busy: true };
    win.webContents.on("did-finish-load", () => this.draw());
    void win.loadFile(join(app.getAppPath(), "dist", "renderer", "browser", "import.html"));
    void this.start();
  }

  private async start(): Promise<void> {
    await this.trying(async () => {
      this.state.profiles = await chromeProfiles(chromeRoot());
      const kept = this.here.chrome;
      const first = this.state.profiles.find((p) => p.dir === kept?.profile) ?? this.state.profiles[0];
      if (!first) throw new ChromeError("absent");
      await this.pick(first.dir);
    });
  }

  /**
   * macOS answers no for an app that reads another's folder, without asking the person. A folder they
   * choose themselves in the system's panel should be open to this app; only Chrome's own is taken. On
   * macOS 27 the first look after the panel was refused and a later one worked, so it looks again; that
   * the panel was what allowed it is not proved.
   */
  private async choose(): Promise<void> {
    if (!this.win) return;
    const { filePaths } = await dialog.showOpenDialog(this.win, { defaultPath: chromeRoot(), properties: ["openDirectory", "showHiddenFiles"], message: this.ctx.i18n.t("browserImportFolderSay") });
    if (filePaths[0] !== chromeRoot()) return;
    for (let i = 0; i < 6; i++) {
      if (i) await new Promise((r) => setTimeout(r, 500));
      await this.start();
      if (this.state.problem !== "denied") return;
    }
  }

  /** The wider way: Full Disk Access, with the panel whose icon is dragged into its list. */
  private allow(): void {
    this.ctx.commands.run(PERMISSION_HELP, { kind: "files", done: () => void (this.win && this.state.problem === "denied" && this.start()) } satisfies PermissionHelp);
  }

  private async pick(dir: string): Promise<void> {
    this.state = { ...this.state, profile: dir, sites: [], chosen: [] };
    this.state.sites = await chromeSites(chromeRoot(), dir);
    const kept = this.here.chrome?.profile === dir ? this.here.chrome : undefined;
    this.state.chosen = kept?.sites ?? [];
    this.state.into = kept && this.here.has(kept.into) ? kept.into : NEW_PROFILE;
  }

  private async pressed(a: ImportAct): Promise<void> {
    if (a.do === "close") return this.win?.close();
    if (a.do === "allow") return this.allow();
    if (this.state.busy) return;
    if (a.do === "folder") return this.choose();
    if (a.do === "profile") return this.trying(() => this.pick(a.dir));
    if (a.do !== "import") return;
    const sites = a.sites.filter((s) => this.state.sites.some((x) => x.site === s));
    if (!sites.length || (a.into !== NEW_PROFILE && !this.here.has(a.into))) return;
    this.state.chosen = sites;
    this.state.into = a.into;
    await this.trying(async () => {
      const password = await keychainPassword();
      if (!password) return "key";
      const { cookies, unread } = await chromeCookies(chromeRoot(), this.state.profile, sites, chromeKey(password));
      const id = a.into === NEW_PROFILE ? this.here.freeId() : a.into;
      const into = this.sessionOf(id);
      const set = await Promise.allSettled(cookies.map((c) => into.cookies.set(c)));
      await into.cookies.flushStore();
      const kept = set.filter((r) => r.status === "fulfilled").length;
      const missed = unread + set.length - kept;
      // Counts only: neither a value nor a site's name goes to the log.
      this.ctx.log(`browser: ${kept} cookies from Chrome, ${missed} not`);
      if (!kept) return "none";
      if (a.into === NEW_PROFILE) this.here.add(id, this.state.profiles.find((p) => p.dir === this.state.profile)?.name ?? "Chrome");
      this.here.brought({ profile: this.state.profile, sites, into: id });
      this.state.into = id;
      this.state.done = this.ctx.i18n.t(missed ? "browserImportDoneSome" : "browserImportDone", { sites: sites.length, missed, name: this.here.name(id) });
      this.brought(id);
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
    const from = this.state.profiles.find((p) => p.dir === this.state.profile)?.name;
    const view: ImportView = {
      ...this.state,
      targets: this.here.all(),
      dark: nativeTheme.shouldUseDarkColors,
      words: {
        title: t("browserImport"), body: t("browserImportBody"), profile: t("browserImportProfile"), search: t("browserImportSearch"), all: t("browserImportAll"), import: t("browserImportGo"), importing: t("browserImportBusy"), cancel: t("browserImportCancel"), close: t("browserImportClose"), allow: t("browserImportAllow"), into: t("browserImportInto"), intoNew: from ? t("browserImportIntoNew", { name: from }) : t("browserProfileNew"), folder: t("browserImportFolder"), empty: t("browserImportEmpty"),
        denied: t("browserImportDenied", { brand: this.ctx.brand }), absent: t("browserImportAbsent"), format: t("browserImportFormat"), key: t("browserImportKey"), none: t("browserImportNone"),
      },
    };
    this.win.webContents.send(IMPORT.view, view);
  }
}
