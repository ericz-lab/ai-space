import type { ChatStep } from "../../space/agents/steps.ts";
import type { CodeDeps } from "../code.ts";
import { runCli, type TestRun } from "../testing.ts";
import type { Io } from "../types.ts";
import type { CodeSession, CodeSpace, CodeTurn, CodeView, Decision, OpenOptions, Place, Resumable } from "./types.ts";

/**
 * Test helper: `space code` and `space -p` with a Space and a screen that only play a script. A
 * `FakeSession` is a conversation whose turns the test writes; `FakeSpace` records what was opened.
 */

export const step = (over: Partial<ChatStep> = {}): ChatStep => ({ id: "text:1", kind: "text", name: "", text: "", output: "", state: "running", ...over });

/** What a message does: it writes the turn that `turn()` holds, `tick`ing after each change. */
export type Play = (s: FakeSession) => Promise<void> | void;

export class FakeSession implements CodeSession {
  private state: CodeView;
  private readonly listeners = new Set<() => void>();
  private ended: Promise<CodeTurn | null> = Promise.resolve(null);
  private over: ((turn: CodeTurn | null) => void) | undefined;
  readonly log: string[] = [];
  /** Answers to approvals fail this often first. */
  refusals = 0;
  onAnswer: ((id: string, d: Decision) => void) | undefined;

  constructor(place: Place, session: number | null, private readonly play: Play = () => this.end("done"), turns: CodeTurn[] = []) {
    this.state = { place, session, title: session === null ? "" : "Older", model: null, modelLabel: "Default", permission: "ask", effort: null, turns, unread: [], queued: [], running: turns.at(-1)?.end === "running", activity: null, connection: "ok" };
  }
  view(): CodeView {
    return this.state;
  }
  update(change: Partial<CodeView>): void {
    this.state = { ...this.state, ...change };
    for (const l of this.listeners) l();
  }
  /** Add steps to the last turn, or replace those with their ids. */
  steps(...steps: ChatStep[]): void {
    const last = this.state.turns.at(-1)!;
    const kept = last.steps.map((s) => steps.find((n) => n.id === s.id) ?? s);
    this.update({ turns: [...this.state.turns.slice(0, -1), { ...last, steps: [...kept, ...steps.filter((n) => !last.steps.some((s) => s.id === n.id))] }] });
  }
  end(end: CodeTurn["end"], error?: string): void {
    const last = { ...this.state.turns.at(-1)!, end, ...(error ? { error } : {}) };
    this.update({ turns: [...this.state.turns.slice(0, -1), last], running: false });
    this.over?.(last);
  }
  subscribe(changed: () => void): () => void {
    this.listeners.add(changed);
    return () => void this.listeners.delete(changed);
  }
  async send(message: string): Promise<void> {
    this.log.push(`send ${message}`);
    this.ended = new Promise((resolve) => (this.over = resolve));
    if (!this.state.running) {
      this.update({ session: this.state.session ?? 12, title: this.state.title || "New one", running: true, turns: [...this.state.turns, { id: `t${this.state.turns.length + 1}`, person: message, steps: [], end: "running" }] });
    }
    // After the Space has it, as a turn does.
    setTimeout(() => void this.play(this));
  }
  async answer(stepId: string, answer: Decision): Promise<void> {
    this.log.push(`answer ${stepId} ${answer.decision}`);
    if (this.refusals-- > 0) throw new Error("the Space did not answer");
    this.onAnswer?.(stepId, answer);
  }
  async stop(): Promise<string[]> {
    this.log.push("stop");
    if (this.state.running) this.end("stopped");
    return [];
  }
  async compact(): Promise<void> {}
  async models(): Promise<[]> {
    return [];
  }
  async set(): Promise<void> {}
  async files(): Promise<string[]> {
    return [];
  }
  settled(): Promise<CodeTurn | null> {
    return this.ended;
  }
  close(): void {
    this.log.push("close");
  }
}

export const resumable = (over: Partial<Resumable> = {}): Resumable => ({ id: "0b9e4c1a-1111-4222-8333-444455556666", machine: null, session: 7, sid: null, title: "Fix the cart", state: "idle", lastActiveAt: Date.now() - 180_000, ...over });

export class FakeSpace implements CodeSpace {
  readonly log: string[] = [];
  readonly sessions: FakeSession[] = [];
  known = [{ name: "david", online: true }, { name: "eric", online: false }];
  dirs = [{ id: 1, name: "shop", path: "/home/u/shop", missing: false }, { id: 2, name: "gone", path: "/home/u/gone", missing: true }];
  conversations: Resumable[] = [];
  startError: Error | undefined;

  constructor(private readonly play?: Play) {}
  async machines(): Promise<{ name: string; online: boolean }[]> {
    return this.known;
  }
  async projects(machine: string | null): Promise<FakeSpace["dirs"]> {
    this.log.push(`projects ${machine}`);
    return this.dirs;
  }
  async start(at: { machine: string | null; path: string }, options: OpenOptions = {}): Promise<CodeSession> {
    this.log.push(`start ${at.machine ?? "here"} ${at.path}${Object.keys(options).length ? ` ${JSON.stringify(options)}` : ""}`);
    if (this.startError) throw this.startError;
    return this.open({ ...at, project: "p" }, null, options);
  }
  async resumable(filter: { machine?: string | null; path?: string } = {}): Promise<Resumable[]> {
    this.log.push(`resumable ${JSON.stringify(filter)}`);
    return this.conversations.filter((c) => filter.machine === undefined || c.machine === filter.machine);
  }
  async resume(which: Resumable, options: OpenOptions = {}): Promise<CodeSession> {
    this.log.push(`resume ${which.machine ?? "here"} ${which.session}${Object.keys(options).length ? ` ${JSON.stringify(options)}` : ""}`);
    return this.open({ machine: which.machine, path: "/work", project: "p" }, which.session, options);
  }
  private open(place: Place, session: number | null, options: OpenOptions): FakeSession {
    const s = new FakeSession(place, session, this.play);
    s.update(options);
    this.sessions.push(s);
    return s;
  }
}

type Screen = Awaited<ReturnType<CodeDeps["ui"]>>;
export type Ran = TestRun & { screens: { session: CodeSession; opts: Parameters<Screen["runCodeScreen"]>[1] }[]; picks: { title: string; labels: string[] }[]; exits: number[]; press: (code: number) => void };

/**
 * `space <argv>` on `space`. `leaves`: how each screen in turn is left (default: closed, code 0);
 * `picks`: what is chosen in each picker (null: nothing).
 */
export async function runCode(
  argv: string[],
  space: FakeSpace,
  script: { io?: Partial<Io>; leaves?: Awaited<ReturnType<Screen["runCodeScreen"]>>[]; picks?: (number | null)[]; press?: (press: (code: number) => void) => void } = {},
): Promise<Ran> {
  const screens: Ran["screens"] = [];
  const picks: Ran["picks"] = [];
  const exits: number[] = [];
  let press = (_code: number) => {};
  const r = await runCli(argv, undefined, { cwd: process.cwd(), ...script.io }, {
    code: {
      space: async () => space,
      ui: async () => ({
        runCodeScreen: async (session, opts) => {
          screens.push({ session, opts });
          session.close();
          return script.leaves?.[screens.length - 1] ?? { code: 0 };
        },
        pickOne: async (items, opts) => {
          picks.push({ title: opts.title, labels: items.map((i) => [i.label, i.description].filter(Boolean).join(" | ")) });
          return script.picks?.[picks.length - 1] ?? null;
        },
      }),
      interrupts: (pressed) => {
        press = pressed;
        script.press?.(pressed);
        return () => void (press = () => {});
      },
      exit: (code) => void exits.push(code),
    },
  });
  return { ...r, screens, picks, exits, press: (code) => press(code) };
}

/** Both ends a terminal, as a person's shell. */
export const TERMINAL: Partial<Io> = { isTTY: true, stdoutTTY: true, stderrTTY: true };
