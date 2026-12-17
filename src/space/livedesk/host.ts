import { join } from "node:path";
import { type HelperHandle, type HelperOptions, type HostProbe, probeHost, startHelper } from "../desktop/helper.ts";
import { NO_SCREEN_LOCK, type ScreenLock, screenLockFor } from "../desktop/screen-lock.ts";
import { type AppWindow, AX_ACTIONS, type AxAction, type AxActed, AxError, type AxErrorCode, type AxFocused, type AxFound, type AxNode, type AxPressed, type AxPressedIn, type AxScrolled, type AxTyped, type Clicked, type TextTyped, type TypeHow, type ClickRoad, type RoadInput, type AxSnapshot, type AxSnapshotOptions, DESK_ACTIONS, type DeskDone, type DeskHost, type DeskInput, type DeskOp, type DeskPlace, type FrontApp, type FrontBack, type FrontBegun, type OpenedApp, type WindowAt } from "./types.ts";

/**
 * Live Desk's view of this machine's desktop (docs/livedesk.md#reading-the-screen-three-layers), over
 * the desktop helper (docs/desktop.md#between-ai-space-and-the-helper): one helper per session, in
 * pictures mode at about one frame a second and 1024 px wide, the pointer drawn into the picture so the
 * model sees where it is. On the same helper: `snap` for the sharp screenshot, `ax` for the
 * accessibility tree, `watchInput` for the person's own mouse and keyboard, and the desktop's input
 * messages for `send`; input with a target goes as the helper's `post` instead, to one app by pid, never
 * through the real pointer (docs/livedesk.md#two-pointers). `desk` is the helper's `ax` `desk`: system-level
 * actions the person asked for (show the desktop, switch to an app), offered as its `ready.desk` says.
 *
 * A locked screen ends it, as it ends a desktop session (docs/desktop.md#a-locked-screen), and so does
 * the helper's exit: both reach `onClosed` with the reason.
 */

/** The continuous layer: at most one frame a second, about 1024 px wide. */
export const FRAME_WIDTH = 1024;
export const FRAME_GAP_MS = 1000;
/** A still screen still sends its picture this often, so the model's view does not go stale. */
export const FRAME_REFRESH_MS = 10_000;
export const SNAP_TIMEOUT_MS = 5000;
export const AX_TIMEOUT_MS = 6000;
/**
 * A call that may first ask a Chromium or Electron app for its web tree (the helper waits up to 2.5 s for
 * it, once per app) before its own work: `snapshot` (4 s at most), `press_at`, `focused` by pid.
 */
export const AX_WEB_TIMEOUT_MS = 9000;
/** `open`: the helper waits up to 8 s for the launch and 3 s for a first window. */
export const OPEN_TIMEOUT_MS = 13_000;
/** `desk`: an activation tries up to four ways, each waiting for the app's window to be in front (a desktop switch takes seconds); a quit waits up to 3 s. */
export const DESK_TIMEOUT_MS = 18_000;
/** How long a brief front waits for the person to be idle (docs/livedesk.md#brief-front). */
const FRONT_WAIT_MS = 5000;
/** On top of that wait: the raise, a desktop switch, and putting things back when it did not come. */
const FRONT_RAISE_MS = 9000;
/** How long the helper may take to say `ready` (the macOS helper re-executes itself first). */
export const READY_TIMEOUT_MS = 20_000;
/** How often the screen lock is read while the host is open. */
export const LOCK_POLL_MS = 5000;
export const REASON_LOCKED = "screen locked";
export const REASON_CLOSED = "closed";

/** Timers the frame gate uses; tests inject a clock they move by hand. */
export type Clock = {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export type DeskHostOptions = {
  /** The workspace's data directory: the Wayland restore token is kept where the desktop keeps it. */
  dataDir: string;
  /** The host's probe; default `probeHost()` (on macOS it builds the helper the default argv needs). */
  probe?: HostProbe;
  /** The helper program before its arguments (tests start fake_helper.ts); default the desktop's own. */
  argv?: string[];
  env?: Record<string, string | undefined>;
  /** It watches and talks, never acts (SPACE_LIVEDESK_VIEW_ONLY): `send` and `axAct` throw. */
  viewOnly?: boolean;
  /** Default: loginctl on Linux, nothing elsewhere (screen-lock.ts). */
  screenLock?: ScreenLock;
  clock?: Clock;
  snapTimeoutMs?: number;
  axTimeoutMs?: number;
  readyTimeoutMs?: number;
  lockPollMs?: number;
  log?: (line: string) => void;
};

/** A `DeskHost` that also says when it ended by itself (a locked screen, the helper's exit) or by `close()`. */
export interface LiveDeskHost extends DeskHost {
  /** Called once, with the reason; at once when the host has already ended. */
  onClosed(cb: (reason: string) => void): void;
  readonly closed: boolean;
  /** The helper's process id, for the log; none on a fake. */
  readonly pid?: number;
  /** The captured display's id as the helper's `ready` says it (macOS: the CGDirectDisplayID); none when it does not. */
  readonly display?: number;
}

export async function openDeskHost(opts: DeskHostOptions): Promise<LiveDeskHost> {
  const screen = opts.screenLock ?? screenLockFor();
  // Before the helper starts, as the desktop does: GNOME's portal refuses a locked session anyway.
  const lock = await screen.state().catch(() => null);
  if (lock?.locked) throw new Error(REASON_LOCKED);
  const probe = opts.probe ?? (opts.argv ? undefined : await probeHost(process.platform, opts.env ?? process.env, { requestPermissions: false }));
  if (probe && !probe.capture) throw new Error(`no desktop capture here: ${probe.missing.join("; ") || "unknown"}`);
  const host = new HelperDeskHost(opts, probe, screen === NO_SCREEN_LOCK ? undefined : screen);
  await host.started;
  return host;
}

type Pending = { resolve(e: Record<string, unknown>): void; reject(err: Error): void; timer: unknown };

class HelperDeskHost implements LiveDeskHost {
  width = 0;
  height = 0;
  input = false;
  inputWhy: string | undefined = undefined;
  ax = false;
  targetedInput = false;
  deskActions: readonly DeskOp[] = [];
  closed = false;
  display: number | undefined;
  readonly started: Promise<void>;
  readonly pid: number;

  private readonly helper: HelperHandle;
  private readonly clock: Clock;
  private readonly gate: FrameGate;
  private readonly pending = new Map<string, Pending>();
  private readonly closedCbs: ((reason: string) => void)[] = [];
  private readonly userCbs: ((kind: "pointer" | "key") => void)[] = [];
  private reason = "";
  /** What the desktop's probe said is missing (the Accessibility grant, when input is off). */
  private readonly probeMissing: string[];
  private snap = false;
  private watch = false;
  private watching = false;
  private seq = 0;
  /** The buttons held by the last pointer message, kept when a wheel moves the pointer first. */
  private buttons = 0;
  /** The same, per target pid, for the input posted to one app. */
  private targetButtons = new Map<number, number>();
  private lockTimer: ReturnType<typeof setInterval> | undefined;
  private settle: { resolve(): void; reject(e: Error): void } | undefined;

  constructor(
    private readonly opts: DeskHostOptions,
    probe: HostProbe | undefined,
    screen: ScreenLock | undefined,
  ) {
    this.clock = opts.clock ?? realClock;
    this.gate = new FrameGate(this.clock);
    this.probeMissing = probe?.missing ?? [];
    this.width = probe?.screenWidth ?? 0;
    this.height = probe?.screenHeight ?? 0;
    this.started = new Promise<void>((resolve, reject) => {
      this.settle = { resolve, reject };
    });
    const helperOpts: HelperOptions = {
      ...(opts.argv ? { argv: opts.argv } : {}),
      tokenFile: join(opts.dataDir, "desktop", "portal-token"),
      mode: "pictures",
      maxWidth: FRAME_WIDTH,
      fps: 1,
      // Pictures mode has no encoder to pace; the argument is required all the same.
      bitrateKbps: 1000,
      viewOnly: opts.viewOnly === true,
      env: opts.env ?? process.env,
      // Branch 2 is the pictures branch (JPEG); a video frame cannot come in pictures mode.
      onFrame: (branch, _key, _time, data) => {
        if (branch === 2 && !this.closed) this.gate.push(data);
      },
      onEvent: (e) => this.event(e),
      onExit: (code, detail) => this.end(detail ? `helper: ${detail}` : `helper exited (${code ?? "signal"})`),
    };
    this.helper = startHelper(helperOpts);
    this.pid = this.helper.pid;
    const readyTimer = setTimeout(() => this.end("the helper did not start in time"), opts.readyTimeoutMs ?? READY_TIMEOUT_MS);
    this.started.then(
      () => clearTimeout(readyTimer),
      () => clearTimeout(readyTimer),
    );
    if (screen) {
      this.lockTimer = setInterval(() => {
        void screen
          .state()
          .then((s) => {
            if (s?.locked) this.end(REASON_LOCKED);
          })
          .catch(() => {});
      }, opts.lockPollMs ?? LOCK_POLL_MS);
      this.lockTimer.unref?.();
    }
  }

  private event(e: Record<string, unknown>): void {
    if (this.closed) return;
    switch (e.type) {
      case "ready": {
        // The screen's own size, so the 0 to 1 grid maps to real pixels; the picture's when the helper does not say.
        const sw = positive(e.sourceWidth);
        const sh = positive(e.sourceHeight);
        if (sw && sh) {
          this.width = sw;
          this.height = sh;
        } else if (!this.width || !this.height) {
          this.width = positive(e.width) ?? 0;
          this.height = positive(e.height) ?? 0;
        }
        this.input = e.input === true && this.opts.viewOnly !== true;
        this.inputWhy = this.input
          ? undefined
          : this.opts.viewOnly
            ? "Live Desk is view only here (SPACE_LIVEDESK_VIEW_ONLY)"
            : inputWhyOf(this.probeMissing);
        this.ax = e.ax === true;
        this.targetedInput = this.input && e.targetedInput === true;
        // What the helper can do at the system level (docs/desktop.md#live-desk-commands): none in view only.
        this.deskActions = this.opts.viewOnly || !Array.isArray(e.desk) ? [] : DESK_ACTIONS.filter((a) => (e.desk as unknown[]).includes(a));
        // A display's id (a window's capture has none): the client covers that display (`ready.display`).
        this.display = typeof e.display === "number" && Number.isSafeInteger(e.display) && e.display >= 0 ? e.display : undefined;
        this.snap = e.snap === true;
        this.watch = e.watchInput === true;
        if (this.userCbs.length) this.startWatching();
        this.settle?.resolve();
        this.settle = undefined;
        return;
      }
      case "snap":
      case "ax": {
        const id = typeof e.id === "string" ? e.id : "";
        const p = this.pending.get(id);
        if (!p) return;
        this.pending.delete(id);
        this.clock.clearTimeout(p.timer);
        p.resolve(e);
        return;
      }
      case "userInput":
        if (e.kind === "pointer" || e.kind === "key") for (const cb of this.userCbs) cb(e.kind);
        return;
      case "error":
      case "closed":
        this.end(String(e.error ?? e.reason ?? e.type).slice(0, 200));
        return;
    }
  }

  onFrame(cb: (jpeg: Uint8Array) => void): void {
    this.gate.listen(cb);
  }

  onUserInput(cb: (kind: "pointer" | "key") => void): void {
    this.userCbs.push(cb);
    this.startWatching();
  }

  onClosed(cb: (reason: string) => void): void {
    if (this.closed) queueMicrotask(() => cb(this.reason));
    else this.closedCbs.push(cb);
  }

  private startWatching(): void {
    if (this.watching || !this.watch || this.closed) return;
    this.watching = true;
    this.helper.send({ type: "watchInput", on: true });
  }

  screenshot(maxWidth = 1920): Promise<{ jpeg: Uint8Array; width: number; height: number }> {
    return this.picture(maxWidth, {});
  }

  windowShot(window: number, maxWidth = 1920): Promise<{ jpeg: Uint8Array; width: number; height: number }> {
    if (!Number.isSafeInteger(window) || window <= 0) return Promise.reject(new Error(`not a window id: ${window}`));
    return this.picture(maxWidth, { window });
  }

  /** The helper's `snap`: the captured display, or (`window`) one window alone. */
  private async picture(maxWidth: number, extra: { window?: number }): Promise<{ jpeg: Uint8Array; width: number; height: number }> {
    if (!this.snap) throw new Error("this desktop helper cannot take a screenshot (no snap)");
    const width = Math.max(64, Math.min(7680, Math.round(maxWidth) || 1920));
    const e = await this.request("snap", { maxWidth: width, ...extra }, this.opts.snapTimeoutMs ?? SNAP_TIMEOUT_MS, () => new Error("screenshot timed out"));
    if (typeof e.error === "string") throw new Error(`screenshot failed: ${e.error.slice(0, 200)}`);
    const w = positive(e.width);
    const h = positive(e.height);
    if (typeof e.jpeg !== "string" || !w || !h) throw new Error("screenshot failed: the helper's answer is malformed");
    return { jpeg: Uint8Array.from(Buffer.from(e.jpeg, "base64")), width: w, height: h };
  }

  send(input: DeskInput): void {
    if (this.opts.viewOnly) throw new Error("view only: input is off (SPACE_LIVEDESK_VIEW_ONLY)");
    if (!this.input) throw new Error("input cannot be injected on this machine (Accessibility not granted?)");
    if (this.closed) throw new Error(`the desk host has ended: ${this.reason}`);
    if (input.target) return this.post(input, input.target.pid);
    // The helper's pointer message is already on the 0 to 1 grid of the picture (docs/desktop.md#the-socket).
    switch (input.type) {
      case "pointer":
        this.buttons = int(input.buttons) & 7;
        this.helper.send({ type: "pointer", x: frac(input.x), y: frac(input.y), buttons: this.buttons });
        return;
      case "wheel":
        // The helper's wheel scrolls where the pointer is: put it there first, buttons as they were.
        this.helper.send({ type: "pointer", x: frac(input.x), y: frac(input.y), buttons: this.buttons });
        this.helper.send({ type: "wheel", dx: clamp(fin(input.dx), -5000, 5000), dy: clamp(fin(input.dy), -5000, 5000) });
        return;
      case "key":
        this.helper.send({ type: "key", code: String(input.code).slice(0, 32), key: String(input.key).slice(0, 8), down: input.down === true });
        return;
      case "text": {
        const text = cleanText(input.text);
        if (text) this.helper.send({ type: "text", text });
        return;
      }
    }
  }

  /**
   * Input for one app (the helper's `post`): the same messages, wrapped with the pid, so a helper that
   * does not know `post` ignores it instead of moving the real pointer. A wheel carries its point (there
   * is no pointer of the app's own to scroll at).
   */
  private post(input: DeskInput, pid: number): void {
    if (!this.targetedInput) throw new Error("input cannot be sent to one app in the background on this machine (no targeted input)");
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`not a process id: ${pid}`);
    let body: Record<string, unknown>;
    switch (input.type) {
      case "pointer": {
        const buttons = int(input.buttons) & 7;
        this.targetButtons.set(pid, buttons);
        body = { type: "pointer", x: frac(input.x), y: frac(input.y), buttons };
        break;
      }
      case "wheel":
        body = { type: "wheel", x: frac(input.x), y: frac(input.y), dx: clamp(fin(input.dx), -5000, 5000), dy: clamp(fin(input.dy), -5000, 5000), buttons: this.targetButtons.get(pid) ?? 0 };
        break;
      case "key":
        body = { type: "key", code: String(input.code).slice(0, 32), key: String(input.key).slice(0, 8), down: input.down === true };
        break;
      case "text": {
        const text = cleanText(input.text);
        if (!text) return;
        body = { type: "text", text };
        break;
      }
    }
    this.helper.send({ type: "post", pid, input: body });
  }

  async frontmostApp(): Promise<FrontApp> {
    const e = await this.axRequest({ op: "front" }, false);
    const f = e.front;
    if (!f || typeof f !== "object" || typeof (f as Record<string, unknown>).app !== "string") throw new AxError("FAILED", "the helper's answer is malformed");
    const r = f as Record<string, unknown>;
    const pid = pidOf(r.pid);
    return { app: String(r.app), ...(typeof r.bundle === "string" ? { bundle: r.bundle } : {}), ...(typeof r.window === "string" ? { window: r.window } : {}), ...(pid ? { pid } : {}) };
  }

  async openApp(name: string): Promise<OpenedApp> {
    if (this.opts.viewOnly) throw new AxError("UNSUPPORTED", "view only: no app is opened (SPACE_LIVEDESK_VIEW_ONLY)");
    const app = String(name).trim().slice(0, 200);
    if (!app) throw new AxError("NOT_FOUND", "which app?");
    // Launching can take a while (a cold start); the answer waits a little for its first window too.
    const e = await this.axRequest({ op: "open", app }, false, OPEN_TIMEOUT_MS);
    const opened = openedOf(e);
    if (!opened) throw new AxError("FAILED", "the helper's open answer is malformed");
    return opened;
  }

  async windowAt(x: number, y: number): Promise<WindowAt | null> {
    const e = await this.axRequest({ op: "at", x: frac(x), y: frac(y) }, false);
    return windowAtOf(e.at);
  }

  async axFocusedIn(pid: number): Promise<AxFocused | null> {
    const e = await this.axRequest({ op: "focused", pid }, true, this.webTimeout());
    return axFocusedOf(e.focused);
  }

  async axPressAt(pid: number, x: number, y: number): Promise<AxPressed> {
    if (this.opts.viewOnly) throw new AxError("UNSUPPORTED", "view only: actions are off (SPACE_LIVEDESK_VIEW_ONLY)");
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new AxError("NOT_FOUND", `not a process id: ${pid}`);
    const e = await this.axRequest({ op: "press_at", pid, x: frac(x), y: frac(y) }, true, this.webTimeout());
    const pressed = axPressedOf(e.pressed);
    if (!pressed) throw new AxError("FAILED", "the helper's press_at answer is malformed");
    return pressed;
  }

  async axFindNamed(pid: number, x: number, y: number, name: string): Promise<AxFound> {
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new AxError("NOT_FOUND", `not a process id: ${pid}`);
    const e = await this.axRequest({ op: "find_named", pid, x: frac(x), y: frac(y), name: name.slice(0, 200) }, true, this.webTimeout());
    const found = axFoundOf(e.found);
    if (!found) throw new AxError("FAILED", "the helper's find_named answer is malformed");
    return found;
  }

  async inputBy(road: ClickRoad, pid: number, input: RoadInput, window?: number): Promise<Clicked> {
    if (this.opts.viewOnly) throw new AxError("UNSUPPORTED", "view only: no input (SPACE_LIVEDESK_VIEW_ONLY)");
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new AxError("NOT_FOUND", `not a process id: ${pid}`);
    // A plain left click goes as the helper's oldest `click` (x, y alone); anything else names itself in `input`.
    const at = "x" in input ? { x: frac(input.x), y: frac(input.y) } : {};
    const plain = input.kind === "click" && (input.button ?? "left") === "left" && (input.count ?? 1) === 1;
    const body = plain ? {} : { input: roadBody(input) };
    // Typing waits for each key (16 ms a character); input, not the tree: no Accessibility grant is needed to say a window is covered.
    const timeout = input.kind === "keys" ? AX_TIMEOUT_MS + input.keys.length * 25 : input.kind === "path" ? AX_TIMEOUT_MS + Math.min(input.points.length, PATH_EVENTS_MAX) * (clamp(fin(input.stepMs), 0, 50) + 1) : undefined;
    const win = window !== undefined && Number.isSafeInteger(window) && window > 0 ? { window } : {};
    const e = await this.axRequest({ op: "click", road, pid, ...at, ...body, ...win }, false, timeout);
    const c = e.clicked as Record<string, unknown> | undefined;
    if (!c || c.rung !== road) throw new AxError("FAILED", "the helper's click answer is malformed");
    return {
      rung: road,
      ...(typeof c.window === "number" && Number.isSafeInteger(c.window) ? { window: c.window } : {}),
      ...(typeof c.focus === "boolean" ? { focus: c.focus } : {}),
      ...(typeof c.restored === "boolean" ? { restored: c.restored } : {}),
      ...(typeof c.ms === "number" && Number.isFinite(c.ms) ? { ms: c.ms } : {}),
    };
  }

  async appWindows(pid: number, o: { tabs?: boolean } = {}): Promise<AppWindow[]> {
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new AxError("NOT_FOUND", `not a process id: ${pid}`);
    // The window list needs no grant; tabs read the tree (and may ask a browser for it first).
    const e = await this.axRequest({ op: "windows", pid, ...(o.tabs ? { tabs: true } : {}) }, false, o.tabs ? this.webTimeout() : undefined);
    if (!Array.isArray(e.windows)) throw new AxError("FAILED", "the helper's windows answer is malformed");
    return e.windows.map(appWindowOf).filter((w): w is AppWindow => w !== undefined);
  }

  async axPressIn(pid: number, window: number, x: number, y: number, o: { name?: string; count?: 1 | 2; menu?: boolean } = {}): Promise<AxPressedIn> {
    if (this.opts.viewOnly) throw new AxError("UNSUPPORTED", "view only: actions are off (SPACE_LIVEDESK_VIEW_ONLY)");
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new AxError("NOT_FOUND", `not a process id: ${pid}`);
    if (!Number.isSafeInteger(window) || window <= 0) throw new AxError("NOT_FOUND", `not a window id: ${window}`);
    const name = o.name?.trim().slice(0, 200);
    const e = await this.axRequest({ op: "press_in", pid, window, x: frac(x), y: frac(y), ...(name ? { name } : {}), ...(o.count === 2 ? { count: 2 } : {}), ...(o.menu ? { menu: true } : {}) }, true, this.webTimeout());
    const p = axPressedInOf(e.pressed);
    if (!p) throw new AxError("FAILED", "the helper's press_in answer is malformed");
    return p;
  }

  async axScrollIn(pid: number, window: number, x: number, y: number, dx: number, dy: number): Promise<AxScrolled> {
    if (this.opts.viewOnly) throw new AxError("UNSUPPORTED", "view only: actions are off (SPACE_LIVEDESK_VIEW_ONLY)");
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new AxError("NOT_FOUND", `not a process id: ${pid}`);
    if (!Number.isSafeInteger(window) || window <= 0) throw new AxError("NOT_FOUND", `not a window id: ${window}`);
    const e = await this.axRequest({ op: "scroll_in", pid, window, x: frac(x), y: frac(y), dx: Number.isFinite(dx) ? dx : 0, dy: Number.isFinite(dy) ? dy : 0 }, true, this.webTimeout());
    const r = e.scrolled as Record<string, unknown> | undefined;
    if (!r || (r.how !== "page" && r.how !== "bar" && r.how !== "reveal") || typeof r.role !== "string") throw new AxError("FAILED", "the helper's scroll_in answer is malformed");
    return { how: r.how, role: r.role.slice(0, 64), ...(typeof r.moved === "boolean" ? { moved: r.moved } : {}) };
  }

  async axTypeIn(pid: number, window: number, text: string): Promise<AxTyped> {
    if (this.opts.viewOnly) throw new AxError("UNSUPPORTED", "view only: actions are off (SPACE_LIVEDESK_VIEW_ONLY)");
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new AxError("NOT_FOUND", `not a process id: ${pid}`);
    const clean = cleanText(text);
    if (!clean) throw new AxError("FAILED", "no text to type");
    const e = await this.axRequest({ op: "type_in", pid, window, text: clean }, true, this.webTimeout());
    const t = e.typed as Record<string, unknown> | undefined;
    const back = t?.readBack as Record<string, unknown> | undefined;
    if (!t || (t.how !== "selectedText" && t.how !== "value") || typeof t.role !== "string" || !back || typeof back.length !== "number" || typeof back.equals !== "boolean")
      throw new AxError("FAILED", "the helper's type_in answer is malformed");
    return { how: t.how, role: t.role.slice(0, 64), readBack: { length: Math.max(0, Math.round(back.length)), equals: back.equals } };
  }

  async typeText(pid: number, o: { text: string; how: TypeHow; road: "private" | "event"; window?: number; clear?: boolean }): Promise<TextTyped> {
    if (this.opts.viewOnly) throw new AxError("UNSUPPORTED", "view only: actions are off (SPACE_LIVEDESK_VIEW_ONLY)");
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new AxError("NOT_FOUND", `not a process id: ${pid}`);
    const clean = o.text ? cleanText(o.text) : "";
    if (!clean && !o.clear) throw new AxError("FAILED", "no text to type");
    // A paste waits up to 2 s for the field, the read-back up to 1.5 s more.
    const e = await this.axRequest({ op: "type_text", pid, text: clean, how: o.how, road: o.road, ...(o.window ? { window: o.window } : {}), ...(o.clear ? { clear: true } : {}) }, true, Math.max(this.webTimeout(), 6000));
    const t = e.typed as Record<string, unknown> | undefined;
    if (!t || (t.how !== "paste" && t.how !== "chunks" && t.how !== "ax") || (t.road !== "private" && t.road !== "event") || typeof t.before !== "string" || typeof t.after !== "string")
      throw new AxError("FAILED", "the helper's type_text answer is malformed");
    const flag = (k: string) => (typeof t[k] === "boolean" ? { [k]: t[k] as boolean } : {});
    const num = (k: string) => (typeof t[k] === "number" ? { [k]: Math.round(t[k] as number) } : {});
    return {
      how: t.how,
      road: t.road,
      role: typeof t.role === "string" ? t.role.slice(0, 64) : "unknown",
      ms: typeof t.ms === "number" ? Math.round(t.ms) : 0,
      before: t.before,
      after: t.after,
      ...flag("restored"),
      ...flag("landed"),
      ...flag("cleared"),
      ...(typeof t.selectAll === "string" ? { selectAll: t.selectAll.slice(0, 16) } : {}),
      ...num("selectMs"),
      ...num("clearMs"),
    };
  }

  async readFocused(pid: number): Promise<{ role: string; text?: string } | null> {
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new AxError("NOT_FOUND", `not a process id: ${pid}`);
    const e = await this.axRequest({ op: "read_focused", pid }, true, this.webTimeout());
    const f = e.focused as Record<string, unknown> | null | undefined;
    if (!f || typeof f !== "object") return null;
    return { role: typeof f.role === "string" ? f.role.slice(0, 64) : "unknown", ...(typeof f.text === "string" ? { text: f.text } : {}) };
  }

  async axEditableNear(pid: number, x: number, y: number): Promise<AxFound> {
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new AxError("NOT_FOUND", `not a process id: ${pid}`);
    const e = await this.axRequest({ op: "editable_near", pid, x: frac(x), y: frac(y) }, true, this.webTimeout());
    const found = axFoundOf(e.found);
    if (!found) throw new AxError("FAILED", "the helper's editable_near answer is malformed");
    return found;
  }

  async frontBegin(pid: number, window: number, o: { points?: { x: number; y: number }[]; waitMs?: number } = {}): Promise<FrontBegun> {
    if (this.opts.viewOnly) throw new AxError("UNSUPPORTED", "view only: nothing is brought forward (SPACE_LIVEDESK_VIEW_ONLY)");
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new AxError("NOT_FOUND", `not a process id: ${pid}`);
    if (!Number.isSafeInteger(window) || window <= 0) throw new AxError("NOT_FOUND", `not a window id: ${window}`);
    const waitMs = Math.max(0, Math.min(10_000, Math.round(o.waitMs ?? FRONT_WAIT_MS)));
    const points = (o.points ?? []).slice(0, 8).map((p) => [frac(p.x), frac(p.y)]);
    // The person's quiet moment, then a raise that may switch desktops (a few seconds at most).
    const e = await this.axRequest({ op: "front_begin", pid, window, waitMs, ...(points.length ? { points } : {}) }, false, waitMs + FRONT_RAISE_MS);
    const f = e.front as Record<string, unknown> | undefined;
    if (!f || typeof f.token !== "string") throw new AxError("FAILED", "the helper's front_begin answer is malformed");
    const prevPid = pidOf(f.prevPid);
    return {
      token: f.token.slice(0, 40),
      raiseMs: count(f.raiseMs),
      how: typeof f.how === "string" ? f.how.slice(0, 120) : "",
      waitedMs: count(f.waitedMs),
      prev: typeof f.prev === "string" ? f.prev.slice(0, 120) : "",
      ...(prevPid ? { prevPid } : {}),
      desktop: f.desktop === true,
    };
  }

  async frontEnd(token: string): Promise<FrontBack> {
    const e = await this.axRequest({ op: "front_end", token: String(token).slice(0, 40) }, false, FRONT_RAISE_MS);
    const b = e.back as Record<string, unknown> | undefined;
    if (!b || typeof b.restored !== "boolean") throw new AxError("FAILED", "the helper's front_end answer is malformed");
    return {
      restored: b.restored,
      frontMs: count(b.frontMs),
      raiseMs: count(b.raiseMs),
      backMs: count(b.backMs),
      heldMs: count(b.heldMs),
      ...(typeof b.why === "string" ? { why: b.why.slice(0, 300) } : {}),
      ...(b.auto === true ? { auto: true as const } : {}),
    };
  }

  /** The tests' short timeout stands for both; the real one leaves room for the web tree's wait. */
  private webTimeout(): number {
    return this.opts.axTimeoutMs ?? AX_WEB_TIMEOUT_MS;
  }

  async axSnapshot(o: AxSnapshotOptions = {}): Promise<AxSnapshot> {
    const e = await this.axRequest({
      op: "snapshot",
      ...(o.app ? { app: o.app } : {}),
      ...(o.window !== undefined && Number.isSafeInteger(o.window) && o.window > 0 ? { window: o.window } : {}),
      interactive: o.interactive !== false,
      ...(o.root ? { root: o.root } : {}),
      maxNodes: Math.max(1, Math.min(5000, Math.round(o.maxNodes ?? 400))),
    }, true, this.webTimeout());
    const snap = axSnapshotOf(e.snapshot);
    if (!snap) throw new AxError("FAILED", "the helper's snapshot is malformed");
    return snap;
  }

  async axAct(ref: string, action: AxAction, value?: string): Promise<AxActed> {
    if (this.opts.viewOnly) throw new Error("view only: actions are off (SPACE_LIVEDESK_VIEW_ONLY)");
    const e = await this.axRequest({ op: "act", ref, action, ...(value !== undefined ? { value } : {}) });
    return axActedOf(e.readBack);
  }

  async axFocused(): Promise<AxFocused | null> {
    const e = await this.axRequest({ op: "focused" });
    return axFocusedOf(e.focused);
  }

  async desk(action: DeskOp, o: { app?: string; place?: DeskPlace; window?: number } = {}): Promise<DeskDone> {
    if (this.opts.viewOnly) throw new AxError("UNSUPPORTED", "view only: nothing is changed (SPACE_LIVEDESK_VIEW_ONLY)");
    if (!this.deskActions.includes(action)) throw new AxError("UNSUPPORTED", `${action} is not something this machine's desktop helper can do`);
    const app = o.app?.trim().slice(0, 200);
    // The helper says per action whether it needs the Accessibility grant (the window actions do).
    const win = o.window !== undefined && Number.isSafeInteger(o.window) && o.window > 0 ? { window: o.window } : {};
    const e = await this.axRequest({ op: "desk", action, ...(app ? { app } : {}), ...(o.place ? { place: o.place } : {}), ...win }, false, DESK_TIMEOUT_MS);
    return deskDoneOf(e);
  }

  close(): void {
    this.end(REASON_CLOSED);
  }

  /** `needsAx`: false for the ops the helper answers without the Accessibility grant (`front`, `open`, `at`). */
  private async axRequest(body: Record<string, unknown>, needsAx = true, timeoutMs = this.opts.axTimeoutMs ?? AX_TIMEOUT_MS): Promise<Record<string, unknown>> {
    if (needsAx && !this.ax) throw new AxError("UNSUPPORTED", "the accessibility tree cannot be read on this machine");
    const e = await this.request("ax", body, timeoutMs, () => new AxError("TIMEOUT", "the accessibility call timed out"));
    if (e.ok === true) return e;
    throw new AxError(axCode(e.code), typeof e.message === "string" ? e.message.slice(0, 300) : "the accessibility call failed");
  }

  /** One command to the helper, answered by an event of the same type and id. */
  private request(type: "snap" | "ax", body: Record<string, unknown>, timeoutMs: number, timeout: () => Error): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(type === "ax" ? new AxError("FAILED", `the desk host has ended: ${this.reason}`) : new Error(`the desk host has ended: ${this.reason}`));
    const id = `${type === "snap" ? "p" : "a"}${++this.seq}`;
    return new Promise((resolve, reject) => {
      const timer = this.clock.setTimeout(() => {
        this.pending.delete(id);
        reject(timeout());
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.helper.send({ type, id, ...body });
    });
  }

  private end(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.reason = reason;
    if (this.lockTimer) clearInterval(this.lockTimer);
    this.gate.stop();
    this.helper.kill();
    for (const [id, p] of this.pending) {
      this.clock.clearTimeout(p.timer);
      p.reject(id.startsWith("a") ? new AxError("FAILED", `the desk host has ended: ${reason}`) : new Error(`the desk host has ended: ${reason}`));
    }
    this.pending.clear();
    this.settle?.reject(new Error(reason));
    this.settle = undefined;
    this.opts.log?.(`desk host ended: ${reason}`);
    for (const cb of this.closedCbs.splice(0)) cb(reason);
  }
}

/**
 * The continuous layer's pacing (docs/livedesk.md#reading-the-screen-three-layers): a frame goes on only
 * when its bytes differ from the last one sent, at most one per `FRAME_GAP_MS` (a change inside the gap
 * waits for its end, the latest picture winning), and the last picture goes again after
 * `FRAME_REFRESH_MS` without one, also when a damage-driven capture sends nothing on a still screen.
 */
export class FrameGate {
  private cbs: ((jpeg: Uint8Array) => void)[] = [];
  private lastHash: bigint | number | undefined;
  private lastFrame: Uint8Array | undefined;
  private lastAt = Number.NEGATIVE_INFINITY;
  private held: Uint8Array | undefined;
  private heldTimer: unknown;
  private refreshTimer: unknown;
  private stopped = false;

  constructor(
    private readonly clock: Clock,
    private readonly gapMs = FRAME_GAP_MS,
    private readonly refreshMs = FRAME_REFRESH_MS,
  ) {}

  listen(cb: (jpeg: Uint8Array) => void): void {
    this.cbs.push(cb);
  }

  push(jpeg: Uint8Array): void {
    if (this.stopped) return;
    const hash = Bun.hash(jpeg);
    const now = this.clock.now();
    if (hash === this.lastHash) {
      // The screen went back to what the model already has: a change held inside the gap is void.
      this.held = undefined;
      // The same picture: dropped, unless the view is due a refresh (the refresh timer covers a silent source).
      if (now - this.lastAt >= this.refreshMs) this.emit(jpeg, hash, now);
      return;
    }
    if (now - this.lastAt >= this.gapMs) {
      this.emit(jpeg, hash, now);
      return;
    }
    this.held = jpeg;
    if (this.heldTimer === undefined) {
      this.heldTimer = this.clock.setTimeout(() => {
        this.heldTimer = undefined;
        const f = this.held;
        this.held = undefined;
        if (!f || this.stopped) return;
        const h = Bun.hash(f);
        if (h !== this.lastHash) this.emit(f, h, this.clock.now());
      }, this.gapMs - (now - this.lastAt));
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.heldTimer !== undefined) this.clock.clearTimeout(this.heldTimer);
    if (this.refreshTimer !== undefined) this.clock.clearTimeout(this.refreshTimer);
    this.heldTimer = this.refreshTimer = undefined;
  }

  private emit(jpeg: Uint8Array, hash: bigint | number, now: number): void {
    this.lastHash = hash;
    this.lastFrame = jpeg;
    this.lastAt = now;
    this.held = undefined;
    if (this.refreshTimer !== undefined) this.clock.clearTimeout(this.refreshTimer);
    this.refreshTimer = this.clock.setTimeout(() => {
      this.refreshTimer = undefined;
      if (this.lastFrame && !this.stopped) this.emit(this.lastFrame, hash, this.clock.now());
    }, this.refreshMs);
    for (const cb of this.cbs) cb(jpeg);
  }
}

const AX_CODES: readonly AxErrorCode[] = ["STALE_REF", "NO_PERMISSION", "UNSUPPORTED", "NOT_FOUND", "FAILED", "TIMEOUT", "BUSY", "COVERED"];
const axCode = (v: unknown): AxErrorCode => (AX_CODES.includes(v as AxErrorCode) ? (v as AxErrorCode) : "FAILED");

const MAX_DEPTH = 64;

const pidOf = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined);

const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0);

/** The helper's `open` answer: the app (as `front` names it), its pid, whether it was launched, its windows. */
function openedOf(e: Record<string, unknown>): OpenedApp | undefined {
  const f = e.front;
  const pid = pidOf(e.pid);
  if (!f || typeof f !== "object" || typeof (f as Record<string, unknown>).app !== "string" || !pid) return undefined;
  const r = f as Record<string, unknown>;
  return {
    app: String(r.app).slice(0, 200),
    ...(typeof r.bundle === "string" ? { bundle: r.bundle.slice(0, 200) } : {}),
    pid,
    ...(typeof r.window === "string" && r.window ? { window: r.window.slice(0, 200) } : {}),
    launched: e.launched === true,
    windows: count(e.windows),
    ...(typeof e.onScreen === "number" && Number.isFinite(e.onScreen) ? { onScreen: count(e.onScreen) } : {}),
    ...(e.hidden === true ? { hidden: true as const } : {}),
  };
}

/** The most moves of one path the helper is sent (`PATH.maxEvents` in tools/computer.ts, with room). */
const PATH_EVENTS_MAX = 1000;

/** A `RoadInput` as the helper reads it (`input` of `ax` `click`): the second point of a drag on the grid as fractions, keys clipped. */
function roadBody(i: RoadInput): Record<string, unknown> {
  switch (i.kind) {
    case "click":
      return { kind: "click", button: i.button === "right" ? "right" : "left", count: i.count === 2 ? 2 : 1 };
    case "move":
      return { kind: "move" };
    case "scroll":
      return { kind: "scroll", dx: clamp(fin(i.dx), -5000, 5000), dy: clamp(fin(i.dy), -5000, 5000) };
    case "drag":
      return { kind: "drag", x2: frac(i.x2), y2: frac(i.y2) };
    case "path":
      return { kind: "path", points: i.points.slice(0, PATH_EVENTS_MAX).map((p) => [frac(p.x), frac(p.y)]), stepMs: clamp(fin(i.stepMs), 0, 50) };
    case "keys":
      return { kind: "keys", keys: i.keys.slice(0, 2000).map((k) => ({ code: String(k.code).slice(0, 32), key: String(k.key).slice(0, 8), mods: k.mods.slice(0, 4).map((m) => String(m).slice(0, 32)) })) };
  }
}

/**
 * Why the helper may not send input, for the person: the probe's own words for the missing Accessibility grant
 * (which app to allow, where), else the same in general (2026-12-17: a voice session was told only "input is
 * not allowed on this machine", and the status listed nothing missing).
 */
export function inputWhyOf(missing: readonly string[]): string {
  const line = missing.find((m) => /accessibility/i.test(m));
  return `the desktop helper has no Accessibility permission, so it may not send the mouse or keys: ${line ?? "allow it (AI Space Screen) in System Settings → Privacy & Security → Accessibility, then restart ai-space"}`;
}

/** The helper's `at` answer: null for no window there; anything else malformed is FAILED. */
function windowAtOf(raw: unknown): WindowAt | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "object") throw new AxError("FAILED", "the helper's at answer is malformed");
  const r = raw as Record<string, unknown>;
  const pid = pidOf(r.pid);
  if (typeof r.window !== "number" || !Number.isSafeInteger(r.window) || !pid || typeof r.app !== "string") throw new AxError("FAILED", "the helper's at answer is malformed");
  return {
    window: r.window,
    pid,
    app: r.app.slice(0, 200),
    ...(typeof r.title === "string" && r.title ? { title: r.title.slice(0, 200) } : {}),
    ...(typeof r.bundle === "string" && r.bundle ? { bundle: r.bundle.slice(0, 200) } : {}),
    ...(typeof r.layer === "number" && Number.isSafeInteger(r.layer) ? { layer: r.layer } : {}),
    ...(r.web === true ? { web: true as const } : {}),
  };
}

/** The helper's `desk` answer: `changed` is required (an answer without it says nothing changed); the rest when well formed. */
function deskDoneOf(e: Record<string, unknown>): DeskDone {
  const f = e.front && typeof e.front === "object" ? (e.front as Record<string, unknown>) : undefined;
  const pid = pidOf(e.pid);
  const hidden = Array.isArray(e.hidden) ? e.hidden.filter((h): h is string => typeof h === "string").slice(0, 100).map((h) => h.slice(0, 200)) : undefined;
  return {
    ...(f && typeof f.app === "string" ? { app: f.app.slice(0, 200) } : {}),
    ...(f && typeof f.bundle === "string" ? { bundle: f.bundle.slice(0, 200) } : {}),
    ...(pid ? { pid } : {}),
    changed: e.changed === true,
    ...(typeof e.detail === "string" && e.detail ? { detail: e.detail.slice(0, 300) } : {}),
    ...(hidden ? { hidden } : {}),
  };
}

const PRESS_ACTIONS: readonly AxPressed["action"][] = ["press", "focus", "pick", "locate"];
const PRESS_IN_ACTIONS: readonly AxPressedIn["action"][] = ["press", "focus", "pick", "menu"];

const frame4 = (v: unknown) => (Array.isArray(v) && v.length === 4 && v.every((n) => typeof n === "number" && Number.isFinite(n)) ? (v as [number, number, number, number]) : undefined);

/** One window of the helper's `windows` answer: id and frame required, the rest when well formed. */
function appWindowOf(raw: unknown): AppWindow | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const frame = frame4(r.frame);
  if (typeof r.id !== "number" || !Number.isSafeInteger(r.id) || r.id <= 0 || !frame) return undefined;
  const tabs = Array.isArray(r.tabs)
    ? r.tabs
        .filter((t): t is Record<string, unknown> => !!t && typeof t === "object" && typeof (t as Record<string, unknown>).name === "string")
        .slice(0, 60)
        .map((t) => ({ name: String(t.name).slice(0, 120), selected: t.selected === true }))
    : undefined;
  return {
    id: r.id,
    ...(typeof r.title === "string" && r.title ? { title: r.title.slice(0, 200) } : {}),
    frame,
    onScreen: r.onScreen === true,
    shown: typeof r.shown === "number" && Number.isFinite(r.shown) ? clamp(r.shown, 0, 1) : 0,
    ax: r.ax === true,
    ...(r.minimized === true ? { minimized: true as const } : {}),
    ...(r.main === true ? { main: true as const } : {}),
    ...(tabs?.length ? { tabs } : {}),
  };
}

/** The helper's `press_in` answer: role and action required. */
function axPressedInOf(raw: unknown): AxPressedIn | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const action = PRESS_IN_ACTIONS.find((a) => a === r.action);
  if (typeof r.role !== "string" || !action) return undefined;
  const box = frame4(r.box);
  return {
    role: r.role.slice(0, 64),
    action,
    ...(typeof r.name === "string" && r.name ? { name: r.name.slice(0, 120) } : {}),
    ...(box ? { box } : {}),
    ...(typeof r.hit === "string" && r.hit ? { hit: r.hit.slice(0, 120) } : {}),
    ...(r.web === true ? { web: true as const } : {}),
    ...(r.count === 2 ? { count: 2 } : {}),
    ...(typeof r.tree === "boolean" ? { tree: r.tree } : {}),
  };
}

const boxOf = (v: unknown) => (Array.isArray(v) && v.length === 4 && v.every((n) => typeof n === "number" && Number.isFinite(n)) ? (v as [number, number, number, number]) : undefined);

/** The helper's `find_named` answer: role and distance required. */
function axFoundOf(raw: unknown): AxFound | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.role !== "string" || typeof r.distance !== "number" || !Number.isFinite(r.distance)) return undefined;
  const box = boxOf(r.box);
  return {
    role: r.role.slice(0, 64),
    distance: r.distance,
    ...(typeof r.name === "string" && r.name ? { name: r.name.slice(0, 120) } : {}),
    ...(box ? { box } : {}),
    ...(r.web === true ? { web: true as const } : {}),
  };
}

/** The helper's `press_at` answer: role and action required, the rest when well formed. */
function axPressedOf(raw: unknown): AxPressed | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const action = PRESS_ACTIONS.find((a) => a === r.action);
  if (typeof r.role !== "string" || !action) return undefined;
  const box = boxOf(r.box);
  return {
    role: r.role.slice(0, 64),
    action,
    ...(r.web === true ? { web: true as const } : {}),
    ...(typeof r.name === "string" && r.name ? { name: r.name.slice(0, 120) } : {}),
    ...(box ? { box } : {}),
    ...(typeof r.hit === "string" && r.hit ? { hit: r.hit.slice(0, 120) } : {}),
  };
}

/** The helper's read-back after `setValue` (its length and whether it equals the text asked); anything malformed is left out, not fatal: the action went through. */
function axActedOf(raw: unknown): AxActed {
  if (!raw || typeof raw !== "object") return {};
  const r = raw as Record<string, unknown>;
  if (typeof r.length !== "number" || !Number.isSafeInteger(r.length) || r.length < 0 || typeof r.equals !== "boolean") return {};
  return { readBack: { length: r.length, equals: r.equals } };
}

/** The helper's `focused` answer: null for nothing focused; anything else malformed is FAILED. */
export function axFocusedOf(raw: unknown): AxFocused | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "object" || typeof (raw as Record<string, unknown>).role !== "string") throw new AxError("FAILED", "the helper's focused answer is malformed");
  const r = raw as Record<string, unknown>;
  return { role: String(r.role).slice(0, 64), secure: r.secure === true, ...(typeof r.name === "string" && r.name ? { name: r.name.slice(0, 200) } : {}) };
}

/** The helper's snapshot, checked node by node: only the fields of `AxNode`, with their types. */
export function axSnapshotOf(raw: unknown): AxSnapshot | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || typeof r.app !== "string") return undefined;
  const tree = axNodeOf(r.tree, 0);
  if (!tree) return undefined;
  return {
    id: r.id,
    app: r.app,
    ...(typeof r.window === "string" ? { window: r.window } : {}),
    ...(typeof r.pid === "number" && Number.isSafeInteger(r.pid) && r.pid > 0 ? { pid: r.pid } : {}),
    complete: r.complete !== false,
    refCount: typeof r.refCount === "number" && Number.isFinite(r.refCount) ? Math.max(0, Math.round(r.refCount)) : 0,
    tree,
  };
}

function axNodeOf(raw: unknown, depth: number): AxNode | undefined {
  if (!raw || typeof raw !== "object" || depth > MAX_DEPTH) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.role !== "string") return undefined;
  const n: AxNode = { role: r.role };
  if (typeof r.name === "string") n.name = r.name;
  if (typeof r.value === "string") n.value = r.value;
  if (typeof r.ref === "string") n.ref = r.ref;
  if (Array.isArray(r.actions)) {
    const actions = r.actions.filter((a): a is AxAction => AX_ACTIONS.includes(a as AxAction));
    if (actions.length) n.actions = actions;
  }
  if (Array.isArray(r.box) && r.box.length === 4 && r.box.every((v) => typeof v === "number" && Number.isFinite(v))) {
    n.box = [r.box[0], r.box[1], r.box[2], r.box[3]] as [number, number, number, number];
  }
  if (typeof r.focused === "boolean") n.focused = r.focused;
  if (typeof r.enabled === "boolean") n.enabled = r.enabled;
  if (r.web === true) n.web = true;
  if (Array.isArray(r.children)) {
    const kids = r.children.map((c) => axNodeOf(c, depth + 1)).filter((c): c is AxNode => c !== undefined);
    if (kids.length) n.children = kids;
  }
  return n;
}

/**
 * Text as the helper types it, cleaned as the desktop service cleans a paste (service.ts `cleanText`,
 * not imported: that module brings the whole desktop service): line ends as newlines, tabs kept, other
 * control characters dropped, at most 2000 characters.
 */
export function cleanText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const text = raw.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, "");
  return [...text].slice(0, MAX_TEXT_CHARS).join("");
}
const MAX_TEXT_CHARS = 2000;

const fin = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const int = (v: unknown): number => Math.trunc(fin(v));
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const frac = (v: unknown): number => clamp(fin(v), 0, 1);
const positive = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : undefined);
