import { StdinBuffer, type Terminal } from "@earendil-works/pi-tui";
import { Terminal as Screen } from "@xterm/xterm";
import type { ChatStep } from "../../../space/agents/steps.ts";
import type { CodeSession, CodeTurn, CodeView, Decision, ModelOption } from "../types.ts";

/** A terminal without a window for the tests of the terminal chat: xterm.js reads what is drawn, as a real one would. */
export class FakeTerminal implements Terminal {
  readonly kittyProtocolActive = false;
  /** What the program asked of the terminal and has to take back. */
  started = false;
  cursor = true;
  written = "";
  private screen: Screen;
  private onInput: (data: string) => void = () => {};
  private onResize: () => void = () => {};
  private readonly keys = new StdinBuffer({ escapeTimeout: 1 });

  constructor(public columns = 80, public rows = 24) {
    this.screen = new Screen({ cols: columns, rows, scrollback: 5000, allowProposedApi: true });
    this.keys.on("data", (key) => this.onInput(key));
    this.keys.on("paste", (text) => this.onInput(`\x1b[200~${text}\x1b[201~`));
  }

  start(onInput: (data: string) => void, onResize: () => void): void {
    [this.started, this.onInput, this.onResize] = [true, onInput, onResize];
  }
  stop(): void {
    this.started = false;
  }
  drainInput(): Promise<void> {
    return Promise.resolve();
  }
  write(data: string): void {
    this.written += data;
    this.screen.write(data);
  }
  moveBy(lines: number): void {
    if (lines) this.write(lines > 0 ? `\x1b[${lines}B` : `\x1b[${-lines}A`);
  }
  hideCursor(): void {
    this.cursor = false;
  }
  showCursor(): void {
    this.cursor = true;
  }
  clearLine(): void {
    this.write("\x1b[K");
  }
  clearFromCursor(): void {
    this.write("\x1b[J");
  }
  clearScreen(): void {
    this.write("\x1b[2J\x1b[H");
  }
  setTitle(): void {}
  setProgress(): void {}
  setProgramStatus(): void {}

  /** Keys as the terminal sends them: `"hi\r"`, `"\x1b"`, `"\x1b[Z"`. */
  press(data: string): void {
    this.keys.process(data);
  }
  resize(columns: number, rows = this.rows): void {
    [this.columns, this.rows] = [columns, rows];
    this.screen.resize(columns, rows);
    this.onResize();
  }
  /** Every line drawn, scrolled away or not, without the blanks at its end. */
  async lines(): Promise<string[]> {
    await new Promise<void>((done) => this.screen.write("", done));
    const buffer = this.screen.buffer.active;
    return Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i)?.translateToString(true) ?? "");
  }
  async text(): Promise<string> {
    return (await this.lines()).join("\n").trimEnd();
  }
  /** The screen once it satisfies `ready`; fails with what it shows instead. */
  async until(ready: string | RegExp | ((text: string) => boolean)): Promise<string> {
    const met = typeof ready === "string" ? (s: string) => s.includes(ready) : ready instanceof RegExp ? (s: string) => ready.test(s) : ready;
    const end = Date.now() + 3000;
    for (;;) {
      const text = await this.text();
      if (met(text)) return text;
      if (Date.now() > end) throw new Error(`the screen never showed ${ready}:\n${text}`);
      await Bun.sleep(5);
    }
  }
}

export const step = (s: Partial<ChatStep> & Pick<ChatStep, "kind">): ChatStep => ({ id: `${s.kind}:${s.name ?? ""}:${s.text ?? ""}`, name: "", text: "", output: "", state: "completed", ...s });
export const turn = (id: string, person: string | null, steps: ChatStep[] = [], more: Partial<CodeTurn> = {}): CodeTurn => ({ id, person, steps, end: "done", ...more });

/** A conversation that does what the test says and keeps what the screen asked of it. */
export class ScriptedSession implements CodeSession {
  readonly sent: string[] = [];
  readonly answers: { step: string; decision: Decision }[] = [];
  readonly changes: Parameters<CodeSession["set"]>[0][] = [];
  readonly compacted: (string | undefined)[] = [];
  stops = 0;
  closed = false;
  /** What the next calls fail with. */
  fails: string | null = null;
  options: ModelOption[] = [];
  paths: string[] = [];
  private current: CodeView;
  private readonly listeners = new Set<() => void>();

  constructor(view: Partial<CodeView> = {}) {
    this.current = {
      place: { machine: null, path: "/work/shop", project: "shop" }, session: 7, title: "", model: null, modelLabel: "claude/opus", permission: "ask", effort: null,
      turns: [], unread: [], queued: [], running: false, activity: null, connection: "ok", ...view,
    };
  }

  view = (): CodeView => this.current;
  subscribe(changed: () => void): () => void {
    this.listeners.add(changed);
    return () => this.listeners.delete(changed);
  }
  /** The view changes, as after an event of the Space. */
  show(change: Partial<CodeView>): void {
    this.current = { ...this.current, ...change };
    for (const changed of this.listeners) changed();
  }
  /** One running turn with these steps. */
  run(steps: ChatStep[], person = "go on"): void {
    this.show({ running: true, turns: [turn("t1", person, steps, { end: "running", startedAt: Date.now() })] });
  }

  private async asked(): Promise<void> {
    await Bun.sleep(1);
    if (this.fails) throw new Error(this.fails);
  }
  async send(message: string): Promise<void> {
    await this.asked();
    this.sent.push(message);
  }
  async answer(id: string, decision: Decision): Promise<void> {
    await this.asked();
    this.answers.push({ step: id, decision });
  }
  async stop(): Promise<string[]> {
    await this.asked();
    this.stops++;
    const { unread, queued, turns } = this.current;
    this.show({ running: false, unread: [], queued: [], turns: turns.map((t) => (t.end === "running" ? { ...t, end: "stopped" } : t)) });
    return [...unread, ...queued];
  }
  async compact(keep?: string): Promise<void> {
    await this.asked();
    this.compacted.push(keep);
  }
  async models(): Promise<ModelOption[]> {
    await this.asked();
    return this.options;
  }
  async set(change: Parameters<CodeSession["set"]>[0]): Promise<void> {
    await this.asked();
    this.changes.push(change);
    this.show(change);
  }
  files(query: string): Promise<string[]> {
    return Promise.resolve(this.paths.filter((p) => p.includes(query)));
  }
  settled(): Promise<CodeTurn | null> {
    return Promise.resolve(this.current.turns.at(-1) ?? null);
  }
  close(): void {
    this.closed = true;
  }
}

/** Handlers of whoever else runs in this process: not ours to call. */
const EVENTS = ["SIGINT", "SIGTERM", "uncaughtException", "unhandledRejection"] as const;
const others = new Set<unknown>(EVENTS.flatMap((event) => process.listeners(event as "SIGINT")));
/** A signal or an uncaught error, as the open screens hear it. */
export const raise = (event: (typeof EVENTS)[number], error?: Error): void => {
  for (const heard of process.listeners(event as "SIGINT") as unknown as ((error?: Error) => void)[]) if (!others.has(heard)) heard(error);
};

export const ESC = "\x1b";
export const UP = "\x1b[A";
export const DOWN = "\x1b[B";
export const SHIFT_TAB = "\x1b[Z";
export const CTRL_C = "\x03";
/** A box-drawing rule marks the editor: it is there exactly when no prompt or list stands in its place. */
export const editorShown = (text: string): boolean => /^─{10,}$/m.test(text);
/** What stands between the editor's two rules. */
export const draft = (text: string): string => /─{10,}\n([\s\S]*?)\n─{10,}/.exec(text)?.[1]?.split("\n").map((l) => l.trimEnd()).join("\n") ?? "";
