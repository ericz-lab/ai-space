/**
 * The client's browser (docs/browser.md#in-the-client): one window whose tabs are in
 * spaces, the person's and one for each agent's task, on sessions of its own (`browserPartition`), so a sign-in made here
 * is there for the next task and no Space's cookies ever are. A page is sandboxed, has no preload and
 * no Node; a pop-up is another tab and keeps its opener, as sign-in windows need.
 */
import { join } from "node:path";
import { app, BrowserWindow, nativeTheme, type Session, session as electronSession, type WebContents, WebContentsView } from "electron";
import { BAR_HEIGHT, BROWSER, type BrowserAct, browserPartition, type BrowserView, chromeIdentity, isAccount, parseAct, STRIP_HEIGHT, typedAddress } from "../../shared/browser.ts";
import type { Ctx } from "../ctx.ts";
import { ChromeImport } from "./chrome-import.ts";
import { BrowserPage, type Fields } from "./page.ts";

/** `wc` is kept: a view forgets its contents once they are destroyed. */
type Tab = { id: number; view: WebContentsView; wc: WebContents; page: BrowserPage; account: string; task?: Task };
type Task = { id: string; name: string; who: "agent" | "person"; reason: string; say: (event: string, m?: Fields) => void };

const MAX_TABS = 40;
const spaceOf = (t: Tab): string => t.task?.id ?? "";

export class ClientBrowser {
  private win: BrowserWindow | null = null;
  private tabs: Tab[] = [];
  private readonly tasks = new Map<string, Task>();
  private readonly dressed = new WeakSet<Session>();
  /** The space on show ("" is the person's), and the tab each space is at. */
  private space = "";
  private readonly at = new Map<string, number>();
  private next = 1;
  private quitting = false;
  private readonly identity;
  private readonly chrome: ChromeImport;

  constructor(private readonly ctx: Ctx) {
    this.identity = chromeIdentity({ chrome: process.versions.chrome, platform: ctx.platform, systemVersion: process.getSystemVersion(), arch: process.arch });
    this.chrome = new ChromeImport(ctx, () => {
      // Signed in now: what shows a sign-in page is asked again, but nothing an agent is at.
      for (const t of this.tabs) if (t.task?.who !== "agent" && /^https?:/i.test(t.wc.getURL())) t.wc.reload();
    });
    app.on("will-quit", () => { this.quitting = true; });
    nativeTheme.on("updated", () => this.draw());
  }

  /** The person opens it: the window as it was, or with a first empty tab. */
  show(): void {
    const win = this.window();
    if (!this.tabs.length) this.go("");
    win.show();
    win.focus();
  }

  // Agents' tasks (features/browser.ts carries them from the Server).

  async open(id: string, o: { name: string; account: unknown }, say: Task["say"]): Promise<void> {
    if (!isAccount(o.account)) throw new Error("no such account");
    const task: Task = { id, name: o.name.slice(0, 80), who: "agent", reason: "", say };
    this.tasks.set(id, task);
    const win = this.window();
    const idle = !win.isVisible() || !this.tabs.length;
    this.add(o.account, task);
    // Seen, without taking the keyboard, or the tab, from what the person is doing.
    if (idle) this.go(id);
    if (!win.isVisible()) win.showInactive();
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
      if (task.who === "person" && !this.win?.isFocused()) this.go(id);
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
    this.at.delete(id);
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
        this.at.delete(task.id);
        task.say("closed");
      }
    }
    const space = spaceOf(tab);
    if (this.at.get(space) !== tab.id && this.tabs.some((t) => spaceOf(t) === space)) return this.draw();
    const next = this.tabs.slice(i).find((t) => spaceOf(t) === space) ?? this.tabs.slice(0, i).findLast((t) => spaceOf(t) === space);
    if (next) return this.select(next);
    this.at.delete(space);
    if (this.space !== space) return this.draw();
    // The space is over: the person's own tabs, or the window's end when it was the last of those.
    const other = this.tabs.find((t) => !t.task) ?? this.tabs[0];
    if (other) this.go(spaceOf(other));
    else if (tab.task) this.go("");
    else setImmediate(() => { if (!this.tabs.length) this.win?.close(); });
  }

  /** Puts a space on show. */
  private go(space: string): void {
    this.space = space;
    const own = this.tabs.filter((t) => spaceOf(t) === space);
    const tab = own.find((t) => t.id === this.at.get(space)) ?? own.at(-1);
    if (tab) this.select(tab);
    else if (!space) this.add("");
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
    if (a.do === "new") {
      this.space = "";
      return void this.add("");
    }
    if (a.do === "space") return this.tasks.has(a.space) || !a.space ? this.go(a.space) : undefined;
    if (a.do === "end") {
      for (const t of this.tabs.filter((x) => x.task && x.task.id === a.space)) this.close(t);
      return;
    }
    if (a.do === "import") return void (this.win && this.imports && this.chrome.open(this.win, this.sessionOf(tab?.account ?? "")));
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
      spaces: [{ id: "", name: t("browserMine") }, ...[...this.tasks.values()].map((x) => ({ id: x.id, name: x.name || t("browserNewTab"), who: x.who }))],
      space: this.space,
      tabs: this.tabs.filter((x) => spaceOf(x) === this.space).map((x) => ({ id: x.id, title: x.wc.isDestroyed() ? "" : x.wc.getTitle(), })),
      active: tab?.id ?? 0,
      url: (wc?.getURL() ?? "").replace(/^about:blank$/, ""),
      loading: wc?.isLoading() ?? false,
      back: wc?.navigationHistory.canGoBack() ?? false,
      forward: wc?.navigationHistory.canGoForward() ?? false,
      ...(tab?.task ? { task: { who: tab.task.who, name: tab.task.name, reason: tab.task.reason } } : {}),
      imports: this.imports,
      dark: nativeTheme.shouldUseDarkColors,
      words: { import: t("browserImport"), spaces: t("browserSpaces"), endTask: t("browserEndTask"), newTab: t("browserNewTab"), closeTab: t("browserCloseTab"), back: t("browserBack"), forward: t("browserForward"), reload: t("browserReload"), address: t("browserAddress"), agentHas: t("browserAgentHas"), personHas: t("browserPersonHas"), take: t("browserTake"), give: t("browserGive") },
    };
    this.win.webContents.send(BROWSER.view, view);
  }
}
