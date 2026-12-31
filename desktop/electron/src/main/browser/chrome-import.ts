/**
 * "Import from Chrome" (docs/browser.md#sign-ins-from-chrome): a sheet on the browser's window where the
 * person presses one of Chrome's profiles, or all of them, and the sign-ins of each go to a profile here made
 * for it, or the one it went to before. Only a press in that sheet starts it; no command, route or agent's task can.
 */
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { app, BrowserWindow, dialog, nativeTheme, type Session } from "electron";
import { IMPORT, type ImportAct, type ImportProblem, type ImportView, parseImportAct } from "../../shared/browser.ts";
import { PERMISSION_HELP, type PermissionHelp } from "../../shared/permission-helper.ts";
import type { Ctx } from "../ctx.ts";
import { ChromeError, type ChromeProfile, chromeCookies, chromeKey, chromeProfiles } from "./chrome-cookies.ts";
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
  private state: { profiles: ChromeProfile[] } & Pick<ImportView, "importing" | "busy" | "problem" | "done"> = { profiles: [], busy: false };

  constructor(
    private readonly ctx: Ctx,
    private readonly here: Profiles,
    private readonly sessionOf: (id: string) => Session,
    /** The cookies are in those profiles: the first comes up, and pages they had open are loaded again. */
    private readonly brought: (ids: string[]) => void,
  ) {}

  open(parent: BrowserWindow): void {
    if (this.win && !this.win.isDestroyed()) return this.win.focus();
    const win = new BrowserWindow({
      parent,
      modal: true,
      width: 520,
      height: 520,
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
    this.state = { profiles: [], busy: true };
    win.webContents.on("did-finish-load", () => this.draw());
    void win.loadFile(join(app.getAppPath(), "dist", "renderer", "browser", "import.html"));
    void this.start();
  }

  private async start(): Promise<void> {
    await this.trying(async () => {
      this.state.profiles = await chromeProfiles(chromeRoot());
      this.ctx.log(`browser: ${this.state.profiles.length} Chrome profiles`);
      if (!this.state.profiles.length) throw new ChromeError("absent");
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

  private async pressed(a: ImportAct): Promise<void> {
    if (a.do === "close") return this.win?.close();
    if (a.do === "allow") return this.allow();
    if (this.state.busy) return;
    if (a.do === "folder") return this.choose();
    const chosen = this.state.profiles.filter((p) => a.do === "all" || (a.do === "import" && p.dir === a.dir));
    if (chosen.length) await this.trying(() => this.bring(chosen));
  }

  /** macOS asks for the key once, for all of them. One without a sign-in is named, and the others still come. */
  private async bring(chosen: ChromeProfile[]): Promise<ImportProblem | undefined> {
    const password = await keychainPassword();
    if (!password) return "key";
    const key = chromeKey(password);
    const ids: string[] = [];
    const empty: string[] = [];
    let missed = 0;
    for (const from of chosen) {
      this.state.importing = from.dir;
      this.draw();
      // A profile never used has no cookies yet.
      const { cookies, unread } = await chromeCookies(chromeRoot(), from.dir, key).catch((e: unknown) => {
        if (e instanceof ChromeError && e.why === "absent") return { cookies: [], unread: 0 };
        throw e;
      });
      const before = this.here.fromChrome(from.dir);
      const id = before?.id ?? this.here.freeId();
      const into = this.sessionOf(id);
      const set = await Promise.allSettled(cookies.map((c) => into.cookies.set(c)));
      await into.cookies.flushStore();
      const kept = set.filter((r) => r.status === "fulfilled").length;
      const lost = unread + set.length - kept;
      // Counts only: neither a value nor a site's name goes to the log.
      this.ctx.log(`browser: ${kept} cookies from Chrome, ${lost} not`);
      missed += lost;
      if (!kept) {
        empty.push(from.name);
        continue;
      }
      if (!before) this.here.add(id, from.name, from.dir);
      this.here.brought(id);
      ids.push(id);
    }
    if (!ids.length) return "none";
    const t = this.ctx.i18n.t;
    this.state.done = [
      t("browserImportDone", { names: ids.map((id) => this.here.name(id)).join(" · ") }),
      empty.length ? t("browserImportDoneEmpty", { names: empty.join(" · ") }) : "",
      missed ? t("browserImportDoneMissed", { missed }) : "",
    ].filter(Boolean).join(" ");
    this.brought(ids);
    return undefined;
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
    this.state.importing = undefined;
    this.draw();
  }

  private draw(): void {
    if (!this.win || this.win.isDestroyed()) return;
    const t = this.ctx.i18n.t;
    const view: ImportView = {
      ...this.state,
      profiles: this.state.profiles.map((p) => ({ ...p, again: !!this.here.fromChrome(p.dir) })),
      dark: nativeTheme.shouldUseDarkColors,
      words: {
        title: t("browserImport"), body: t("browserImportBody"), all: t("browserImportAll"), import: t("browserImportGo"), again: t("browserImportAgain"), importing: t("browserImportBusy"), cancel: t("browserImportCancel"), close: t("browserImportClose"), allow: t("browserImportAllow"), folder: t("browserImportFolder"),
        denied: t("browserImportDenied", { brand: this.ctx.brand }), absent: t("browserImportAbsent"), format: t("browserImportFormat"), key: t("browserImportKey"), none: t("browserImportNone"),
      },
    };
    this.win.webContents.send(IMPORT.view, view);
  }
}
