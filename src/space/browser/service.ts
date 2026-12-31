import { randomBytes } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { TicketBook } from "../auth/passphrase.ts";
import { decode, type Fields, fields } from "../decode.ts";
import type { WsAttachment, WsData } from "../terminal/service.ts";
import { ClientDoor } from "./client.ts";
import { EgoDoor, EgoPage, egoProfiles, findEgo, type Profile } from "./ego.ts";
import { browserEnabled } from "./prompt.ts";
import type { Page, PageEvents, Where } from "./page.ts";

/**
 * Agents' browser (docs/browser.md): each task is a page of its own in ego lite, with the sign-ins of
 * one of ego's profiles, or in the desktop client's browser, with the sign-ins kept there. Exactly one side has the page at a time. The agent acts through `act`; it hands the page to
 * the person with `ask`, and from then until the person gives it back nothing of the page reaches it.
 * The person sees the page over a socket (`view`), as pictures, and answers with touches and text.
 */

export class BrowserError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export type TaskView = { id: string; name: string; /** The browser it is in. */ in: Where; account: string; control: "agent" | "person"; reason: string; url: string; title: string; createdAt: number; /** Made for a computer's screen: at a phone's width much of it is cut off. */ wide: boolean };

type Task = Omit<TaskView, "url" | "title" | "wide"> & { page: Page; viewer?: Viewer; waiters: Set<() => void> };

/** Pictures sent and not yet drawn: enough that a far phone is not held to one per round trip, few enough that none is old. */
const IN_FLIGHT = 3;
/** A connection between machines carries at most 1 MiB in a message and 2 MiB, as base64, on the way (packages/socket.ts). */
const MAX_PICTURE = 1_000_000;
const MAX_FLYING = 1_400_000;
const MAX_TASKS = 8;
/** How long a hold lasts: what is not said, the shortest and the longest. The longest leaves a call (ego.ts) time for the page to settle. */
const HOLD_MS = { usual: 1000, min: 100, max: 10_000 };
const KEYS: Record<string, { code: string; vk: number; text?: string }> = {
  Enter: { code: "Enter", vk: 13, text: "\r" }, Tab: { code: "Tab", vk: 9 }, Escape: { code: "Escape", vk: 27 }, Backspace: { code: "Backspace", vk: 8 },
  ArrowUp: { code: "ArrowUp", vk: 38 }, ArrowDown: { code: "ArrowDown", vk: 40 }, ArrowLeft: { code: "ArrowLeft", vk: 37 }, ArrowRight: { code: "ArrowRight", vk: 39 },
};

/**
 * Whether much of the page's text begins past the right edge. Its own word is no help: Xiaohongshu's creator
 * site says it fits any width and is 1200 pixels wide all the same. A row that slides holds only a few such texts.
 */
const WIDE_JS = `(() => {
  if (innerWidth > screen.width * 1.3) return true; // no word about phones: the browser drew it wide and shrank it
  let all = 0, past = 0;
  for (const e of document.querySelectorAll("body *")) {
    if (e.childElementCount || !e.textContent.trim()) continue;
    const r = e.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    all++;
    if (r.left >= innerWidth) past++;
  }
  return past >= 8 && past / all > 0.2;
})()`;

/** The keyboard takes most of a phone's screen: what is typed in stays in sight. */
const SHOW_FIELD_JS = `(() => { const e = document.activeElement; if (e && e !== document.body && e.scrollIntoViewIfNeeded) e.scrollIntoViewIfNeeded(); })()`;

/** Whether the person's tap landed in something to type in, and what keyboard it wants. */
const FOCUS_JS = `(() => {
  let e = document.activeElement;
  while (e && e.shadowRoot && e.shadowRoot.activeElement) e = e.shadowRoot.activeElement;
  if (!e || !(e.isContentEditable || e.tagName === "TEXTAREA" || e.tagName === "INPUT" && !["button", "submit", "checkbox", "radio", "file", "range", "reset", "image"].includes(e.type))) return "";
  if (e.type === "password") return "password";
  return ["tel", "email", "url", "numeric", "decimal"].includes(e.inputMode) ? e.inputMode : ({ tel: "tel", email: "email", url: "url", number: "decimal" })[e.type] || "text";
})()`;

const num = (v: unknown, min: number, max: number): number => (typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : min);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

export type BrowserOptions = {
  env: Record<string, string | undefined>;
  /** Tells the person that a page waits for them. */
  notify?: (task: TaskView) => Promise<unknown>;
};

export class BrowserService {
  readonly enabled: boolean;
  private readonly door = new EgoDoor();
  private readonly client = new ClientDoor();
  private readonly tasks = new Map<string, Task>();
  private readonly tickets = new TicketBook<string>({ ttlMs: 30_000 });

  constructor(private readonly opts: BrowserOptions) {
    this.enabled = browserEnabled(opts.env);
  }

  /** The profiles of the browser a task opens in, each with its own sign-ins. */
  async accounts(asked = ""): Promise<Profile[]> {
    if (this.where(asked) === "ego") return egoProfiles(this.ego(), this.opts.env);
    return this.client.profiles().catch((e: Error) => { throw new BrowserError(503, e.message); });
  }

  async list(): Promise<TaskView[]> {
    return Promise.all([...this.tasks.values()].map((t) => this.view(t)));
  }

  /** The desktop client's socket: its browser is there for tasks while this is open. */
  engine(): WsAttachment {
    return this.client.attachment();
  }

  async open(input: { name: string; account: string; url: string; in?: string }): Promise<TaskView> {
    const name = input.name.trim().slice(0, 80);
    if (!name) throw new BrowserError(400, "a task needs a name");
    const url = webUrl(input.url);
    if (this.tasks.size >= MAX_TASKS) throw new BrowserError(429, `${MAX_TASKS} browser tasks are open; finish one first`);
    const where = this.where(input.in ?? "");
    const id = randomBytes(6).toString("hex");
    const on = { event: (e: Fields) => this.event(id, e), close: () => this.gone(id) };
    const { page, account } = where === "client" ? await this.inClient(name, input.account, on) : await this.inEgo(`${name} (${id})`, input.account, on);
    const task: Task = { id, name, in: where, account, control: "agent", reason: "", createdAt: Date.now(), page, waiters: new Set() };
    this.tasks.set(id, task);
    try {
      await page.call("goto", { url });
    } catch (e) {
      await this.finish(id);
      throw new BrowserError(502, (e as Error).message);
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
    const answer = await this.perform(t, input);
    // The person may have taken the page while this ran: what was read then is not the agent's.
    mine();
    return answer;
  }

  private async perform(t: Task, input: Fields): Promise<Fields> {
    const ref = () => {
      const n = /^@?(\d+)$/.exec(str(input.ref))?.[1];
      if (!n) throw new BrowserError(400, "ref is the number a snapshot gives, as in @3");
      return `@${n}`;
    };
    const egoOnly = (what: string) => {
      if (t.in !== "ego") throw new BrowserError(400, `${what} works in ego only, not in the desktop client's browser; open the page with --in ego`);
    };
    /** A numbered thing, or a point on the screenshot for what has no number: a canvas, a picture. */
    const target = (): Fields => {
      if (input.x === undefined && input.y === undefined) return { ref: ref() };
      egoOnly("a point on the screenshot");
      const { x, y } = input;
      if (!(typeof x === "number" && typeof y === "number" && x >= 0 && y >= 0)) throw new BrowserError(400, "x and y are a point on the screenshot, in its pixels");
      return { x, y };
    };
    const ask = (op: string, m: Fields = {}) => t.page.call(op, m).catch((e: Error) => { throw new BrowserError(409, e.message); });
    switch (input.do) {
      case "goto":
        return ask("goto", { url: webUrl(str(input.url)) });
      case "snapshot":
        return ask("snapshot");
      case "click":
        return ask("click", target());
      case "hold": {
        egoOnly("hold");
        const ms = input.ms ?? HOLD_MS.usual;
        if (typeof ms !== "number" || !(ms >= HOLD_MS.min && ms <= HOLD_MS.max)) throw new BrowserError(400, `a hold lasts from ${HOLD_MS.min} ms to ${HOLD_MS.max / 1000} s`);
        return ask("hold", { ...target(), ms, touch: input.touch === true });
      }
      case "fill":
        return ask("fill", { ref: ref(), text: str(input.text) });
      case "press":
        await this.key(t, str(input.key));
        return ask("settle");
      case "screenshot":
        // Points and holds are ego's, whose picture has one pixel per CSS pixel; the client's is as sharp as its screen.
        return t.in === "ego" ? ask("screenshot") : { png: (await t.page.cdp("Page.captureScreenshot", { format: "png" })).data };
      default:
        throw new BrowserError(400, "do is goto, snapshot, click, hold, fill, press or screenshot");
    }
  }

  /** The agent hands the page to the person, with what it needs from them. */
  async ask(id: string, reason: string): Promise<TaskView> {
    const t = this.task(id);
    if (!reason.trim()) throw new BrowserError(400, "say what the person should do");
    this.hand(t, "person", reason.trim().slice(0, 300));
    await this.release(t);
    // A view left open from the last time shows the page at the agent's size until told otherwise.
    await t.viewer?.restart().catch((e) => console.error(`[browser] viewer: ${(e as Error).message}`));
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
    await t.page.close();
  }

  async stop(): Promise<void> {
    for (const t of this.tasks.values()) t.viewer?.close("ai-space stopped");
    const open = [...this.tasks.values()];
    this.tasks.clear();
    await Promise.all(open.map((t) => t.page.close()));
    this.door.stop();
    this.client.stop();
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

  /** @internal The viewer's: the page at the size of the person's screen while they have it. */
  async show(t: Task, size: { width: number; height: number; scale: number }): Promise<void> {
    if (t.control === "person") await t.page.cdp("Emulation.setDeviceMetricsOverride", { width: size.width, height: size.height, deviceScaleFactor: size.scale, mobile: size.width < 700 });
    if (t.control === "person") await t.page.call("evaluate", { js: SHOW_FIELD_JS });
    await t.page.call("cast", { params: { format: "jpeg", quality: 70, maxWidth: Math.round(size.width * size.scale), maxHeight: Math.round(size.height * size.scale) } });
  }

  /** @internal */
  async input(t: Task, m: Fields): Promise<string | undefined> {
    if (m.t === "take") {
      this.hand(t, "person");
      await this.release(t);
      this.tell(t);
      return undefined;
    }
    if (t.control !== "person") return undefined;
    const x = num(m.x, 0, 4000);
    const y = num(m.y, 0, 4000);
    switch (m.t) {
      case "tap":
        await this.mouse(t, "mousePressed", x, y);
        await this.mouse(t, "mouseReleased", x, y);
        // A tap that opened another page has no focus to tell.
        return str((await t.page.call("evaluate", { js: FOCUS_JS }).catch(() => ({}) as Fields)).value);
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
        await this.send(t, "Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY: num(m.dy, -5000, 5000) });
        return undefined;
      case "text":
        await this.send(t, "Input.insertText", { text: str(m.text).slice(0, 5000) });
        return undefined;
      case "key":
        await this.key(t, str(m.key));
        return undefined;
      case "back":
        await t.page.call("evaluate", { js: "history.back()" });
        return undefined;
      case "done":
        await this.giveBack(t);
        return undefined;
      default:
        return undefined;
    }
  }

  /** @internal */
  detach(t: Task, v: Viewer): void {
    if (t.viewer !== v) return;
    t.viewer = undefined;
    void t.page.call("cast").catch(() => undefined);
    // In the client the person may go on at the computer, where the page fills its window again.
    if (t.in === "client") void t.page.cdp("Emulation.clearDeviceMetricsOverride").catch(() => undefined);
  }

  // The browser's side.

  /** The browser asked for, else the machine's own choice (`SPACE_BROWSER_IN`), else ego where it is installed, else the client. */
  private where(asked: string): Where {
    if (asked === "ego" || asked === "client") return asked;
    if (asked) throw new BrowserError(400, "in is ego or client");
    const set = this.opts.env.SPACE_BROWSER_IN?.trim();
    // Not another browser in the chosen one's place: its sign-ins are not the ones the person means.
    if (set === "ego" || set === "client") return set;
    return !findEgo(this.opts.env) && this.client.connected ? "client" : "ego";
  }

  private async inEgo(name: string, account: string, on: PageEvents): Promise<{ page: Page; account: string }> {
    const binary = this.ego();
    const profiles = account ? await this.accounts("ego") : [];
    const profile = profiles.find((p) => p.name === account || p.id === account);
    if (account && !profile) throw new BrowserError(400, `ego has no profile "${account}"; it has ${profiles.map((p) => p.name).join(", ")}`);
    const page = await EgoPage.open({ binary, env: this.opts.env, door: this.door, name, profile: profile?.id ?? "", ...on }).catch((e: Error) => { throw new BrowserError(503, e.message); });
    return { page, account: profile?.name ?? "" };
  }

  private inClient(name: string, account: string, on: PageEvents): Promise<{ page: Page; account: string }> {
    if (account.length > 80) throw new BrowserError(400, "a profile's name is shorter");
    return this.client.open({ name, account, ...on }).catch((e: Error) => { throw new BrowserError(503, e.message); });
  }

  private hand(t: Task, to: "agent" | "person", reason = ""): void {
    t.control = to;
    t.reason = reason;
    t.page.control?.(to, reason);
  }

  /** The person is done: the page has its own size again, and whoever waits goes on. */
  private async giveBack(t: Task): Promise<void> {
    this.hand(t, "agent");
    await t.page.cdp("Emulation.clearDeviceMetricsOverride");
    await t.viewer?.restart();
    this.tell(t);
    for (const w of [...t.waiters]) w();
  }

  private ego(): string {
    const binary = findEgo(this.opts.env);
    if (!binary) throw new BrowserError(503, "ego lite is not on this machine (SPACE_BROWSER_EGO names its ego-browser command)");
    return binary;
  }

  private task(id: string): Task {
    const t = this.tasks.get(id);
    if (!t) throw new BrowserError(404, `no browser task ${id}`);
    return t;
  }

  private async view(t: Task): Promise<TaskView> {
    const none = () => ({}) as Fields;
    const [at, wide] = await Promise.all([t.page.call("where").catch(none), t.viewer ? t.page.call("evaluate", { js: WIDE_JS }).catch(none) : none()]);
    return { id: t.id, name: t.name, in: t.in, account: t.account, control: t.control, reason: t.reason, url: str(at.url), title: str(at.title), createdAt: t.createdAt, wide: wide.value === true };
  }

  private tell(t: Task): void {
    void this.view(t).then((task) => t.viewer?.say({ t: "task", task }));
  }

  private gone(id: string): void {
    const t = this.tasks.get(id);
    if (!t) return;
    this.tasks.delete(id);
    for (const w of [...t.waiters]) w();
    t.viewer?.close("the browser closed");
  }

  private event(id: string, e: Fields): void {
    const t = this.tasks.get(id);
    if (!t) return;
    if (e.event === "frame") t.viewer?.frame(Buffer.from(str(e.data), "base64"), num(e.width, 0, 10_000) / num(e.height, 1, 10_000));
    else if (e.event === "take") {
      this.hand(t, "person");
      this.tell(t);
    } else if (e.event === "give") {
      if (t.control === "person") void this.giveBack(t).catch((err) => console.error(`[browser] ${(err as Error).message}`));
    } else {
      if (e.event === "page") void t.viewer?.restart().catch(() => undefined);
      this.tell(t);
    }
  }

  /** The person gets a page on which the agent holds nothing down. */
  private async release(t: Task): Promise<void> {
    if (t.in !== "ego") return;
    await t.page.call("release").catch((e) => console.error(`[browser] release: ${(e as Error).message}`));
  }

  private send(t: Task, method: string, params: Fields): Promise<Fields> {
    return t.page.cdp(method, params);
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
  /** The sizes of the pictures sent and not yet drawn. */
  private flying: number[] = [];
  private misfits = 0;
  private shrinking = false;
  private refit?: ReturnType<typeof setTimeout>;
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
      this.flying.shift();
      this.flush();
      return;
    }
    // In order: a touch must not overtake the one before it.
    this.queue = this.queue.then(async () => {
      if (m.t === "size") {
        this.size = { width: Math.round(num(m.width, 280, 1600)), height: Math.round(num(m.height, 200, 2400)), scale: num(m.scale, 1, 2) };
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
    clearTimeout(this.refit);
    this.service.detach(this.task, this);
  }

  async restart(): Promise<void> {
    if (this.size) await this.service.show(this.task, this.size);
  }

  say(m: Fields): void {
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(m));
  }

  /** The page's size in CSS pixels, which touches are sent in (two 16-bit numbers; 0 when it is not the person's), then the JPEG. */
  frame(jpeg: Buffer, shape: number): void {
    const size = this.task.control === "person" ? this.size : undefined;
    // A picture of another shape is from before the page was laid out for this screen, or ego has put the page back
    // to its window's size (seen once, 2026-12-29, cause unknown). Touches on it would land elsewhere.
    if (size && this.misfits < 5 && Math.abs(shape / (size.width / size.height) - 1) > 0.03) {
      this.refit ??= setTimeout(() => {
        this.refit = undefined;
        this.misfits++;
        void this.restart().catch(() => undefined);
      }, 400);
      return;
    }
    clearTimeout(this.refit);
    this.refit = undefined;
    this.misfits = 0;
    const { width, height } = size ?? { width: 0, height: 0 };
    const b = new Uint8Array(4 + jpeg.length);
    new DataView(b.buffer).setUint16(0, width);
    new DataView(b.buffer).setUint16(2, height);
    b.set(jpeg, 4);
    if (b.length > MAX_PICTURE) {
      if (this.size && !this.shrinking) {
        this.size.scale *= 0.7;
        this.shrinking = true;
        void this.restart().catch(() => undefined).finally(() => { this.shrinking = false; });
      }
      return;
    }
    this.latest = b;
    this.flush();
  }

  /** Only the newest picture waits: a slow path drops the ones between. */
  private flush(): void {
    if (!this.latest || this.ws?.readyState !== 1 || this.flying.length >= IN_FLIGHT) return;
    if (this.flying.length && this.flying.reduce((a, b) => a + b, this.latest.length) > MAX_FLYING) return;
    this.ws.send(this.latest);
    this.flying.push(this.latest.length);
    this.latest = undefined;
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
