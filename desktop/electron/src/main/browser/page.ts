/**
 * One page of the client's browser: how it names itself (src/shared/browser.ts `chromeIdentity`), and
 * what an agent does in it, over Electron's own DevTools connection (docs/browser.md#in-the-client).
 * The operations are those the Server asks of ego too (src/space/browser/bridge.ts).
 */
import type { WebContents } from "electron";
import type { Identity } from "../../shared/browser.ts";
import { findRef, pickOption, readPage } from "./look.ts";

export type Fields = Record<string, unknown>;

/** The isolated world look.ts runs in: not the page's (0), Electron's preloads' (999), nor the preview picker's (1207). */
const WORLD = 1208;
const MAX_TEXT = 20_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class BrowserPage {
  private casting?: Fields;
  private lastFrame = "";
  private ready: Promise<void>;
  /** Pictures and moves, while the page is a task's. */
  onEvent: ((e: Fields) => void) | null = null;
  /** Whether a page's dialog is answered here: while an agent has the page nobody else would. */
  answersDialogs = false;

  constructor(
    readonly wc: WebContents,
    private readonly identity: Identity,
    popup: boolean,
  ) {
    this.ready = this.dress(popup).catch((e: Error) => console.error(`[browser] ${e.message}`));
    wc.on("did-navigate", () => this.onEvent?.({ event: "moved" }));
    wc.on("did-stop-loading", () => this.onEvent?.({ event: "moved" }));
  }

  /** The same name in the page, its frames of other sites and its workers. */
  private async dress(popup: boolean): Promise<void> {
    const d = this.wc.debugger;
    // A page that never loaded anything has no renderer to answer; a pop-up comes with one, and its own address on the way.
    if (!popup) await this.wc.loadURL("about:blank");
    if (!d.isAttached()) d.attach("1.3");
    const name = { userAgent: this.identity.userAgent, userAgentMetadata: this.identity.metadata };
    const follow = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
    d.on("message", (_e, method: string, params: Fields, session?: string) => {
      if (method === "Target.attachedToTarget") {
        const sub = String(params.sessionId);
        void (async () => {
          await d.sendCommand("Emulation.setUserAgentOverride", name, sub).catch(() => undefined);
          await d.sendCommand("Target.setAutoAttach", follow, sub).catch(() => undefined);
          await d.sendCommand("Runtime.runIfWaitingForDebugger", {}, sub).catch(() => undefined);
        })();
      } else if (!session) this.heard(method, params);
    });
    await d.sendCommand("Emulation.setUserAgentOverride", name);
    await d.sendCommand("Target.setAutoAttach", follow);
    await d.sendCommand("Page.enable");
  }

  private heard(method: string, params: Fields): void {
    if (method === "Page.screencastFrame") {
      void this.send("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => undefined);
      const m = params.metadata as { deviceWidth: number; deviceHeight: number };
      const data = String(params.data);
      if (data === this.lastFrame) return;
      this.lastFrame = data;
      this.onEvent?.({ event: "frame", data, width: m.deviceWidth, height: m.deviceHeight });
    } else if (method === "Page.javascriptDialogOpening" && this.answersDialogs) {
      // A notice is passed; a question is answered no.
      void this.send("Page.handleJavaScriptDialog", { accept: params.type === "alert" || params.type === "beforeunload" }).catch(() => undefined);
    }
  }

  private async send(method: string, params: Fields = {}): Promise<Fields> {
    await this.ready;
    return ((await this.wc.debugger.sendCommand(method, params)) as Fields | undefined) ?? {};
  }

  private run<T>(code: string): Promise<T> {
    return this.wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code }]) as Promise<T>;
  }

  private at = (): Fields => ({ url: this.wc.getURL(), title: this.wc.getTitle() });

  async load(url: string): Promise<void> {
    await this.ready;
    const first = /^(about:blank)?$/.test(this.wc.getURL());
    await this.wc.loadURL(url).catch((e: Error & { code?: string }) => {
      // The page went on to another address by itself.
      if (e.code !== "ERR_ABORTED") throw new Error(e.code ? `net::${e.code}` : e.message);
    });
    // Back does not lead to the blank page before the first.
    if (first) this.wc.navigationHistory.removeEntryAtIndex(0);
  }

  /** Until the document is loaded and has stopped changing for a moment. */
  private async settle(): Promise<void> {
    let last = "";
    for (const until = Date.now() + 20_000; Date.now() < until; ) {
      await sleep(300);
      if (this.wc.isDestroyed()) return;
      const now = await Promise.race([this.run<string>(`document.readyState === "complete" ? location.href + "|" + document.getElementsByTagName("*").length : ""`).catch(() => ""), sleep(2000).then(() => "")]);
      if (now && now === last) return;
      last = now;
    }
  }

  private async look(): Promise<Fields> {
    const text = await this.run<string>(`(${readPage.toString()})()`);
    return { ...this.at(), text: text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n(the page goes on)` : text };
  }

  private async find(ref: unknown, focus: boolean): Promise<{ n: number; x: number; y: number; select: boolean }> {
    const n = Number(String(ref).replace("@", ""));
    if (!Number.isInteger(n) || n < 1) throw new Error("no such number");
    const at = await this.run<ReturnType<typeof findRef>>(`(${findRef.toString()})(${n}, ${focus})`);
    if ("error" in at) throw new Error(at.error);
    return { n, ...at };
  }

  private async click(ref: unknown): Promise<void> {
    const { x, y } = await this.find(ref, false);
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await this.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  }

  private async fill(ref: unknown, text: string): Promise<void> {
    const at = await this.find(ref, true);
    if (at.select) {
      if (!(await this.run<boolean>(`(${pickOption.toString()})(${at.n}, ${JSON.stringify(text)})`))) throw new Error(`@${at.n} has no option "${text}"`);
      return;
    }
    if (text) return void (await this.send("Input.insertText", { text }));
    const del = { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 };
    await this.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...del });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...del });
  }

  private async cast(params: Fields | undefined): Promise<void> {
    await this.send("Page.stopScreencast").catch(() => undefined);
    this.casting = params;
    this.lastFrame = "";
    if (params) await this.send("Page.startScreencast", params);
  }

  /**
   * Drawn also while the window is covered or on another desktop, for a task's page. macOS stops the
   * frames of a covered window, and Chromium holds mouse events back until the next one: clicks got lost.
   */
  async keepDrawing(): Promise<void> {
    await this.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  }

  /** One thing asked by the Server. */
  async do(op: string, m: Fields): Promise<Fields> {
    switch (op) {
      case "goto": {
        const url = String(m.url);
        if (!/^https?:/i.test(url)) throw new Error("only web addresses are opened");
        await this.load(url);
        await this.settle();
        return this.look();
      }
      case "snapshot":
        return this.look();
      case "click":
        // What came of it is looked at in the page worked in after it (window.ts).
        await this.click(m.ref).catch((e: Error) => { if (!this.wc.isDestroyed()) throw e; });
        return {};
      case "fill":
        await this.fill(m.ref, String(m.text ?? ""));
        return {};
      case "settle":
        await this.settle();
        return this.look();
      case "where":
        return this.at();
      case "evaluate":
        return { value: await this.run<unknown>(String(m.js)) };
      case "cdp":
        return this.send(String(m.method), (m.params as Fields | undefined) ?? {});
      case "cast":
        await this.cast(m.params as Fields | undefined);
        return {};
      default:
        throw new Error(`no operation ${op}`);
    }
  }

  /** The pictures go on from another page of the same task. */
  async handCast(to: BrowserPage): Promise<void> {
    if (!this.casting) return;
    const params = this.casting;
    await this.cast(undefined);
    await to.cast(params);
  }
}
