import type { LiveDeskHost } from "./host.ts";
import { type AppWindow, type AxAction, AxError, type AxErrorCode, type AxFocused, type AxFound, type AxNode, type AxPressed, type AxPressedIn, type AxScrolled, type AxSnapshot, type AxTyped, type Clicked, type ClickRoad, type RoadInput, type AxSnapshotOptions, DESK_ACTIONS, type DeskDone, type DeskInput, type DeskOp, type DeskPlace, type FrontApp, type FrontBack, type FrontBegun, type OpenedApp, type WindowAt } from "./types.ts";

/**
 * A `DeskHost` with no screen behind it: for the other parts' tests and for a dry run of a session
 * (docs/livedesk.md#code). Frames, screenshots, the accessibility tree and the frontmost app are
 * scripted; every input and every action is recorded, in order, in `log`. Refs follow the real rule
 * (docs/livedesk.md#the-accessibility-tree): `@<snapshot id>:e<n>`, valid for the last four snapshots,
 * anything else STALE_REF; a snapshot past `maxNodes` is cut, and a node listed whose children were cut
 * gets a ref with no actions (for `root`). Apps and their windows are scripted too (`apps`): `openApp`
 * finds one by name or bundle id and only marks it open, `windowAt` answers the topmost window of an open
 * app at a point, and input with a target is recorded like any other (docs/livedesk.md#two-pointers).
 * `axPressAt` presses the deepest node of the tree whose box holds the point and that offers `press`
 * (or focuses one that offers `focus`), NOT_FOUND when none does; it is recorded and changes nothing.
 * `axFindNamed` answers the tree's node of that name (case aside) nearest the point, NOT_FOUND when none
 * lies within 0.15 of the screen; `inputBy` answers its rung and only records the input.
 * Each app's one window has the id `pid * 10` (`appWindows`, `windowShot`; `offSpace`: on another desktop);
 * the covered-window rung (`axPressIn`, `axScrollIn`, `axTypeIn`) presses the tree's node by its name, or
 * at the point (fractions of the window), and is recorded like the rest.
 * System-level actions (`desk`) only change the fake apps' state (`hidden`, `minimized`; `activate`
 * makes an app the frontmost) and are recorded. Nothing here touches the real screen, mouse or keyboard: the
 * dry run (`SPACE_LIVEDESK_FAKE`, docs/livedesk.md#trying-it-without-a-model) injects no input.
 */

export type FakeDeskHostOptions = {
  width?: number;
  height?: number;
  input?: boolean;
  ax?: boolean;
  viewOnly?: boolean;
  frontmost?: { app: string; bundle?: string; window?: string };
  /** The tree a snapshot returns, refs left out (the fake numbers the nodes with `actions`); default a window with a Save button and a text field. */
  tree?: AxNode | ((o: AxSnapshotOptions) => AxNode);
  /** The screenshot's JPEG; default a few bytes that start and end as a JPEG does. */
  jpeg?: Uint8Array;
  /** What `axFocused` answers; default the tree's first node marked `focused`, else null. */
  focused?: AxFocused | null;
  /** The captured display's id (`ready.display`); default none. */
  display?: number;
  /** Every ax call fails with this code, or the one the function gives (undefined: it succeeds). */
  axError?: AxErrorCode | ((call: FakeAxCall) => AxErrorCode | undefined);
  /** Input for one app (`targetedInput`); default true. */
  targetedInput?: boolean;
  /**
   * The apps `openApp` and `windowAt` know, topmost window first; default the frontmost app (pid 100, open,
   * its window over the whole screen) and TextEdit (pid 200, not running, a window on the right half once opened).
   */
  apps?: FakeApp[];
  /** The system-level actions it offers (`deskActions`); default all of them, none in view only. */
  desk?: DeskOp[];
};

/** An app of the fake desk: `box` is its one window, as fractions of the screen. */
export type FakeApp = { app: string; bundle?: string; pid: number; window?: string; box: [number, number, number, number]; open: boolean; hidden?: boolean; minimized?: boolean; /** Its window is on another desktop (Space). */ offSpace?: boolean };

export type FakeAxCall = { op: "front" } | { op: "focused"; pid?: number } | { op: "press_at"; pid: number; x: number; y: number } | { op: "find_named"; pid: number; x: number; y: number; name: string } | { op: "click"; road: ClickRoad; pid: number; x: number; y: number } | { op: "open"; app: string } | { op: "at"; x: number; y: number } | { op: "snapshot"; options: AxSnapshotOptions } | { op: "act"; ref: string; action: AxAction; value?: string } | { op: "desk"; action: DeskOp; app?: string } | { op: "windows"; pid: number } | { op: "press_in"; pid: number; window: number } | { op: "scroll_in"; pid: number; window: number } | { op: "type_in"; pid: number; window: number };

export type FakeHostRecord = { kind: "input"; input: DeskInput } | { kind: "act"; ref: string; action: AxAction; value?: string } | { kind: "screenshot"; maxWidth: number } | { kind: "snapshot"; options: AxSnapshotOptions } | { kind: "focused"; pid?: number } | { kind: "press"; pid: number; x: number; y: number } | { kind: "click"; road: ClickRoad; pid: number; x: number; y: number; input?: RoadInput } | { kind: "open"; app: string } | { kind: "desk"; action: DeskOp; app?: string; place?: DeskPlace; window?: number } | { kind: "windowShot"; window: number; maxWidth: number } | { kind: "pressIn"; pid: number; window: number; x: number; y: number; name?: string; count?: number; menu?: boolean } | { kind: "scrollIn"; pid: number; window: number; x: number; y: number; dy: number } | { kind: "typeIn"; pid: number; window: number; text: string } | { kind: "front"; pid: number; window: number } | { kind: "frontEnd"; token: string };

const DEFAULT_TREE: AxNode = {
  role: "window",
  name: "Untitled",
  children: [
    { role: "button", name: "Save", actions: ["press"], box: [0.1, 0.1, 0.05, 0.02], enabled: true },
    { role: "textField", name: "Title", value: "", actions: ["focus", "setValue"], box: [0.2, 0.2, 0.3, 0.03] },
  ],
};
const DEFAULT_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0xff, 0xd9]);

export class FakeDeskHost implements LiveDeskHost {
  readonly width: number;
  readonly height: number;
  readonly input: boolean;
  readonly inputWhy: string | undefined;
  readonly ax: boolean;
  readonly targetedInput: boolean;
  readonly deskActions: readonly DeskOp[];
  readonly display: number | undefined;
  /** The apps, topmost window first; `openApp` sets `open`. */
  readonly apps: FakeApp[];
  closed = false;
  closeReason = "";
  /** Everything asked of the host, in order. */
  readonly log: FakeHostRecord[] = [];
  /** The DeskInput values sent, in order. */
  readonly inputs: DeskInput[] = [];
  /** The accessibility actions taken, in order. */
  readonly actions: { ref: string; action: AxAction; value?: string }[] = [];
  frontmost: FrontApp;

  private frameCbs: ((jpeg: Uint8Array) => void)[] = [];
  private userCbs: ((kind: "pointer" | "key") => void)[] = [];
  private closedCbs: ((reason: string) => void)[] = [];
  private snapshots: { id: string; refs: Set<string> }[] = [];
  private seq = 0;

  constructor(private readonly o: FakeDeskHostOptions = {}) {
    this.width = o.width ?? 1920;
    this.height = o.height ?? 1080;
    this.input = (o.input ?? true) && !o.viewOnly;
    this.inputWhy = this.input ? undefined : o.viewOnly ? "Live Desk is view only here (SPACE_LIVEDESK_VIEW_ONLY)" : "the desktop helper has no Accessibility permission (the fake host was made without input)";
    this.ax = o.ax ?? true;
    this.display = o.display;
    this.targetedInput = this.input && (o.targetedInput ?? true);
    this.deskActions = o.viewOnly ? [] : [...(o.desk ?? DESK_ACTIONS)];
    this.frontmost = o.frontmost ?? { app: "Notes", bundle: "com.apple.Notes", window: "Untitled", pid: 100 };
    this.apps = (
      o.apps ?? [
        { app: this.frontmost.app, ...(this.frontmost.bundle ? { bundle: this.frontmost.bundle } : {}), pid: this.frontmost.pid ?? 100, ...(this.frontmost.window ? { window: this.frontmost.window } : {}), box: [0, 0, 1, 1], open: true },
        { app: "TextEdit", bundle: "com.apple.TextEdit", pid: 200, window: "Untitled", box: [0.5, 0, 0.5, 1], open: false },
      ]
    ).map((a) => ({ ...a }));
  }

  // ── scripting ──

  /** A frame of the continuous layer, as the real host forwards it (already deduplicated). */
  pushFrame(jpeg: Uint8Array): void {
    for (const cb of this.frameCbs) cb(jpeg);
  }

  /** The person used the mouse or keyboard. */
  userInput(kind: "pointer" | "key"): void {
    for (const cb of this.userCbs) cb(kind);
  }

  /** The host ends by itself (a locked screen, the helper exited). */
  end(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason;
    for (const cb of this.closedCbs.splice(0)) cb(reason);
  }

  // ── DeskHost ──

  onFrame(cb: (jpeg: Uint8Array) => void): void {
    this.frameCbs.push(cb);
  }

  onUserInput(cb: (kind: "pointer" | "key") => void): void {
    this.userCbs.push(cb);
  }

  onClosed(cb: (reason: string) => void): void {
    if (this.closed) queueMicrotask(() => cb(this.closeReason));
    else this.closedCbs.push(cb);
  }

  async screenshot(maxWidth = 1920): Promise<{ jpeg: Uint8Array; width: number; height: number }> {
    this.alive();
    this.log.push({ kind: "screenshot", maxWidth });
    const w = Math.min(maxWidth, this.width);
    return { jpeg: this.o.jpeg ?? DEFAULT_JPEG, width: w, height: Math.round((this.height * w) / this.width) };
  }

  send(input: DeskInput): void {
    if (this.o.viewOnly) throw new Error("view only: input is off (SPACE_LIVEDESK_VIEW_ONLY)");
    if (!this.input) throw new Error("input cannot be injected on this machine");
    if (input.target && !this.targetedInput) throw new Error("input cannot be sent to one app in the background on this machine (no targeted input)");
    this.alive();
    this.inputs.push(input);
    this.log.push({ kind: "input", input });
  }

  async frontmostApp(): Promise<FrontApp> {
    this.axCheck({ op: "front" }, false);
    return { ...this.frontmost };
  }

  async openApp(name: string): Promise<OpenedApp> {
    if (this.o.viewOnly) throw new AxError("UNSUPPORTED", "view only: no app is opened (SPACE_LIVEDESK_VIEW_ONLY)");
    this.axCheck({ op: "open", app: name }, false);
    this.log.push({ kind: "open", app: name });
    const want = name.trim().toLowerCase();
    const a = this.apps.find((x) => x.app.toLowerCase() === want || x.bundle?.toLowerCase() === want);
    if (!a) throw new AxError("NOT_FOUND", `no app named ${name}`);
    const launched = !a.open;
    a.open = true;
    return { app: a.app, ...(a.bundle ? { bundle: a.bundle } : {}), pid: a.pid, ...(a.window ? { window: a.window } : {}), launched, windows: 1 };
  }

  async windowAt(x: number, y: number): Promise<WindowAt | null> {
    this.axCheck({ op: "at", x, y }, false);
    const a = this.topAt(x, y);
    return a ? { window: a.pid * 10, pid: a.pid, app: a.app, ...(a.window ? { title: a.window } : {}) } : null;
  }

  /** The app whose window is on top at a point of the screen. */
  private topAt(x: number, y: number): FakeApp | undefined {
    return this.apps.find((w) => w.open && !w.hidden && !w.minimized && !w.offSpace && x >= w.box[0] && x <= w.box[0] + w.box[2] && y >= w.box[1] && y <= w.box[1] + w.box[3]);
  }

  async appWindows(pid: number): Promise<AppWindow[]> {
    this.axCheck({ op: "windows", pid }, false);
    return this.apps
      .filter((a) => a.pid === pid && a.open)
      .map((a) => {
        const onScreen = !a.hidden && !a.minimized && !a.offSpace;
        // How much shows: a 6 x 6 sample of its frame against what is on top.
        let hit = 0;
        if (onScreen)
          for (let i = 0; i < 6; i++)
            for (let j = 0; j < 6; j++) if (this.topAt(a.box[0] + ((i + 0.5) / 6) * a.box[2], a.box[1] + ((j + 0.5) / 6) * a.box[3]) === a) hit++;
        return { id: a.pid * 10, ...(a.window ? { title: a.window } : {}), frame: a.box, onScreen, shown: hit / 36, ax: true, ...(a.minimized ? { minimized: true as const } : {}) };
      });
  }

  async windowShot(window: number, maxWidth = 1920): Promise<{ jpeg: Uint8Array; width: number; height: number }> {
    this.alive();
    const a = this.apps.find((x) => x.open && x.pid * 10 === window);
    if (!a) throw new Error(`no window ${window}`);
    this.log.push({ kind: "windowShot", window, maxWidth });
    const w = Math.min(maxWidth, Math.round(this.width * a.box[2]));
    return { jpeg: this.o.jpeg ?? DEFAULT_JPEG, width: w, height: Math.max(1, Math.round((this.height * a.box[3] * w) / (this.width * a.box[2]))) };
  }

  /** The app of a window id, open: NOT_FOUND otherwise. */
  private windowApp(pid: number, window: number): FakeApp {
    const a = this.apps.find((x) => x.open && x.pid === pid && x.pid * 10 === window);
    if (!a) throw new AxError("NOT_FOUND", `the app has no window ${window}`);
    return a;
  }

  async axPressIn(pid: number, window: number, x: number, y: number, o: { name?: string; count?: 1 | 2; menu?: boolean } = {}): Promise<AxPressedIn> {
    if (this.o.viewOnly) throw new AxError("UNSUPPORTED", "view only: actions are off (SPACE_LIVEDESK_VIEW_ONLY)");
    this.axCheck({ op: "press_in", pid, window });
    const a = this.windowApp(pid, window);
    this.log.push({ kind: "pressIn", pid, window, x, y, ...(o.name ? { name: o.name } : {}), ...(o.count === 2 ? { count: 2 } : {}), ...(o.menu ? { menu: true } : {}) });
    const base = typeof this.o.tree === "function" ? this.o.tree({ window }) : (this.o.tree ?? DEFAULT_TREE);
    // The tree's boxes are of the screen; the point is of the window.
    const sx = a.box[0] + x * a.box[2];
    const sy = a.box[1] + y * a.box[3];
    const holds = (n: AxNode) => !!n.box && sx >= n.box[0] && sx <= n.box[0] + n.box[2] && sy >= n.box[1] && sy <= n.box[1] + n.box[3];
    const want = o.name?.trim().toLowerCase();
    const find = (n: AxNode): AxNode | undefined => (n.children ?? []).map(find).find((f) => f !== undefined) ?? ((want ? n.name?.trim().toLowerCase() === want : holds(n)) && (n.actions?.includes("press") || n.actions?.includes("focus")) ? n : undefined);
    const hit = find(base);
    if (!hit) throw new AxError("NOT_FOUND", want ? `no element named "${o.name}" in that window` : "nothing there can be pressed by accessibility");
    const action = o.menu ? "menu" : hit.actions?.includes("press") ? "press" : "focus";
    return { role: hit.role, ...(hit.name ? { name: hit.name } : {}), action, ...(o.count === 2 && action === "press" ? { count: 2 } : {}) };
  }

  async axScrollIn(pid: number, window: number, x: number, y: number, _dx: number, dy: number): Promise<AxScrolled> {
    if (this.o.viewOnly) throw new AxError("UNSUPPORTED", "view only: actions are off (SPACE_LIVEDESK_VIEW_ONLY)");
    this.axCheck({ op: "scroll_in", pid, window });
    this.windowApp(pid, window);
    this.log.push({ kind: "scrollIn", pid, window, x, y, dy });
    return { how: "reveal", role: "group", moved: true };
  }

  async axTypeIn(pid: number, window: number, text: string): Promise<AxTyped> {
    if (this.o.viewOnly) throw new AxError("UNSUPPORTED", "view only: actions are off (SPACE_LIVEDESK_VIEW_ONLY)");
    this.axCheck({ op: "type_in", pid, window });
    this.windowApp(pid, window);
    this.log.push({ kind: "typeIn", pid, window, text });
    return { how: "value", role: "textField", readBack: { length: text.length, equals: true } };
  }

  /** The brief front: recorded, never done (nothing on the real screen moves); answered as though it came at once. */
  async frontBegin(pid: number, window: number): Promise<FrontBegun> {
    if (this.o.viewOnly) throw new AxError("UNSUPPORTED", "view only: nothing is brought forward (SPACE_LIVEDESK_VIEW_ONLY)");
    this.windowApp(pid, window);
    this.log.push({ kind: "front", pid, window });
    return { token: `front-${window}`, raiseMs: 0, how: "the dry run's desk", waitedMs: 0, prev: "", desktop: false };
  }

  async frontEnd(token: string): Promise<FrontBack> {
    this.log.push({ kind: "frontEnd", token });
    return { restored: true, frontMs: 0, raiseMs: 0, backMs: 0, heldMs: 0 };
  }

  async axFocusedIn(pid: number): Promise<AxFocused | null> {
    this.axCheck({ op: "focused", pid });
    this.log.push({ kind: "focused", pid });
    return this.focusedNow();
  }

  async axPressAt(pid: number, x: number, y: number): Promise<AxPressed> {
    if (this.o.viewOnly) throw new AxError("UNSUPPORTED", "view only: actions are off (SPACE_LIVEDESK_VIEW_ONLY)");
    this.axCheck({ op: "press_at", pid, x, y });
    this.log.push({ kind: "press", pid, x, y });
    const base = typeof this.o.tree === "function" ? this.o.tree({}) : (this.o.tree ?? DEFAULT_TREE);
    const holds = (n: AxNode) => !!n.box && x >= n.box[0] && x <= n.box[0] + n.box[2] && y >= n.box[1] && y <= n.box[1] + n.box[3];
    const find = (n: AxNode): AxNode | undefined => (n.children ?? []).map(find).find((f) => f !== undefined) ?? (holds(n) && (n.actions?.includes("press") || n.actions?.includes("focus")) ? n : undefined);
    const hit = find(base);
    if (!hit) throw new AxError("NOT_FOUND", "nothing there can be pressed by accessibility");
    return { role: hit.role, ...(hit.name ? { name: hit.name } : {}), action: hit.actions?.includes("press") ? "press" : "focus", ...(hit.box ? { box: hit.box } : {}) };
  }

  async axFindNamed(pid: number, x: number, y: number, name: string): Promise<AxFound> {
    this.axCheck({ op: "find_named", pid, x, y, name });
    const base = typeof this.o.tree === "function" ? this.o.tree({}) : (this.o.tree ?? DEFAULT_TREE);
    const want = name.trim().toLowerCase();
    const all: AxNode[] = [];
    const walk = (n: AxNode) => {
      if (n.box && n.name?.trim().toLowerCase() === want) all.push(n);
      for (const c of n.children ?? []) walk(c);
    };
    walk(base);
    const dist = (b: [number, number, number, number]) => Math.hypot(Math.max(b[0] - x, 0, x - b[0] - b[2]), Math.max(b[1] - y, 0, y - b[1] - b[3]));
    const best = all.map((n) => ({ n, d: dist(n.box!) })).sort((a, b) => a.d - b.d)[0];
    if (!best || best.d > 0.15) throw new AxError("NOT_FOUND", `no element named "${name}" near there`);
    return { role: best.n.role, ...(best.n.name ? { name: best.n.name } : {}), box: best.n.box!, distance: Math.round(best.d * 1000) };
  }

  async inputBy(road: ClickRoad, pid: number, input: RoadInput, _window?: number): Promise<Clicked> {
    if (this.o.viewOnly) throw new AxError("UNSUPPORTED", "view only: no input (SPACE_LIVEDESK_VIEW_ONLY)");
    if (road === "borrow" && (input.kind === "keys" || input.kind === "move")) throw new AxError("UNSUPPORTED", `the borrowed pointer carries no ${input.kind === "keys" ? "keys" : "hover"}`);
    const x = "x" in input ? input.x : 0;
    const y = "y" in input ? input.y : 0;
    this.axCheck({ op: "click", road, pid, x, y }, false);
    this.log.push({ kind: "click", road, pid, x, y, ...(input.kind !== "click" || input.button === "right" || input.count === 2 ? { input } : {}) });
    return road === "private" ? { rung: road, focus: true } : { rung: road, restored: true, ms: 30 };
  }

  async axSnapshot(options: AxSnapshotOptions = {}): Promise<AxSnapshot> {
    this.axCheck({ op: "snapshot", options });
    this.log.push({ kind: "snapshot", options });
    const id = `s${++this.seq}`;
    const refs = new Set<string>();
    const base = typeof this.o.tree === "function" ? this.o.tree(options) : (this.o.tree ?? DEFAULT_TREE);
    let n = 0;
    // Nodes left of the budget; the root always comes.
    let budget = Math.max(1, options.maxNodes ?? 400);
    let complete = true;
    const ref = (out: AxNode) => {
      out.ref = `@${id}:e${++n}`;
      refs.add(out.ref);
    };
    const number = (node: AxNode): AxNode => {
      budget--;
      const { children, ref: _given, ...rest } = node;
      const out: AxNode = { ...rest };
      if (node.actions?.length) ref(out);
      if (children?.length) {
        const kept: AxNode[] = [];
        for (const c of children) {
          if (budget <= 0) {
            complete = false;
            break;
          }
          kept.push(number(c));
        }
        if (kept.length < children.length && !out.ref) ref(out);
        if (kept.length) out.children = kept;
      }
      return out;
    };
    const tree = number(base);
    this.snapshots.push({ id, refs });
    if (this.snapshots.length > 4) this.snapshots.shift();
    return { id, app: options.app ?? this.frontmost.app, ...(this.frontmost.window ? { window: this.frontmost.window } : {}), complete, refCount: refs.size, tree };
  }

  async axAct(ref: string, action: AxAction, value?: string): Promise<void> {
    if (this.o.viewOnly) throw new Error("view only: actions are off (SPACE_LIVEDESK_VIEW_ONLY)");
    this.axCheck({ op: "act", ref, action, ...(value !== undefined ? { value } : {}) });
    if (!this.snapshots.some((s) => s.refs.has(ref))) throw new AxError("STALE_REF", `no ref ${ref}`);
    const rec = { ref, action, ...(value !== undefined ? { value } : {}) };
    this.actions.push(rec);
    this.log.push({ kind: "act", ...rec });
  }

  async axFocused(): Promise<AxFocused | null> {
    this.axCheck({ op: "focused" });
    this.log.push({ kind: "focused" });
    return this.focusedNow();
  }

  private focusedNow(): AxFocused | null {
    if (this.o.focused !== undefined) return this.o.focused;
    const base = typeof this.o.tree === "function" ? this.o.tree({}) : (this.o.tree ?? DEFAULT_TREE);
    const find = (n: AxNode): AxNode | undefined => (n.focused ? n : (n.children ?? []).map(find).find((f) => f !== undefined));
    const f = find(base);
    return f ? { role: f.role, secure: /secure|password/i.test(f.role), ...(f.name ? { name: f.name } : {}) } : null;
  }

  async desk(action: DeskOp, o: { app?: string; place?: DeskPlace } = {}): Promise<DeskDone> {
    if (this.o.viewOnly) throw new AxError("UNSUPPORTED", "view only: nothing is changed (SPACE_LIVEDESK_VIEW_ONLY)");
    if (!this.deskActions.includes(action)) throw new AxError("UNSUPPORTED", `${action} is not something this machine's desktop helper can do`);
    this.axCheck({ op: "desk", action, ...(o.app ? { app: o.app } : {}) }, false);
    this.log.push({ kind: "desk", action, ...(o.app ? { app: o.app } : {}), ...(o.place ? { place: o.place } : {}) });
    if (action === "show_desktop") {
      const hide = this.apps.filter((a) => a.open && !a.hidden && a.app !== "Finder");
      for (const a of hide) a.hidden = true;
      this.frontmost = { app: "Finder", bundle: "com.apple.finder", pid: 1 };
      return { changed: hide.length > 0, hidden: hide.map((a) => a.app) };
    }
    const want = (o.app ?? this.frontmost.app).trim().toLowerCase();
    const a = this.apps.find((x) => x.app.toLowerCase() === want || x.bundle?.toLowerCase() === want);
    if (!a) throw new AxError("NOT_FOUND", `no running app named ${o.app ?? this.frontmost.app}`);
    const done = (changed: boolean): DeskDone => ({ app: a.app, ...(a.bundle ? { bundle: a.bundle } : {}), pid: a.pid, changed });
    switch (action) {
      case "activate": {
        const changed = this.frontmost.pid !== a.pid || !!a.hidden || !a.open;
        a.open = true;
        a.hidden = false;
        this.frontmost = { app: a.app, ...(a.bundle ? { bundle: a.bundle } : {}), ...(a.window ? { window: a.window } : {}), pid: a.pid };
        return done(changed);
      }
      case "hide":
      case "unhide": {
        const changed = !!a.hidden !== (action === "hide");
        a.hidden = action === "hide";
        return done(changed);
      }
      case "minimize":
      case "unminimize": {
        const changed = !!a.minimized !== (action === "minimize");
        a.minimized = action === "minimize";
        return done(changed);
      }
      case "quit":
        a.open = false;
        return done(true);
      default:
        return done(true);
    }
  }

  close(): void {
    this.end("closed");
  }

  private alive(): void {
    if (this.closed) throw new Error(`the desk host has ended: ${this.closeReason}`);
  }

  /** `needsAx`: false for what needs no Accessibility grant (`front`, `open`, `at`), as on the real helper. */
  private axCheck(call: FakeAxCall, needsAx = true): void {
    if (this.closed) throw new AxError("FAILED", `the desk host has ended: ${this.closeReason}`);
    if (needsAx && !this.ax) throw new AxError("UNSUPPORTED", "the accessibility tree cannot be read on this machine");
    const code = typeof this.o.axError === "function" ? this.o.axError(call) : this.o.axError;
    if (code) throw new AxError(code, `fake ${code}`);
  }
}
