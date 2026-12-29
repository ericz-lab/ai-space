import { randomBytes } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { TicketBook } from "../auth/passphrase.ts";
import { decode, type Fields, fields, fieldsOrNull } from "../decode.ts";
import type { WsAttachment, WsData } from "../terminal/service.ts";
import type { CdpEvent } from "./cdp.ts";
import { type Chrome, findChrome, launchChrome } from "./chrome.ts";
import { FOCUS_JS, locateJs, SNAPSHOT_JS } from "./snapshot.ts";

/**
 * Agents' browser (docs/browser.md): each task is one page in the headless Chrome of an account's own
 * profile. Exactly one side has the page at a time. The agent acts through `act`; it hands the page to
 * the person with `ask`, and from then until the person gives it back nothing of the page reaches it.
 * The person sees the page over a socket (`view`), as pictures, and answers with touches and text.
 */

export class BrowserError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export type TaskView = { id: string; name: string; account: string; control: "agent" | "person"; reason: string; url: string; title: string; createdAt: number };

type Page = { target: string; session: string; world?: number };
type Task = Omit<TaskView, "url" | "title"> & { chrome: Chrome; page: Page; pages: Page[]; viewer?: Viewer; waiters: Set<() => void> };

const ACCOUNT = /^[a-z0-9][a-z0-9-]{0,39}$/;
const DESKTOP = { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false };
/** Pictures sent and not yet drawn: enough that a far phone is not held to one per round trip, few enough that none is old. */
const IN_FLIGHT = 3;
const LOAD_MS = 20_000;
const MAX_TASKS = 8;
const KEYS: Record<string, { code: string; vk: number; text?: string }> = {
  Enter: { code: "Enter", vk: 13, text: "\r" }, Tab: { code: "Tab", vk: 9 }, Escape: { code: "Escape", vk: 27 }, Backspace: { code: "Backspace", vk: 8 },
  ArrowUp: { code: "ArrowUp", vk: 38 }, ArrowDown: { code: "ArrowDown", vk: 40 }, ArrowLeft: { code: "ArrowLeft", vk: 37 }, ArrowRight: { code: "ArrowRight", vk: 39 },
};

const num = (v: unknown, min: number, max: number): number => (typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : min);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

export type BrowserOptions = {
  env: Record<string, string | undefined>;
  dataDir: string;
  /** Tells the person that a page waits for them. */
  notify?: (task: TaskView) => Promise<unknown>;
};

export class BrowserService {
  readonly enabled: boolean;
  private readonly chromes = new Map<string, Promise<Chrome>>();
  private readonly tasks = new Map<string, Task>();
  private readonly tickets = new TicketBook<string>({ ttlMs: 30_000 });

  constructor(private readonly opts: BrowserOptions) {
    this.enabled = ["1", "true", "yes", "on"].includes(opts.env.SPACE_BROWSER_ENABLED?.trim().toLowerCase() ?? "");
  }

  accounts(): string[] {
    try {
      return readdirSync(this.profiles, { withFileTypes: true }).filter((d) => d.isDirectory() && ACCOUNT.test(d.name)).map((d) => d.name).sort();
    } catch {
      return [];
    }
  }

  async list(): Promise<TaskView[]> {
    return Promise.all([...this.tasks.values()].map((t) => this.view(t)));
  }

  async open(input: { name: string; account: string; url: string }): Promise<TaskView> {
    const name = input.name.trim().slice(0, 80);
    if (!name) throw new BrowserError(400, "a task needs a name");
    if (!ACCOUNT.test(input.account)) throw new BrowserError(400, "an account is lower-case letters, digits and hyphens, at most 40");
    const url = webUrl(input.url);
    if (this.tasks.size >= MAX_TASKS) throw new BrowserError(429, `${MAX_TASKS} browser tasks are open; finish one first`);
    const chrome = await this.chrome(input.account);
    const { targetId } = await chrome.cdp.send("Target.createTarget", { url: "about:blank", newWindow: true });
    const task: Task = { id: randomBytes(6).toString("hex"), name, account: input.account, control: "agent", reason: "", createdAt: Date.now(), chrome, page: { target: str(targetId), session: "" }, pages: [], waiters: new Set() };
    this.tasks.set(task.id, task);
    try {
      await this.attach(task, str(targetId));
      await this.goto(task, url);
    } catch (e) {
      await this.finish(task.id);
      throw e;
    }
    return this.view(task);
  }

  /** One thing the agent does. Refused while the person has the page, looking included. */
  async act(id: string, input: Fields): Promise<Fields> {
    const t = this.task(id);
    const mine = () => {
      if (t.control !== "agent") throw new BrowserError(409, "the person has this page now; wait until they give it back");
    };
    mine();
    const answer = await this.perform(t, input, mine);
    // The person may have taken the page while this ran: what was read then is not the agent's.
    mine();
    return answer;
  }

  private async perform(t: Task, input: Fields, mine: () => void): Promise<Fields> {
    const ref = typeof input.ref === "number" ? input.ref : 0;
    const locate = async (select: boolean) => {
      const at = fieldsOrNull(await this.inWorld(t, locateJs(ref, select), false));
      if (!at) throw new BrowserError(409, `[${ref}] is not on the page any more; take a new snapshot`);
      mine();
      return { x: num(at.x, 0, 1e5), y: num(at.y, 0, 1e5) };
    };
    switch (input.do) {
      case "goto":
        await this.goto(t, webUrl(str(input.url)));
        return this.look(t);
      case "snapshot":
        return this.look(t);
      case "click": {
        const at = await locate(false);
        await this.mouse(t, "mousePressed", at.x, at.y);
        await this.mouse(t, "mouseReleased", at.x, at.y);
        await this.settle(t);
        return this.look(t);
      }
      case "fill":
        await locate(true);
        await this.key(t, "Backspace");
        await this.send(t, "Input.insertText", { text: str(input.text) });
        return { ok: true };
      case "press":
        await this.key(t, str(input.key));
        await this.settle(t);
        return this.look(t);
      case "screenshot":
        return { png: (await this.send(t, "Page.captureScreenshot", { format: "png" })).data };
      default:
        throw new BrowserError(400, "do is goto, snapshot, click, fill, press or screenshot");
    }
  }

  /** The agent hands the page to the person, with what it needs from them. */
  async ask(id: string, reason: string): Promise<TaskView> {
    const t = this.task(id);
    if (!reason.trim()) throw new BrowserError(400, "say what the person should do");
    t.control = "person";
    t.reason = reason.trim().slice(0, 300);
    this.tell(t);
    const view = await this.view(t);
    await this.opts.notify?.(view).catch((e) => console.error(`[browser] notification: ${(e as Error).message}`));
    return view;
  }

  /** Until the agent has the page, or `ms` passed. */
  async wait(id: string, ms: number): Promise<TaskView> {
    const t = this.task(id);
    if (t.control === "person") {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          t.waiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, ms);
        t.waiters.add(done);
      });
    }
    return this.view(this.task(id));
  }

  async finish(id: string): Promise<void> {
    const t = this.task(id);
    this.tasks.delete(id);
    for (const w of [...t.waiters]) w();
    t.viewer?.close("the task ended");
    for (const p of t.pages) await t.chrome.cdp.send("Target.closeTarget", { targetId: p.target }).catch(() => undefined);
    if (![...this.tasks.values()].some((o) => o.account === t.account)) await this.closeChrome(t.account);
  }

  async stop(): Promise<void> {
    for (const t of this.tasks.values()) t.viewer?.close("ai-space stopped");
    this.tasks.clear();
    await Promise.all([...this.chromes.keys()].map((a) => this.closeChrome(a)));
  }

  // The person's side.

  ticket(id: string): string {
    return this.tickets.issue(this.task(id).id).ticket;
  }

  redeem(ticket: string): WsAttachment | undefined {
    const r = this.tickets.redeem(ticket);
    const task = r && !r.expired ? this.tasks.get(r.value) : undefined;
    return task ? new Viewer(this, task) : undefined;
  }

  /**
   * @internal The viewer's: the page at the size of the person's screen while they have it. `scale` draws it
   * that much larger: the screencast has one pixel per pixel of the view, which would be soft on a phone.
   * (A screenshot of the still page instead can hang the page's input when it meets a navigation.)
   */
  async show(t: Task, size: { width: number; height: number; scale: number }): Promise<void> {
    if (t.control === "person") await this.layout(t, { width: size.width, height: size.height, deviceScaleFactor: size.scale, mobile: size.width < 700 }, size.scale);
    // A running one keeps its size and refuses a second start.
    await this.send(t, "Page.stopScreencast");
    await this.send(t, "Page.startScreencast", { format: "jpeg", quality: 70, maxWidth: size.width * size.scale, maxHeight: size.height * size.scale });
  }

  /** @internal */
  async input(t: Task, m: Fields): Promise<string | undefined> {
    if (m.t === "take") {
      t.control = "person";
      this.tell(t);
      return undefined;
    }
    if (t.control !== "person") return undefined;
    // Chrome takes a touch where it is on the enlarged view.
    const k = t.viewer?.scale ?? 1;
    const x = num(m.x, 0, 4000) * k;
    const y = num(m.y, 0, 4000) * k;
    switch (m.t) {
      case "tap":
        await this.mouse(t, "mousePressed", x, y);
        await this.mouse(t, "mouseReleased", x, y);
        // A tap that opened another page has no focus to tell.
        return str(await this.inWorld(t, FOCUS_JS, true).catch(() => ""));
      case "down":
        await this.mouse(t, "mousePressed", x, y);
        return undefined;
      case "move":
        await this.mouse(t, "mouseMoved", x, y, 1);
        return undefined;
      case "up":
        await this.mouse(t, "mouseReleased", x, y);
        return undefined;
      case "scroll":
        await this.send(t, "Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY: num(m.dy, -5000, 5000) * k });
        return undefined;
      case "text":
        await this.send(t, "Input.insertText", { text: str(m.text).slice(0, 5000) });
        return undefined;
      case "key":
        await this.key(t, str(m.key));
        return undefined;
      case "back":
        await this.inWorld(t, "history.back()", true);
        return undefined;
      case "done": {
        t.control = "agent";
        t.reason = "";
        await this.layout(t, DESKTOP);
        this.tell(t);
        for (const w of [...t.waiters]) w();
        return undefined;
      }
      default:
        return undefined;
    }
  }

  /** @internal */
  detach(t: Task, v: Viewer): void {
    if (t.viewer !== v) return;
    t.viewer = undefined;
    void this.send(t, "Page.stopScreencast").catch(() => undefined);
  }

  // The browser's side.

  private get profiles(): string {
    return join(this.opts.dataDir, "browser", "accounts");
  }

  private task(id: string): Task {
    const t = this.tasks.get(id);
    if (!t) throw new BrowserError(404, `no browser task ${id}`);
    return t;
  }

  private async view(t: Task): Promise<TaskView> {
    const info = fieldsOrNull((await t.chrome.cdp.send("Target.getTargetInfo", { targetId: t.page.target }).catch(() => ({}) as Fields)).targetInfo) ?? {};
    return { id: t.id, name: t.name, account: t.account, control: t.control, reason: t.reason, url: str(info.url), title: str(info.title), createdAt: t.createdAt };
  }

  private tell(t: Task): void {
    void this.view(t).then((task) => t.viewer?.say({ t: "task", task }));
  }

  private chrome(account: string): Promise<Chrome> {
    const running = this.chromes.get(account);
    if (running) return running;
    const binary = findChrome(this.opts.env);
    if (!binary) return Promise.reject(new BrowserError(503, "no Chrome or Chromium on this machine (SPACE_BROWSER_CHROME names one)"));
    const started = launchChrome(binary, join(this.profiles, account), this.opts.env, () => this.gone(account)).then(async (c) => {
      c.cdp.on((e) => void this.event(c, e).catch((err) => console.error(`[browser] ${e.method}: ${(err as Error).message}`)));
      await c.cdp.send("Target.setDiscoverTargets", { discover: true });
      await c.cdp.send("Browser.setDownloadBehavior", { behavior: "deny" });
      return c;
    });
    this.chromes.set(account, started);
    started.catch(() => this.chromes.delete(account));
    return started;
  }

  private async closeChrome(account: string): Promise<void> {
    const c = this.chromes.get(account);
    this.chromes.delete(account);
    await (await c?.catch(() => undefined))?.close();
  }

  private gone(account: string): void {
    this.chromes.delete(account);
    for (const t of [...this.tasks.values()].filter((o) => o.account === account)) {
      this.tasks.delete(t.id);
      for (const w of [...t.waiters]) w();
      t.viewer?.close("the browser closed");
    }
  }

  private async event(chrome: Chrome, e: CdpEvent): Promise<void> {
    if (e.method === "Target.targetCreated") {
      // A window the task's page opened (a sign-in pop-up) becomes the task's page until it closes.
      const info = fieldsOrNull(e.params.targetInfo) ?? {};
      const t = [...this.tasks.values()].find((o) => o.chrome === chrome && o.pages.some((p) => p.target === info.openerId));
      if (t && info.type === "page") await this.attach(t, str(info.targetId));
      return;
    }
    if (e.method === "Target.targetDestroyed") {
      const t = [...this.tasks.values()].find((o) => o.pages.some((p) => p.target === e.params.targetId));
      if (!t) return;
      t.pages = t.pages.filter((p) => p.target !== e.params.targetId);
      const last = t.pages.at(-1);
      if (!last) await this.finish(t.id);
      else if (t.page.target === e.params.targetId) {
        t.page = last;
        await t.viewer?.restart();
        this.tell(t);
      }
      return;
    }
    const t = [...this.tasks.values()].find((o) => o.page.session === e.sessionId && e.sessionId);
    if (!t) return;
    if (e.method === "Page.screencastFrame") {
      void this.send(t, "Page.screencastFrameAck", { sessionId: e.params.sessionId }).catch(() => undefined);
      t.viewer?.frame(Buffer.from(str(e.params.data), "base64"));
    } else if (e.method === "Page.javascriptDialogOpening") {
      // A native dialog stops the page. A notice is passed; a question is answered no.
      await this.send(t, "Page.handleJavaScriptDialog", { accept: e.params.type === "alert" || e.params.type === "beforeunload" });
    } else if (e.method === "Page.frameNavigated" && !fieldsOrNull(e.params.frame)?.parentId) {
      t.page.world = undefined;
      this.tell(t);
    }
  }

  private async attach(t: Task, target: string): Promise<void> {
    const { sessionId } = await t.chrome.cdp.send("Target.attachToTarget", { targetId: target, flatten: true });
    t.page = { target, session: str(sessionId) };
    t.pages.push(t.page);
    await this.send(t, "Page.enable");
    await this.send(t, "Runtime.enable");
    if (t.viewer) await t.viewer.restart();
    else await this.layout(t, DESKTOP);
    this.tell(t);
  }

  private async layout(t: Task, page: typeof DESKTOP, scale = 1): Promise<void> {
    await this.send(t, "Emulation.setDeviceMetricsOverride", { ...page, scale });
    await this.send(t, "Emulation.setVisibleSize", { width: page.width * scale, height: page.height * scale });
  }

  private send(t: Task, method: string, params: Fields = {}): Promise<Fields> {
    return t.chrome.cdp.send(method, params, t.page.session);
  }

  private async goto(t: Task, url: string): Promise<void> {
    const r = await this.send(t, "Page.navigate", { url });
    if (r.errorText) throw new BrowserError(502, `${url} did not open: ${String(r.errorText)}`);
    await this.settle(t);
  }

  /** Until the document is loaded and has stopped changing for a moment. */
  private async settle(t: Task): Promise<void> {
    const deadline = Date.now() + LOAD_MS;
    let last = "";
    while (Date.now() < deadline) {
      await Bun.sleep(300);
      const now = str(await this.inWorld(t, `document.readyState === "complete" ? location.href + "|" + document.getElementsByTagName("*").length : ""`, true).catch(() => ""));
      if (now && now === last) return;
      last = now;
    }
  }

  private async look(t: Task): Promise<Fields> {
    const text = str(await this.inWorld(t, SNAPSHOT_JS, true));
    const { url, title } = await this.view(t);
    return { url, title, text };
  }

  /** `fresh`: a new world may be made; false keeps to the one the last snapshot numbered. */
  private async inWorld(t: Task, expression: string, fresh: boolean): Promise<unknown> {
    if (t.page.world === undefined) {
      if (!fresh) return null;
      const { frameTree } = await this.send(t, "Page.getFrameTree");
      const frame = fieldsOrNull(fieldsOrNull(frameTree)?.frame);
      t.page.world = num((await this.send(t, "Page.createIsolatedWorld", { frameId: frame?.id, worldName: "ai-space" })).executionContextId, 0, Number.MAX_SAFE_INTEGER);
    }
    const r = await this.send(t, "Runtime.evaluate", { expression, contextId: t.page.world, returnByValue: true });
    return fieldsOrNull(r.result)?.value;
  }

  private mouse(t: Task, type: string, x: number, y: number, buttons = 0): Promise<Fields> {
    return this.send(t, "Input.dispatchMouseEvent", { type, x, y, button: "left", ...(type === "mouseMoved" ? { buttons } : { clickCount: 1 }) });
  }

  private async key(t: Task, key: string): Promise<void> {
    const k = KEYS[key];
    if (!k) throw new BrowserError(400, `key is one of ${Object.keys(KEYS).join(", ")}`);
    const base = { key, code: k.code, windowsVirtualKeyCode: k.vk };
    await this.send(t, "Input.dispatchKeyEvent", { type: k.text ? "keyDown" : "rawKeyDown", ...base, ...(k.text ? { text: k.text } : {}) });
    await this.send(t, "Input.dispatchKeyEvent", { type: "keyUp", ...base });
  }
}

/** One person's screen on a task. A second one replaces the first. */
class Viewer implements WsAttachment {
  private ws?: ServerWebSocket<WsData>;
  private size?: { width: number; height: number; scale: number };
  private flying = 0;
  private latest?: Uint8Array;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly service: BrowserService, private readonly task: Task) {}

  open(ws: ServerWebSocket<WsData>): void {
    this.ws = ws;
    this.task.viewer?.close("opened somewhere else");
    this.task.viewer = this;
  }

  message(_ws: ServerWebSocket<WsData>, raw: string | Buffer): void {
    if (typeof raw !== "string") return;
    let m: Fields;
    try {
      m = decode(raw, fields, "the viewer's message");
    } catch {
      return;
    }
    if (m.t === "drawn") {
      this.flying = Math.max(0, this.flying - 1);
      this.flush();
      return;
    }
    // In order: a touch must not overtake the one before it.
    this.queue = this.queue.then(async () => {
      if (m.t === "size") {
        this.size = { width: Math.round(num(m.width, 280, 1600)), height: Math.round(num(m.height, 200, 1600)), scale: Math.round(num(m.scale, 1, 2)) };
        await this.restart();
        this.say({ t: "task", task: (await this.service.list()).find((t) => t.id === this.task.id) });
        return;
      }
      const focus = await this.service.input(this.task, m);
      if (focus !== undefined) this.say({ t: "focus", kind: focus });
      if (m.t === "take") await this.restart();
    }).catch((e) => console.error(`[browser] viewer: ${(e as Error).message}`));
  }

  close(ws: ServerWebSocket<WsData> | string): void {
    if (typeof ws === "string") this.ws?.close(4000, ws);
    this.service.detach(this.task, this);
  }

  get scale(): number {
    return this.size?.scale ?? 1;
  }

  async restart(): Promise<void> {
    if (this.size) await this.service.show(this.task, this.size);
  }

  say(m: Fields): void {
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(m));
  }

  /**
   * The page's size in CSS pixels, which touches are sent in (two 16-bit numbers), then the JPEG. The size
   * is the one set here: what Chrome says with a frame is sometimes in the screen's pixels instead.
   */
  frame(jpeg: Buffer): void {
    const { width, height } = (this.task.control === "person" && this.size) || DESKTOP;
    const b = new Uint8Array(4 + jpeg.length);
    new DataView(b.buffer).setUint16(0, width);
    new DataView(b.buffer).setUint16(2, height);
    b.set(jpeg, 4);
    this.latest = b;
    this.flush();
  }

  /** Only the newest picture waits: a slow path drops the ones between. */
  private flush(): void {
    if (!this.latest || this.flying >= IN_FLIGHT || this.ws?.readyState !== 1) return;
    this.ws.send(this.latest);
    this.latest = undefined;
    this.flying++;
  }
}

function webUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.protocol === "https:" || u.protocol === "http:") return u.href;
  } catch {
    /* said below */
  }
  throw new BrowserError(400, "an address starts with https:// or http://");
}
