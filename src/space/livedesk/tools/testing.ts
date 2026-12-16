/** A fake `DeskHost` and `ToolContext` for the tools' tests (not the shared fake_host.ts). */
import { AxError, type ActionEvent, type AxAction, type AxActed, type AxFocused, type AxFound, type AxPressed, type Clicked, type ClickRoad, type RoadInput, type AxSnapshot, type AxSnapshotOptions, DESK_ACTIONS, type DeskDone, type DeskHost, type DeskOp, type DeskPlace, type DeskInput, type Effect, type FrontApp, type InputMode, type NoteEvent, type OpenedApp, type ToolContext, type WindowAt } from "../types.ts";

export class FakeHost implements DeskHost {
  width = 1000;
  height = 800;
  input = true;
  ax = true;
  /** Off by default: the tests of the foreground path run on a host without background input. */
  targetedInput = false;
  sent: DeskInput[] = [];
  front: FrontApp = { app: "TextEdit", bundle: "com.apple.TextEdit", pid: 300 };
  /** The apps `openApp` finds, by name or bundle id. */
  apps: OpenedApp[] = [
    { app: "TextEdit", bundle: "com.apple.TextEdit", pid: 300, window: "Untitled", launched: false, windows: 1 },
    { app: "Chrome", bundle: "com.google.Chrome", pid: 400, launched: false, windows: 1 },
    { app: "1Password", bundle: "com.1password.1password", pid: 500, launched: false, windows: 1 },
  ];
  opened: string[] = [];
  /** What `windowAt` answers, by point (fractions); default TextEdit's window everywhere. */
  windowAtFn: (x: number, y: number) => WindowAt | null = () => ({ window: 3000, pid: 300, app: "TextEdit" });
  windowAtCalls: { x: number; y: number }[] = [];
  focusedInCalls: number[] = [];
  frontFails = false;
  snap: AxSnapshot | ((o?: AxSnapshotOptions) => AxSnapshot) = { id: "s1", app: "TextEdit", complete: true, refCount: 0, tree: { role: "AXWindow" } };
  snapCalls: AxSnapshotOptions[] = [];
  acts: { ref: string; action: AxAction; value?: string }[] = [];
  actError: Error | null = null;
  /** What `axAct` answers (a helper's read-back after setValue); nothing by default. */
  acted: AxActed | undefined;
  /** What `axFocused` answers, or the error it throws. */
  focused: AxFocused | null | Error = null;
  focusedCalls = 0;
  /** The system-level actions offered, and the calls made (`desk`). */
  deskActions: readonly DeskOp[] = DESK_ACTIONS;
  deskCalls: { action: DeskOp; app?: string; place?: DeskPlace }[] = [];
  /** What `desk` answers, or the error it throws; default: the named app (or the one in front), changed. */
  deskResult: ((action: DeskOp, o: { app?: string; place?: DeskPlace }) => DeskDone) | Error | null = null;
  /** What `axPressAt` answers, or the error it throws; default NOT_FOUND (nothing pressable: the click goes by pid). */
  press: AxPressed | Error | ((pid: number, x: number, y: number) => AxPressed) = new AxError("NOT_FOUND", "nothing there can be pressed by accessibility: the point is on group");
  pressCalls: { pid: number; x: number; y: number }[] = [];
  /** What `axFindNamed` answers, or the error it throws; default NOT_FOUND (the click goes to the point given). */
  found: AxFound | Error | ((pid: number, x: number, y: number, name: string) => AxFound) = new AxError("NOT_FOUND", "no element of that name near there; the point is on group");
  findCalls: { pid: number; x: number; y: number; name: string }[] = [];
  /** What `inputBy` answers for each road, or the error it throws (or a function of the input); default the rung itself. */
  clicked: Partial<Record<ClickRoad, Clicked | Error | ((i: RoadInput) => Clicked | Error)>> = {};
  /** Each `inputBy`: a plain left click as its point; anything else with its `input` too. */
  clickCalls: { road: ClickRoad; pid: number; x?: number; y?: number; input?: RoadInput }[] = [];
  /** Called after each `send`, e.g. to abort mid-run. */
  onSend?: (i: DeskInput, n: number) => void;

  onFrame() {}
  onUserInput() {}
  async screenshot() {
    return { jpeg: new Uint8Array(), width: this.width, height: this.height };
  }
  send(i: DeskInput) {
    this.sent.push(i);
    this.onSend?.(i, this.sent.length);
  }
  async frontmostApp() {
    if (this.frontFails) throw new Error("helper gone");
    return this.front;
  }
  async openApp(name: string) {
    this.opened.push(name);
    const a = this.apps.find((x) => x.app.toLowerCase() === name.toLowerCase() || x.bundle?.toLowerCase() === name.toLowerCase());
    if (!a) throw new AxError("NOT_FOUND", `no app named ${name}`);
    return a;
  }
  async windowAt(x: number, y: number) {
    this.windowAtCalls.push({ x, y });
    return this.windowAtFn(x, y);
  }
  async axFocusedIn(pid: number) {
    this.focusedInCalls.push(pid);
    if (this.focused instanceof Error) throw this.focused;
    return this.focused;
  }
  async axFindNamed(pid: number, x: number, y: number, name: string) {
    this.findCalls.push({ pid, x, y, name });
    if (this.found instanceof Error) throw this.found;
    return typeof this.found === "function" ? this.found(pid, x, y, name) : this.found;
  }
  async inputBy(road: ClickRoad, pid: number, input: RoadInput): Promise<Clicked> {
    const plain = input.kind === "click" && (input.button ?? "left") === "left" && (input.count ?? 1) === 1;
    this.clickCalls.push(plain ? { road, pid, x: input.x, y: input.y } : { road, pid, ...("x" in input ? { x: input.x, y: input.y } : {}), input });
    const got = this.clicked[road];
    const c = typeof got === "function" ? got(input) : got;
    if (c instanceof Error) throw c;
    return c ?? { rung: road };
  }
  async axPressAt(pid: number, x: number, y: number) {
    this.pressCalls.push({ pid, x, y });
    if (this.press instanceof Error) throw this.press;
    return typeof this.press === "function" ? this.press(pid, x, y) : this.press;
  }
  async axSnapshot(o?: AxSnapshotOptions) {
    this.snapCalls.push(o ?? {});
    return typeof this.snap === "function" ? this.snap(o) : this.snap;
  }
  async axAct(ref: string, action: AxAction, value?: string) {
    if (this.actError) throw this.actError;
    this.acts.push({ ref, action, ...(value !== undefined ? { value } : {}) });
    return this.acted;
  }
  async axFocused() {
    this.focusedCalls++;
    if (this.focused instanceof Error) throw this.focused;
    return this.focused;
  }
  async desk(action: DeskOp, o: { app?: string; place?: DeskPlace } = {}) {
    this.deskCalls.push({ action, ...(o.app ? { app: o.app } : {}), ...(o.place ? { place: o.place } : {}) });
    if (this.deskResult instanceof Error) throw this.deskResult;
    if (this.deskResult) return this.deskResult(action, o);
    if (action === "show_desktop") return { changed: true, hidden: ["TextEdit", "Chrome"] };
    const a = this.apps.find((x) => x.app.toLowerCase() === (o.app ?? this.front.app).toLowerCase() || x.bundle?.toLowerCase() === o.app?.toLowerCase());
    if (!a) throw new AxError("NOT_FOUND", `no running app named ${o.app}`);
    return { app: a.app, ...(a.bundle ? { bundle: a.bundle } : {}), pid: a.pid, changed: true };
  }
  close() {}
}

export class FakeCtx implements ToolContext {
  controller = new AbortController();
  signal = this.controller.signal;
  shown: Omit<ActionEvent, "type" | "id">[] = [];
  notes: Omit<NoteEvent, "type">[] = [];
  cleared = 0;
  screenshots = 0;
  logs: string[] = [];
  answer = true;
  questions: string[] = [];
  modes: InputMode[] = [];
  effects: Effect[] = [];
  /** The person's request the run belongs to (`ToolContext.request`): set it to start a new one. */
  request?: number;
  constructor(public host: FakeHost = new FakeHost()) {}
  show(a: Omit<ActionEvent, "type" | "id">) {
    this.shown.push(a);
  }
  note(n: Omit<NoteEvent, "type">) {
    this.notes.push(n);
  }
  clearNotes() {
    this.cleared++;
  }
  async confirm(q: string) {
    this.questions.push(q);
    return this.answer;
  }
  wantScreenshot() {
    this.screenshots++;
  }
  log(line: string) {
    this.logs.push(line);
  }
  inputMode(mode: InputMode) {
    this.modes.push(mode);
  }
  effect(e: Effect) {
    this.effects.push(e);
  }
}
