/**
 * The client's browser (docs/browser.md#in-the-client): one window whose tabs are in
 * spaces, one for each profile (profiles.ts) and one for each agent's task, on sessions of its own (`browserPartition`), so a sign-in made here
 * is there for the next task and no Space's cookies ever are. A page is sandboxed, has no preload and
 * no Node; a pop-up is another tab and keeps its opener, as sign-in windows need.
 */
import { join } from "node:path";
import { app, BrowserWindow, dialog, Menu, nativeTheme, type Session, session as electronSession, type WebContents, WebContentsView } from "electron";
import { BAR_HEIGHT, BROWSER, type BrowserAct, browserPartition, type BrowserView, type BrowserProfile, chromeIdentity, parseAct, STRIP_HEIGHT, typedAddress } from "../../shared/browser.ts";
import type { Ctx } from "../ctx.ts";
import { ChromeImport } from "./chrome-import.ts";
import { BrowserPage, type Fields } from "./page.ts";
import { Profiles } from "./profiles.ts";

/** `wc` is kept: a view forgets its contents once they are destroyed. */
type Tab = { id: number; view: WebContentsView; wc: WebContents; page: BrowserPage; account: string; task?: Task };
type Task = { id: string; name: string; who: "agent" | "person"; reason: string; say: (event: string, m?: Fields) => void };

const MAX_TABS = 40;
/** A profile's id, or a task's with this before it. */
const TASK = "task:";
const spaceOf = (t: Tab): string => (t.task ? TASK + t.task.id : t.account);

export class ClientBrowser {
  private win: BrowserWindow | null = null;
  private tabs: Tab[] = [];
  private readonly tasks = new Map<string, Task>();
  private readonly dressed = new WeakSet<Session>();
  /** The space on show, and the tab each space is at. */
  private space = "";
  private readonly at = new Map<string, number>();
  private next = 1;
  private quitting = false;
  private naming?: string;
  private readonly profiles: Profiles;
  private readonly identity;
  private readonly chrome: ChromeImport;

  constructor(private readonly ctx: Ctx) {
    this.identity = chromeIdentity({ chrome: process.versions.chrome, platform: ctx.platform, systemVersion: process.getSystemVersion(), arch: process.arch });
    this.profiles = new Profiles(ctx);
    this.chrome = new ChromeImport(ctx, this.profiles, (id) => this.sessionOf(id), (ids) => {
      // Signed in now: what shows a sign-in page is asked again, but nothing an agent is at.
      for (const t of this.tabs) if (ids.includes(t.account) && t.task?.who !== "agent" && /^https?:/i.test(t.wc.getURL())) t.wc.reload();
      this.go(ids[0] ?? "");
    });
    app.on("will-quit", () => { this.quitting = true; });
    nativeTheme.on("updated", () => this.draw());
  }

  /** The person opens it: the window as it was, or with a first empty tab. */
  show(): void {
    const win = this.window();
    if (!this.tabs.length) this.go(this.profiles.has(this.space) ? this.space : "");
    win.show();
    win.focus();
  }

  // Agents' tasks (features/browser.ts carries them from the Server).

  /** The profiles, as an agent may name them. */
  accounts(): (BrowserProfile & { isDefault: boolean })[] {
    return this.profiles.all().map((p) => ({ ...p, isDefault: p.id === this.profiles.agents }));
  }

  /** Answers with the name of the profile it is in. */
  async open(id: string, o: { name: string; account: string }, say: Task["say"]): Promise<string> {
    const profile = this.profiles.find(o.account);
    if (!profile) throw new Error(`the client's browser has no profile "${o.account}"; it has ${this.profiles.all().map((p) => p.name).join(", ")}`);
    const task: Task = { id, name: o.name.slice(0, 80), who: "agent", reason: "", say };
    this.tasks.set(id, task);
    const win = this.window();
    const idle = !win.isVisible() || !this.tabs.length;
    this.add(profile.id, task);
    // Seen, without taking the keyboard, or the tab, from what the person is doing.
    if (idle) this.go(TASK + id);
    if (!win.isVisible()) win.showInactive();
    return profile.name;
  }

  async act(id: string, op: string, m: Fields): Promise<Fields> {
    const task = this.tasks.get(id);
    const tab = this.tabOf(id);
    if (!task || !tab) throw new Error("the page was closed");
    if (op === "close") return this.end(id), {};
    if (op === "control") {
      task.who = m.who === "person" ? "person" : "agent";
      task.reason = typeof m.reason === "string" ? m.reason : "";
      for (const t of this.tabs) if (t.task === task) t.page.answersDialogs = task.who === "agent";
      // Handed over: brought up, unless the person is at something else in this window just now.
      if (task.who === "person" && !this.win?.isFocused()) this.go(TASK + id);
      this.draw();
      return {};
    }
    const answer = await tab.page.do(op, m);
    if (op !== "click" && op !== "settle") return answer;
    // A click may open another page (a sign-in window), and one there may close it: the answer is of the page then worked in.
    for (let at = op === "settle" ? tab : undefined, last = answer; ; ) {
      const now = this.tabOf(id);
      if (!now) throw new Error("the page was closed");
      if (now === at) return last;
      at = now;
      last = await now.page.do("settle", {}).catch((e: Error) => { if (now.wc.isDestroyed()) return {}; throw e; });
    }
  }

  /** Every task's pages, when the Server is gone. */
  endAll(): void {
    for (const id of [...this.tasks.keys()]) this.end(id);
  }

  private end(id: string): void {
    this.tasks.delete(id);
    this.at.delete(TASK + id);
    for (const t of this.tabs.filter((x) => x.task?.id === id)) this.close(t);
  }

  /** The newest of a task's pages is the one worked in: a sign-in window, then again what was behind it. */
  private tabOf = (id: string): Tab | undefined => this.tabs.filter((t) => t.task?.id === id).at(-1);

  // The window.

  private window(): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) return this.win;
    const win = new BrowserWindow({
      width: 1280,
      height: 860,
      minWidth: 480,
      minHeight: 360,
      show: false,
      title: this.ctx.i18n.t("browserMenu"),
      backgroundColor: nativeTheme.shouldUseDarkColors ? "#242426" : "#ececee",
      webPreferences: { preload: join(app.getAppPath(), "dist", "browser-preload.cjs"), partition: "browser-bar", sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, spellcheck: false },
    });
    this.win = win;
    const wc = win.webContents;
    wc.on("will-navigate", (e) => e.preventDefault());
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    wc.on("page-title-updated", (e) => e.preventDefault());
    wc.ipc.on(BROWSER.act, (_e, raw) => {
      const a = parseAct(raw);
      if (a) this.pressed(a);
    });
    wc.on("did-finish-load", () => this.draw());
    void win.loadFile(join(app.getAppPath(), "dist", "renderer", "browser", "index.html"));
    win.on("resize", () => this.place());
    win.on("close", (e) => {
      // Work under way goes on out of sight; without any, the window and its pages end.
      if (this.quitting || !this.tasks.size) return;
      e.preventDefault();
      win.hide();
    });
    win.on("closed", () => {
      this.win = null;
      const pages = this.tabs;
      this.tabs = [];
      this.at.clear();
      this.space = "";
      for (const t of pages) if (!t.wc.isDestroyed()) t.wc.close();
      for (const t of this.tasks.values()) t.say("closed");
      this.tasks.clear();
    });
    return win;
  }

  private sessionOf(account: string): Session {
    const ses = electronSession.fromPartition(browserPartition(account));
    if (this.dressed.has(ses)) return ses;
    this.dressed.add(ses);
    ses.setUserAgent(this.identity.userAgent);
    const allowed = (p: string) => p === "clipboard-sanitized-write" || p === "fullscreen";
    ses.setPermissionRequestHandler((_wc, p, cb) => cb(allowed(p)));
    ses.setPermissionCheckHandler((_wc, p) => allowed(p));
    ses.setDevicePermissionHandler(() => false);
    ses.on("will-download", (e, _item, wc) => {
      // A file is the person's to take, with the system's save dialog.
      if (this.tabs.find((t) => t.wc === wc)?.task?.who === "agent") e.preventDefault();
    });
    return ses;
  }

  private add(account: string, task?: Task, adopted?: WebContents): Tab {
    const view = new WebContentsView(
      adopted
        ? { webContents: adopted }
        : { webPreferences: { session: this.sessionOf(account), sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, navigateOnDragDrop: false, backgroundThrottling: false } },
    );
    view.setBackgroundColor("#ffffff");
    const wc = view.webContents;
    wc.setMaxListeners(30);
    const tab: Tab = { id: this.next++, view, wc, page: new BrowserPage(wc, this.identity, !!adopted), account, task };
    tab.page.answersDialogs = task?.who === "agent";
    if (task) {
      const before = this.tabOf(task.id);
      this.eventsOf(tab, task);
      void tab.page.keepDrawing().catch(() => undefined);
      if (before) void before.page.handCast(tab.page).then(() => task.say("page")).catch(() => undefined);
    }
    this.tabs.push(tab);
    // Under the rest: `select` brings it up where its space is on show.
    this.win?.contentView.addChildView(view, 0);
    for (const ev of ["page-title-updated", "did-navigate", "did-navigate-in-page", "did-start-loading", "did-stop-loading"] as const) wc.on(ev as "did-stop-loading", () => this.draw());
    wc.on("will-attach-webview", (e) => e.preventDefault());
    const webOnly = (e: { url: string; preventDefault(): void }) => {
      if (!/^(https?|about|blob|data):/i.test(e.url)) e.preventDefault();
    };
    wc.on("will-navigate", webOnly);
    wc.on("will-redirect", webOnly);
    wc.setWindowOpenHandler((d) => {
      if (!/^(https?:|about:blank|blob:|$)/i.test(d.url) || this.tabs.length >= MAX_TABS) return { action: "deny" };
      return { action: "allow", createWindow: (o) => this.add(account, tab.task, (o as { webContents?: WebContents }).webContents).wc };
    });
    wc.on("destroyed", () => this.gone(tab));
    this.select(tab);
    return tab;
  }

  private eventsOf(tab: Tab, task: Task): void {
    tab.page.onEvent = (e) => {
      // Only the page worked in is the task's.
      if (this.tabOf(task.id) === tab) task.say(String(e.event), e);
    };
  }

  private close(tab: Tab): void {
    if (!tab.wc.isDestroyed()) tab.wc.close();
  }

  private gone(tab: Tab): void {
    const i = this.tabs.indexOf(tab);
    if (i < 0) return;
    this.tabs.splice(i, 1);
    if (this.win && !this.win.isDestroyed()) this.win.contentView.removeChildView(tab.view);
    const task = tab.task;
    if (task && this.tasks.has(task.id)) {
      if (this.tabOf(task.id)) task.say("page");
      else {
        this.tasks.delete(task.id);
        this.at.delete(TASK + task.id);
        task.say("closed");
      }
    }
    const space = spaceOf(tab);
    if (this.at.get(space) !== tab.id && this.tabs.some((t) => spaceOf(t) === space)) return this.draw();
    const next = this.tabs.slice(i).find((t) => spaceOf(t) === space) ?? this.tabs.slice(0, i).findLast((t) => spaceOf(t) === space);
    if (next) return this.select(next);
    this.at.delete(space);
    if (this.space !== space) return this.draw();
    // The space has no page left: the person's own tabs, or the window's end when it was the last of those.
    const other = this.tabs.find((t) => !t.task) ?? this.tabs[0];
    if (other) this.go(spaceOf(other));
    else if (tab.task) this.go(this.profiles.has(tab.account) ? tab.account : "");
    else setImmediate(() => { if (!this.tabs.length) this.win?.close(); });
  }

  /** Puts a space on show. */
  private go(space: string): void {
    this.space = space;
    const own = this.tabs.filter((t) => spaceOf(t) === space);
    const tab = own.find((t) => t.id === this.at.get(space)) ?? own.at(-1);
    if (tab) this.select(tab);
    else if (!space.startsWith(TASK)) this.add(space);
  }

  private front(): Tab | undefined {
    return this.tabs.find((t) => t.id === this.at.get(this.space));
  }

  /** The tab its space is at. Only the space on show shows it: another's change is not seen. */
  private select(tab: Tab): void {
    this.at.set(spaceOf(tab), tab.id);
    // All stay on the window, so that one an agent works in is drawn; the one on show is on top.
    if (spaceOf(tab) === this.space && this.win && !this.win.isDestroyed()) this.win.contentView.addChildView(tab.view);
    this.draw();
  }

  private pressed(a: BrowserAct): void {
    const tab = this.front();
    if (a.do === "new") return this.space.startsWith(TASK) ? undefined : void this.add(this.space);
    if (a.do === "newProfile") return this.newProfile();
    if (a.do === "name") return this.name(a.space, a.text);
    if (a.do === "menu") return this.menu(a.space);
    if (a.do === "space") return this.profiles.has(a.space) || this.tasks.has(a.space.slice(TASK.length)) ? this.go(a.space) : undefined;
    if (a.do === "end") {
      for (const t of this.tabs.filter((x) => x.task && spaceOf(x) === a.space)) this.close(t);
      return;
    }
    if (a.do === "import") return void (this.win && this.imports && this.chrome.open(this.win));
    if (a.do === "tab" || a.do === "close") {
      const t = this.tabs.find((x) => x.id === a.id);
      if (!t) return;
      return a.do === "tab" ? this.select(t) : this.close(t);
    }
    if (!tab) return;
    if (a.do === "take" || a.do === "give") return tab.task?.say(a.do);
    // The page is the agent's until the person takes it.
    if (tab.task?.who === "agent") return;
    const wc = tab.wc;
    if (a.do === "back") wc.navigationHistory.goBack();
    else if (a.do === "forward") wc.navigationHistory.goForward();
    else if (a.do === "reload") wc.reload();
    else if (a.do === "go") {
      const url = typedAddress(a.text);
      if (!url) return this.draw();
      void tab.page.load(url).catch((e: Error) => this.ctx.log(`browser: ${e.message}`));
      wc.focus();
    }
  }

  private newProfile(): void {
    const id = this.profiles.freeId();
    this.profiles.add(id, this.ctx.i18n.t("browserProfile"));
    this.naming = id;
    this.go(id);
  }

  /** Typed in the bar; nothing typed leaves the name it has. */
  private name(id: string, text: string): void {
    this.naming = undefined;
    if (text.trim() && this.profiles.has(id)) this.profiles.rename(id, text);
    this.draw();
  }

  private menu(id: string): void {
    if (!this.win || !this.profiles.has(id)) return;
    const t = this.ctx.i18n.t;
    Menu.buildFromTemplate([
      { label: t("browserProfileRename"), click: () => { this.naming = id; this.draw(); } },
      { label: t("browserProfileAgents"), type: "checkbox", checked: this.profiles.agents === id, click: () => { this.profiles.forAgents(id); this.draw(); } },
      { type: "separator" },
      { label: t("browserProfileDelete"), enabled: !!id && !this.tabs.some((x) => x.task && x.account === id), click: () => void this.remove(id) },
    ]).popup({ window: this.win });
  }

  /** A profile goes with its tabs and its sign-ins, once the person says so. */
  private async remove(id: string): Promise<void> {
    if (!this.win) return;
    const t = this.ctx.i18n.t;
    const { response } = await dialog.showMessageBox(this.win, { type: "warning", message: t("browserProfileDeleteAsk", { name: this.profiles.name(id) }), detail: t("browserProfileDeleteSay"), buttons: [t("browserProfileDelete"), t("browserImportCancel")], defaultId: 1, cancelId: 1 });
    if (response !== 0 || this.tabs.some((x) => x.task && x.account === id)) return;
    this.profiles.remove(id);
    if (this.space === id) this.go("");
    for (const x of this.tabs.filter((x) => x.account === id)) this.close(x);
    this.at.delete(id);
    this.draw();
    const ses = this.sessionOf(id);
    await ses.clearStorageData();
    await ses.clearCache();
  }

  /** Chrome's cookies are read on macOS only: elsewhere it seals them in other ways. */
  private get imports(): boolean {
    return process.platform === "darwin";
  }

  private place(): void {
    if (!this.win || this.win.isDestroyed()) return;
    const { width, height } = this.win.getContentBounds();
    for (const t of this.tabs) {
      const y = BAR_HEIGHT + (t.task ? STRIP_HEIGHT : 0);
      t.view.setBounds({ x: 0, y, width, height: Math.max(0, height - y) });
    }
  }

  private draw(): void {
    if (!this.win || this.win.isDestroyed()) return;
    this.place();
    const t = this.ctx.i18n.t;
    const tab = this.front();
    const wc = tab && !tab.wc.isDestroyed() ? tab.wc : undefined;
    const view: BrowserView = {
      spaces: [
        ...this.profiles.all().map((p) => ({ ...p, agents: p.id === this.profiles.agents })),
        ...[...this.tasks.values()].map((x) => ({ id: TASK + x.id, name: x.name || t("browserNewTab"), who: x.who, profile: this.profiles.name(this.tabOf(x.id)?.account ?? "") })),
      ],
      ...(this.naming === undefined ? {} : { naming: this.naming }),
      space: this.space,
      tabs: this.tabs.filter((x) => spaceOf(x) === this.space).map((x) => ({ id: x.id, title: x.wc.isDestroyed() ? "" : x.wc.getTitle().replace(/^about:blank$/, ""), })),
      active: tab?.id ?? 0,
      url: (wc?.getURL() ?? "").replace(/^about:blank$/, ""),
      loading: wc?.isLoading() ?? false,
      back: wc?.navigationHistory.canGoBack() ?? false,
      forward: wc?.navigationHistory.canGoForward() ?? false,
      ...(tab?.task ? { task: { who: tab.task.who, name: tab.task.name, reason: tab.task.reason } } : {}),
      imports: this.imports,
      dark: nativeTheme.shouldUseDarkColors,
      words: { import: t("browserImport"), newProfile: t("browserProfileNew"), profileName: t("browserProfileName"), profileMenu: t("browserProfileMenu"), forAgents: t("browserProfileAgentsSay"), spaces: t("browserSpaces"), endTask: t("browserEndTask"), newTab: t("browserNewTab"), closeTab: t("browserCloseTab"), back: t("browserBack"), forward: t("browserForward"), reload: t("browserReload"), address: t("browserAddress"), agentHas: t("browserAgentHas"), personHas: t("browserPersonHas"), take: t("browserTake"), give: t("browserGive") },
    };
    this.win.webContents.send(BROWSER.view, view);
  }
}
