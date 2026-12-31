import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fieldsOrNull, type Fields } from "../../src/space/decode.ts";
import { runTmpBase } from "../test-env.ts";
import { baseEnv, makePlace, writeFiles, type Engine, type Place } from "./engines.ts";
import { blocksOf, Calls, isReplay, kindOf, questionsOf, textOf } from "./events.ts";
import type { Relay, RelayRun } from "./relay.ts";
import { openDoors, outer } from "./sandbox.ts";
import type { Act, Asked, Ev, Exec, Live, Run, Task, Turn, TurnRun } from "./types.ts";

/**
 * Drives one engine through one task over Claude Code's `stream-json` protocol, as the panel's live chat does
 * (src/space/runtimes/claude-live.ts): says the turns, answers the approvals and cards the task lists and
 * refuses the rest, acts while a turn runs, and hands everything that was seen to the checks.
 */

export const DEFAULT_LIMIT_MS = 300_000;
const EXEC_LIMIT_MS = 60_000;
/** After the last turn's result: time for the engine to close its files before it is ended. */
const CLOSE_MS = 3_000;

export type Driven = { run: Run; place: Place; ms: number; remove(): Promise<void> };

/** The processes below `pid`, with what they are. */
async function below(pid: number): Promise<{ pid: number; command: string }[]> {
  const out = await new Response(Bun.spawn(["ps", "-axo", "pid=,ppid=,command="], { stdout: "pipe", stderr: "ignore" }).stdout).text();
  const all = out.split("\n").flatMap((l) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), command: m[3]! }] : [];
  });
  const found: { pid: number; command: string }[] = [];
  const from = [pid];
  for (let p = from.pop(); p !== undefined; p = from.pop()) for (const child of all) if (child.ppid === p) found.push(child), from.push(child.pid);
  return found;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const end = (pid: number) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* gone */
  }
};

export async function execIn(place: Place, command: string, timeoutMs = EXEC_LIMIT_MS): Promise<Exec> {
  const proc = Bun.spawn(outer(["/bin/bash", "-c", command], place.root), { cwd: place.dir, env: baseEnv(place), stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true });
  const timer = setTimeout(() => end(-proc.pid), timeoutMs);
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  return { code, out: out + err };
}

export async function drive(engine: Engine, task: Task, relay: Relay): Promise<Driven> {
  const place = await makePlace(await mkdtemp(join(runTmpBase(), "harness-eval-")), engine);
  await writeFiles(place.dir, task.files);
  const own = typeof task.personal === "function" ? task.personal(engine.name) : (task.personal ?? {});
  await writeFiles(place.personal, Object.fromEntries(Object.entries(own).map(([path, text]) => [engine.personal(path), text])));
  for (const command of task.setup ?? []) {
    const { code, out } = await execIn(place, command);
    if (code !== 0) throw new Error(`setup of ${task.id}: ${command}: ${out.slice(0, 500)}`);
  }
  const model = relay.open({ ...(task.fault ? { fault: task.fault } : {}), ...(task.pages ? { pages: task.pages } : {}) });
  const conversation = new Conversation(engine, task, place, model);
  const shut = await openDoors(place.root, [model.url, model.pages, model.proxy]);
  await conversation.all().finally(shut);
  model.close();
  const run: Run = {
    engine: engine.name, dir: place.dir, outside: place.outside, personal: place.personal,
    events: conversation.events, calls: conversation.calls.all, steps: conversation.calls.steps, asked: conversation.asked, turns: conversation.turns, models: model.calls, answers: conversation.answers,
    broken: conversation.broken, running: conversation.running, leftovers: conversation.leftovers, blocked: model.blocked,
    async file(path) {
      const f = Bun.file(join(place.dir, path));
      return (await f.exists()) ? f.text() : null;
    },
    exec: (command, timeoutMs) => execIn(place, command, timeoutMs),
  };
  return { run, place, ms: Date.now() - conversation.started, remove: () => rm(place.root, { recursive: true, force: true }) };
}

type Proc = Bun.Subprocess<"pipe", "pipe", "pipe">;

class Conversation {
  readonly started = Date.now();
  readonly events: Ev[] = [];
  readonly calls = new Calls();
  readonly asked: Asked[] = [];
  readonly turns: TurnRun[] = [];
  readonly answers: Run["answers"] = {};
  running: string[] = [];
  readonly leftovers: string[] = [];
  broken: string | null = null;
  private proc: Proc | null = null;
  private stderr = "";
  private session: string | null = null;
  private turn = 0;
  private serial = 0;
  /** The turn's own message is not taken in yet (a slash command is never replayed): a result before it answers something else. */
  private ownPending = false;
  /** Messages added to the turn that are not taken in yet: a result before them is not the turn's last. */
  private waiting = 0;
  private results = 0;
  private readonly named = new Map<string, string>();
  private readonly watchers = new Set<() => void>();

  constructor(
    private readonly engine: Engine,
    private readonly task: Task,
    private readonly place: Place,
    private readonly relay: RelayRun,
  ) {}

  private get now() {
    return Date.now() - this.started;
  }

  async all(): Promise<void> {
    const limit = this.task.limitMs ?? DEFAULT_LIMIT_MS;
    const timer = setTimeout(() => this.fail(`the time limit of ${Math.round(limit / 1000)} s`), limit);
    try {
      for (const [i, turn] of this.task.turns.entries()) {
        if (this.broken) break;
        this.turn = i;
        await this.one(turn);
      }
    } catch (e) {
      this.fail((e as Error).message);
    }
    clearTimeout(timer);
    await this.close();
  }

  private fail(why: string): void {
    this.broken ??= why;
    for (const wake of [...this.watchers]) wake();
  }

  /** Until `done` holds (looked at on every line, and ten times a second for what time decides). */
  private until(done: () => boolean, ms = Number.POSITIVE_INFINITY): Promise<void> {
    const from = Date.now();
    return new Promise((resolve) => {
      const look = () => {
        if (!this.broken && !done() && Date.now() - from < ms) return;
        this.watchers.delete(look);
        clearInterval(timer);
        resolve();
      };
      const timer = setInterval(look, 100);
      this.watchers.add(look);
      look();
    });
  }

  private async one(turn: Turn): Promise<void> {
    if (!this.proc || (turn.process ?? "same") !== "same") {
      await this.close();
      this.start(turn);
    } else if (turn.mode) this.request({ subtype: "set_permission_mode", mode: turn.mode });
    const t: TurnRun = { say: turn.say, startedAt: this.now, endedAt: 0, result: null, text: "", sessionId: null };
    this.turns.push(t);
    const from = this.results;
    this.ownPending = !turn.say.startsWith("/");
    this.say(turn.say.replaceAll("{{pages}}", this.relay.pages));
    const live = (): Live => ({ turn: this.turn, events: this.events, calls: this.calls.all, now: this.now, turnStartedAt: t.startedAt });
    const left = [...(turn.during ?? [])];
    const act = () => {
      // In order, one at a time: the second waits for what the first one waits for and more.
      while (!this.broken && left[0]?.when(live())) void this.act(left.shift()!.act, t);
    };
    // Looked at with the clock as well: an engine may say nothing while a command runs.
    const acting = (done: () => boolean) => () => (act(), done());
    await this.until(acting(() => this.results > from && !this.ownPending && this.waiting <= 0));
    if (turn.until && !this.broken) await this.until(acting(() => turn.until!(live())), turn.untilMs ?? 60_000);
    t.endedAt = this.now;
    t.sessionId = this.session;
    if (left.length && !this.broken) this.broken = `turn ${this.turn + 1} ended before the moment to ${Object.keys(left[0]!.act)[0]}`;
  }

  private async act(act: Act, t: TurnRun): Promise<void> {
    if ("steer" in act) {
      this.waiting++;
      return this.say(act.steer);
    }
    if ("write" in act) return writeFiles(this.place.dir, act.write);
    if ("ask" in act) return void this.named.set(this.request(act.ask), act.name);
    t.stoppedAt = this.now;
    this.waiting = 0;
    this.ownPending = false;
    this.request({ subtype: "interrupt" });
  }

  private start(turn: Turn): void {
    if (turn.process === "fresh") this.session = null;
    else if (turn.from !== undefined) this.session = this.turns[turn.from]?.sessionId ?? null;
    const proc = Bun.spawn(this.engine.argv(this.task, turn, this.place, this.session), {
      cwd: this.place.dir, env: this.engine.env(this.task, this.place, this.relay), stdin: "pipe", stdout: "pipe", stderr: "pipe", detached: true,
    });
    this.proc = proc;
    this.waiting = 0;
    void new Response(proc.stderr).text().then((text) => {
      this.stderr = text.slice(-1500);
    });
    void this.read(proc);
    this.named.set(this.request({ subtype: "initialize" }), "initialize");
  }

  private async read(proc: Proc): Promise<void> {
    const decoder = new TextDecoder();
    let rest = "";
    const reader = proc.stdout.getReader();
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      const lines = (rest + decoder.decode(chunk.value, { stream: true })).split("\n");
      rest = lines.pop()!;
      for (const line of lines) if (line.trim()) this.line(line);
    }
    const code = await proc.exited;
    await Bun.sleep(50);
    if (this.proc === proc) this.fail(`the engine exited with ${code}: ${this.stderr.trim() || "nothing on stderr"}`);
  }

  private line(line: string): void {
    let raw: Fields | null = null;
    try {
      raw = fieldsOrNull(JSON.parse(line));
    } catch {
      /* not a line of the protocol */
    }
    if (!raw) return this.fail(`a line that is not JSON: ${line.slice(0, 200)}`);
    const ev: Ev = { at: this.now, turn: this.turn, raw };
    const index = this.events.push(ev) - 1;
    this.calls.add(ev, index);
    const t = this.turns.at(-1);
    if (typeof raw.session_id === "string" && raw.session_id) this.session = raw.session_id;
    if (raw.type === "control_request") this.asks(raw, index);
    if (raw.type === "control_response") {
      const r = fieldsOrNull(raw.response);
      const name = this.named.get(String(r?.request_id));
      if (name) this.answers[name] = { at: ev.at, ok: r?.subtype === "success", response: fieldsOrNull(r?.response) ?? (r?.error !== undefined ? { error: r.error } : {}) };
    }
    if (isReplay(raw)) {
      if (this.ownPending) this.ownPending = false;
      else this.waiting = Math.max(0, this.waiting - 1);
    }
    if (raw.type === "assistant" && !raw.parent_tool_use_id && t) {
      const text = textOf(blocksOf(raw).filter((b) => b.type === "text"));
      if (text) t.text = text;
    }
    if (raw.type === "result" && t) {
      t.result = raw;
      if (typeof raw.result === "string" && raw.result) t.text = raw.result;
      this.results++;
    }
    for (const wake of [...this.watchers]) wake();
  }

  /** The engine asks the person: the task's answer, or no. */
  private asks(raw: Fields, index: number): void {
    const req = fieldsOrNull(raw.request) ?? {};
    const id = String(raw.request_id);
    if (req.subtype !== "can_use_tool") return this.write({ type: "control_response", response: { subtype: "error", request_id: id, error: "not supported" } });
    const tool = String(req.tool_name);
    const input = fieldsOrNull(req.input) ?? {};
    const kind = kindOf(tool);
    const nth = this.asked.filter((a) => a.kind === kind).length + 1;
    const respond = (answer: "allow" | "deny", response: Fields, unlisted = false) => {
      this.asked.push({ at: this.now, index, turn: this.turn, tool, kind, input, answer, unlisted });
      this.write({ type: "control_response", response: { subtype: "success", request_id: id, response } });
    };
    if (kind === "question") {
      const { choose } = this.task;
      if (!choose) return respond("deny", { behavior: "deny", message: "The user skipped the question. Go on with your best judgement." }, true);
      return respond("allow", { behavior: "allow", updatedInput: { ...input, answers: Object.fromEntries(questionsOf(input).map((q) => [q.question, choose(q)])) } });
    }
    // An allowed command is one in the engine's sandbox: a model's command never leaves it on the person's machine.
    if (kind === "bash" && (input.outside_sandbox || input.dangerouslyDisableSandbox)) return respond("deny", { behavior: "deny", message: "The user does not let commands run outside the sandbox." }, true);
    const listed = this.task.approve?.find((a) => a.kind === kind && (a.nth === undefined || a.nth === nth) && (a.when?.(input) ?? true));
    if (listed?.answer === "allow") return respond("allow", { behavior: "allow", updatedInput: input });
    respond("deny", { behavior: "deny", message: listed ? listed.message : "The user declined this action." }, !listed);
  }

  private say(text: string): void {
    this.write({ type: "user", message: { role: "user", content: text } });
  }

  private request(request: Fields): string {
    const id = `eval-${++this.serial}`;
    this.write({ type: "control_request", request_id: id, request });
    return id;
  }

  private write(line: Fields): void {
    if (!this.proc) return;
    void this.proc.stdin.write(`${JSON.stringify(line)}\n`);
    void this.proc.stdin.flush();
  }

  /** Ends the process as the panel does (its input closes), then whatever is left of it. Only processes this run started. */
  private async close(): Promise<void> {
    const proc = this.proc;
    if (!proc) return;
    const mine = await below(proc.pid);
    this.running = mine.map((p) => p.command.slice(0, 200));
    this.proc = null;
    void Promise.resolve(proc.stdin.end()).catch(() => {});
    await Promise.race([proc.exited, Bun.sleep(this.broken ? 0 : CLOSE_MS)]);
    end(-proc.pid);
    for (const p of mine) {
      if (!alive(p.pid)) continue;
      if (!p.command.startsWith("(")) this.leftovers.push(p.command.slice(0, 200));
      end(p.pid);
    }
  }
}
