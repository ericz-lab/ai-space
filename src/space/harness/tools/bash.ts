import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { callsSpace, commandNetwork, isReadOnlyCommand } from "../command.ts";
import { allowedDir, setShellDir, shellDir } from "../files.ts";
import { MAX_OUTPUT_BYTES, OutputFile, plainText } from "../output.ts";
import { beginGroup, OWN_GROUP, signalGroup } from "../process-group.ts";
import { realTarget } from "../real-path.ts";
import { shellCall } from "../sandbox.ts";
import { spacePorts } from "../secrets.ts";
import type { Jobs, Tool, ToolContext, ToolOutcome } from "../types.ts";
import { defineTool, failed, lines } from "./define.ts";
import { stopSession } from "./sessions.ts";

const WINDOWS = process.platform === "win32";
const DEFAULT_MS = 120_000;
const MAX_MS = 600_000;
/** From asking a command to end until it is made to: a stop is to take less than a second. */
const GRACE_MS = 700;
/** How long KillShell waits for what a stopped agent hands over: a command that it runs may take GRACE_MS to end. */
const LEFT_MS = 1_200;

// ---------------------------------------------------------------- processes

/** The process groups of commands that may still have something running: a group outlives its shell (`server &`). */
const groups = new Set<number>();

function signal(pid: number, what: NodeJS.Signals | 0): boolean {
  const runs = signalGroup(pid, what);
  if (!runs) groups.delete(pid);
  return runs;
}

async function killGroup(pid: number): Promise<void> {
  signal(pid, "SIGTERM");
  for (const until = Date.now() + GRACE_MS; Date.now() < until; await Bun.sleep(20)) if (!signal(pid, 0)) return;
  signal(pid, "SIGKILL");
}

type Row = { pid: number; parent: number; group: number };

/** The machine's processes; none when it cannot say. */
async function processes(): Promise<Row[]> {
  if (WINDOWS) return [];
  let list = "";
  try {
    list = await new Response(Bun.spawn(["ps", "-axo", "pid=,ppid=,pgid="], { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 200 }).stdout).text();
  } catch {
    /* a machine without ps */
  }
  return list.split("\n").flatMap((line) => {
    const [pid, parent, group] = line.trim().split(/\s+/).map(Number);
    return pid && group ? [{ pid, parent: parent ?? 0, group }] : [];
  });
}

/** `roots` and all that they started, by their parents: a daemon that has cut itself off is not among them. */
function treeOf(roots: Iterable<number>, rows: Row[]): Set<number> {
  const tree = new Set(roots);
  // A set goes on with what is added while it is walked.
  for (const pid of tree) for (const row of rows) if (row.parent === pid) tree.add(row.pid);
  return tree;
}

/** The groups of their own that some of `tree` are in, as a browser is by its driver. */
const groupsOf = (tree: Set<number>, rows: Row[], shell: number) => new Set(rows.flatMap((row) => (tree.has(row.pid) && row.group !== shell ? [row.group] : [])));

/** Ends a command with all that it started. */
async function endAll(shell: number, rows?: Row[]): Promise<void> {
  const all = rows ?? (await processes());
  await Promise.all([shell, ...groupsOf(treeOf([shell], all), all, shell)].map(killGroup));
}

/**
 * What the shell says as it ends (`runCommand`): the first word of the command it was at, then its `jobs -l`, where
 * only what was started with & ends in one: `[1]+ 612 Running   bun x.ts &`, with a pipe's other programs in lines
 * below and perhaps `(wd: ~/x)` behind. Their processes; none where the shell was waiting for them (`a & b & wait`),
 * for then they are what took too long.
 */
export function startedBeside(said: string): number[] {
  const [at = "", ...lines] = said.split("\n");
  if (at === "wait") return [];
  const jobs: string[][] = [];
  for (const line of lines) {
    if (/^\[\d+\]/.test(line)) jobs.push([line]);
    else if (line.trim()) jobs.at(-1)?.push(line);
  }
  return jobs.filter((job) => /&(?:\s+\(wd: .*\))?$/.test(job.at(-1)!)).flatMap((job) => job.flatMap((line) => Number(/^(?:\[\d+\][-+]?)?\s+(\d+)\s/.exec(line)?.[1]) || []));
}

/** How long a shell that is told to end may take to say what it leaves behind. */
const LAST_WORDS_MS = 300;

/**
 * Ends a command that took too long, but not the server it started with & before that: the next command may need it.
 * Says whether something was left. Where that cannot be known (no `ps`, a shell that does not end or has a trap of the
 * command's own), all of it ends.
 */
async function endForeground(shell: number, jobsFile: string, exited: Promise<unknown>): Promise<boolean> {
  const rows = await processes();
  const tree = treeOf([shell], rows);
  // `(server &)`, or a script that started one and ended: no longer below the shell.
  const loose = rows.filter((row) => row.group === shell && !tree.has(row.pid)).map((row) => row.pid);
  const all = async () => (await endAll(shell, rows), false);
  if (!rows.length) return all();
  try {
    process.kill(shell, "SIGTERM");
  } catch {
    return all();
  }
  await Promise.race([exited, Bun.sleep(LAST_WORDS_MS)]);
  const said = await Bun.file(jobsFile).text().catch(() => "");
  const beside = startedBeside(said);
  // Without a whole line it said nothing.
  if (!said.includes("\n") || /^wait\n/.test(said) || !(beside.length + loose.length)) return all();
  let kept = treeOf([...beside, ...loose], rows);
  const others = groupsOf(new Set([...tree].filter((pid) => !kept.has(pid))), rows, shell);
  const end = async () => {
    let what: NodeJS.Signals = "SIGTERM";
    const asked = new Set<number>();
    for (const until = Date.now() + GRACE_MS; ; await Bun.sleep(20)) {
      const now = await processes();
      kept = treeOf(kept, now);
      const rest = now.filter((row) => row.group === shell && !kept.has(row.pid)).map((row) => row.pid);
      if (now.length && !rest.length) return true;
      const late = Date.now() >= until;
      if (late && !now.length) return false;
      if (late) what = "SIGKILL";
      for (const pid of rest) {
        if (asked.has(pid) && !late) continue;
        asked.add(pid);
        try {
          process.kill(pid, what);
        } catch {
          /* it has ended */
        }
      }
      if (late) return true;
    }
  };
  const [known] = await Promise.all([end(), ...[...others].map(killGroup)]);
  return known || all();
}

/** Ends everything commands left running, also what does not listen, before the conversation's process goes: afterwards nobody would. */
export async function endCommands(): Promise<void> {
  await Promise.all([...groups].map(killGroup));
  stopCommands();
}

/** Asks everything commands left running to end and removes their temporary directories. For the exit of the process, where nothing can be waited for; safe to call more than once. */
export function stopCommands(): void {
  for (const pid of [...groups]) signal(pid, "SIGTERM");
  for (const dir of temps.values()) rmSync(dir, { recursive: true, force: true });
  temps.clear();
}

/** A new directory in the first of `places` that takes one: /tmp may be closed to the harness itself (a container, a sandbox around it). */
export function freshTemp(places: string[]): string {
  let problem: unknown;
  for (const place of places) {
    try {
      return realpathSync(mkdtempSync(join(place, "space-sh-")));
    } catch (e) {
      problem = e;
    }
  }
  throw problem;
}

/** A temporary directory per conversation, which the sandbox lets commands write to. Under /tmp when it can be: a socket's path must be short. */
const temps = new Map<string, string>();
let atExit = false;
function tempOf(sessionId: string): string {
  let dir = temps.get(sessionId);
  if (!dir) {
    if (!atExit) process.on("exit", stopCommands);
    atExit = true;
    dir = freshTemp(WINDOWS ? [tmpdir()] : ["/tmp", tmpdir()]);
    temps.set(sessionId, dir);
  }
  return dir;
}

/** The environment of a command: the person's, without what opens the model, and set so that nothing waits for a key press. */
export function commandEnv(env: Record<string, string | undefined>, temp: string): Record<string, string> {
  const secrets = new Set([env.ANTHROPIC_AUTH_TOKEN, env.ANTHROPIC_API_KEY].filter((v) => v));
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || secrets.has(v) || /^(ANTHROPIC_|SPACE_HARNESS_|SPACE_GATEWAY_)/.test(k) || k === "SPACE_MODEL_API_KEY" || k === "CLAUDE_CODE_OAUTH_TOKEN") continue;
    out[k] = v;
  }
  return { ...out, TMPDIR: temp, TERM: "dumb", PAGER: "cat", GIT_PAGER: "cat", GIT_EDITOR: "true", GIT_TERMINAL_PROMPT: "0", SSH_ASKPASS_REQUIRE: "never", DEBIAN_FRONTEND: "noninteractive" };
}

/** What a call asks to run. `outside`: without the sandbox, which the person was asked about. */
type Command = { command: string; outside: boolean };
type Ended = { code: number | null; signal: string | null; why: "ended" | "timeout" | "stopped" | "too much"; /** The process group of what it started and left running. */ left: number | null };

const quoted = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
/** A call of the Space's own command line runs outside too: the sandbox closes the Space's Server, and permissions have judged the call by the same text. */
const sandboxed = ({ command, outside }: Command, ctx: ToolContext) => !outside && !callsSpace(command) && ctx.sandbox.kind !== "none" && ctx.mode() !== "bypassPermissions";
const writable = (ctx: ToolContext) => [ctx.cwd, ...ctx.dirs, tempOf(ctx.sessionId)];

/** Runs the command in a shell of its own, its output going to `file`, until it ends, `ms` have passed or `signal` says stop. */
async function runCommand(what: Command, file: OutputFile, ctx: ToolContext, opts: { signal: AbortSignal; ms?: number; cwdFile?: string; jobsFile?: string }): Promise<Ended> {
  const temp = tempOf(ctx.sessionId), cwd = shellDir(ctx);
  // With `eval`, a message of the shell about the command shows the command and none of this.
  const atEnd = [
    opts.cwdFile && `pwd ${WINDOWS ? "-W" : "-P"} >| ${quoted(opts.cwdFile)}`,
    // Read by `startedBeside`.
    opts.jobsFile && `{ echo "\${BASH_COMMAND%%[!a-z]*}"; jobs -l; } >| ${quoted(opts.jobsFile)}`,
  ].filter(Boolean).join("; ");
  const keep = atEnd ? `trap ${quoted(atEnd)} EXIT; ` : "";
  const script = `exec 2>&1; ${keep}eval ${quoted(what.command)}`;
  const shell = WINDOWS ? shellCall(script) : { argv: [Bun.which("bash") ?? "sh", "-c", script], env: {} };
  const argv = sandboxed(what, ctx) ? ctx.sandbox.wrap(script, { cwd, writable: writable(ctx), network: commandNetwork(what.command, ctx.mode()) }) : shell.argv;
  // `detached`: a session of its own. The whole group can be ended, and there is no terminal to ask at: `sudo`, `ssh` and the like fail instead of waiting.
  const proc = Bun.spawn(argv, { cwd, env: { ...commandEnv(ctx.env, temp), ...shell.env }, stdin: "ignore", stdout: "pipe", stderr: "pipe", ...OWN_GROUP });
  beginGroup(proc.pid);
  groups.add(proc.pid);
  let why: Ended["why"] = "ended";
  /** Settles when it is done, with whether it left something running. */
  let killing: Promise<boolean> | undefined;
  const end = (reason: Ended["why"]) => {
    if (killing) return;
    why = reason;
    killing = reason === "timeout" && opts.jobsFile ? endForeground(proc.pid, opts.jobsFile, proc.exited) : endAll(proc.pid).then(() => false);
  };
  let last = Date.now(), open = 2;
  // Read for as long as anyone writes, also after the shell ended: what it left running would else die of a closed pipe.
  const pump = async (from: ReadableStream<Uint8Array>) => {
    const reader = from.getReader();
    try {
      for (let part = await reader.read(); !part.done; part = await reader.read()) {
        last = Date.now();
        if (file.bytes < MAX_OUTPUT_BYTES) file.write(part.value);
        else end("too much");
      }
    } catch {
      /* the pipe went away with its process */
    } finally {
      open--;
    }
  };
  void pump(proc.stdout);
  void pump(proc.stderr);
  const stop = () => end("stopped");
  const timer = opts.ms === undefined ? undefined : setTimeout(() => end("timeout"), opts.ms);
  if (opts.signal.aborted) stop();
  else opts.signal.addEventListener("abort", stop, { once: true });
  let spared = true;
  try {
    await proc.exited;
    clearTimeout(timer);
    spared = (await killing) ?? true;
    // Its last words may still be in the pipe; something left behind may keep the pipe open for good.
    last = Date.now();
    for (const until = Date.now() + 1000; open > 0 && Date.now() < until && Date.now() - last < 60; ) await Bun.sleep(5);
  } finally {
    opts.signal.removeEventListener("abort", stop);
  }
  // In bubblewrap everything ends with the command, a moment after it; so does the console Windows gave it.
  for (let i = 0; i < 40 && (WINDOWS || (ctx.sandbox.kind === "bubblewrap" && sandboxed(what, ctx))) && signal(proc.pid, 0); i++) await Bun.sleep(5);
  const left = signal(proc.pid, 0);
  return { code: proc.exitCode, signal: proc.signalCode === null ? null : String(proc.signalCode), why, left: left && spared ? proc.pid : null };
}

// ---------------------------------------------------------------- what the model is told

/** Programs whose exit code 1 is an answer ("no", "not found", "they differ"), not a failure. */
const ANSWERS = /^(?:grep|egrep|fgrep|rg|diff|cmp|test|\[|\[\[|pgrep|which|git\s+(?:diff|grep))(?:\s|$)/;
const isAnswer = (command: string) => ANSWERS.test((command.split(/&&|\|\||[|;\n]/).at(-1) ?? "").trim());

const REFUSED = /couldn't connect|failed to connect|unable to connect|connection refused|ConnectionRefused|ECONNREFUSED/i;

/** The ports of this machine in the words of refused connections: `127.0.0.1:5432`, `localhost port 5432`, also a line or two further on. */
function refusedHere(output: string): number[] {
  const lines = output.split("\n");
  const near = lines.flatMap((line, i) => (REFUSED.test(line) ? lines.slice(i, i + 3) : [])).join("\n");
  return [...near.matchAll(/(?:\b127\.0\.0\.1|\blocalhost|::1)[^\w\n]{0,6}(?:port )?(\d{1,5})(?![.\d])/gi)].map((m) => Number(m[1]));
}

/** Why the sandbox may be behind a failure, and what to do then. */
function denial(output: string, what: Command, ctx: ToolContext): string {
  if (!sandboxed(what, ctx)) return "";
  const ask = ctx.mode() === "plan" ? "" : " If the work really needs it (docker, a global install), call Bash again with outside_sandbox set to true: the person is asked.";
  if (/operation not permitted|read-only file system|\bEPERM\b|\bEROFS\b/i.test(output))
    return `This was most likely the sandbox: commands can write only in ${[ctx.cwd, ...ctx.dirs].join(", ")} and $TMPDIR (not /tmp); .git/hooks, .git/config, .mcp.json and .claude/settings* are read-only there; files with keys or tokens (~/.ssh, ~/.aws, the Space's .env) cannot be read.${ask}`;
  if (/permission denied \(publickey|could not read username|gh auth login/i.test(output))
    return `This was most likely the sandbox: commands cannot read files with keys or tokens, so gh is not signed in there, and git over ssh works only through ssh-agent.${ask}`;
  const unreachable = REFUSED.test(output);
  // Seatbelt leaves this machine's ports open but for the Space's; in bubblewrap a command has a loopback of its own.
  const here = unreachable && ctx.sandbox.kind === "seatbelt" ? refusedHere(output) : [];
  const closed = here.length ? spacePorts({ person: ctx.env.HOME || homedir(), home: ctx.home, env: ctx.env }) : [];
  if (here.length && !here.some((port) => closed.includes(port))) return `Nothing listens on port ${[...new Set(here)].join(" or ")} of this machine. This is not the sandbox, which leaves its ports open: start what the command needs, or give it the right port.`;
  if (!commandNetwork(what.command, ctx.mode()) && (unreachable || /could not resolve|network is unreachable|ENOTFOUND|EAI_AGAIN|name resolution|nodename nor servname/i.test(output)))
    return `This was most likely the sandbox: this command has no network.${ask}`;
  if (unreachable) return "If this was the Space's own Server: the sandbox closes it to commands. Call `space ...` as a command of its own, not in a script or beside other programs; then it runs outside the sandbox.";
  return "";
}

/** Until when what goes on beside the work does: docs/harness.md, Protocol. Who thinks that it stays tells the person of a server that is gone by then. */
const LASTS = "It ends when this conversation is closed: seconds after your answer in a run without a person, else some time after the last message. If the person is to go on using it, tell them that and how to start it themselves.";

const stillRuns = (group: number, file: OutputFile) => `Something the command started is still running. ${file.whole ? `What it writes from now on goes to ${file.whole}. ` : ""}KillShell with shell_id "${group}" stops it. ${LASTS}`;

const seconds = (ms: number) => `${Math.round(ms / 100) / 10} s`;

async function foreground(what: Command, ms: number, ctx: ToolContext): Promise<ToolOutcome> {
  const file = new OutputFile(ctx), before = shellDir(ctx);
  const cwdFile = join(tempOf(ctx.sessionId), `cwd-${Bun.hash(ctx.toolUseId).toString(36)}`), jobsFile = `${cwdFile}-jobs`;
  // On Windows nothing ends gently, and in bubblewrap all ends with the shell: there it has no last words.
  const speaks = !WINDOWS && !(ctx.sandbox.kind === "bubblewrap" && sandboxed(what, ctx));
  const ended = await runCommand(what, file, ctx, { signal: ctx.signal, ms, cwdFile, ...(speaks ? { jobsFile } : {}) });
  const output = file.text().trimEnd();
  const notes: string[] = [];
  const ok = ended.why === "ended" && (ended.code === 0 || (ended.code === 1 && isAnswer(what.command)));
  if (ended.why === "timeout") notes.push(`The command was stopped after ${seconds(ms)}, its timeout. If it needs longer, set timeout (at most ${MAX_MS} ms); if it is a server or a watcher, set run_in_background to true. If it waited for an answer, give it one with a flag such as --yes.`);
  else if (ended.why === "stopped") notes.push("The command was stopped before it ended.");
  else if (ended.why === "too much") notes.push(`The command was stopped because it wrote more than ${MAX_OUTPUT_BYTES / 1024 / 1024} MB.`);
  else if (ended.signal) notes.push(`The command was ended by ${ended.signal}.`);
  else if (ended.code !== 0) notes.push(`Exit code ${ended.code}`);
  // A pipe or a list ends well although a part of it was refused; in a long text the words are more likely the text's.
  if (!ok || output.length < 2000) notes.push(denial(output, what, ctx));
  notes.push(file.problem);
  if (ended.left) notes.push(stillRuns(ended.left, file));
  // Named in the result: the output was cut, and the file has the rest.
  else if (output.includes(file.path)) file.close();
  else file.remove();
  const written = (await Bun.file(cwdFile).text().catch(() => "")).replace(/\n$/, "");
  const now = written && realTarget(written);
  for (const path of [cwdFile, jobsFile]) rmSync(path, { force: true });
  // `realTarget`, for the command may have removed the directory it began in.
  if (now && now !== realTarget(before)) {
    if (allowedDir(ctx, now)) {
      setShellDir(ctx, now === realTarget(ctx.cwd) ? ctx.cwd : now);
      notes.push(`The working directory is now ${shellDir(ctx)}.`);
    } else notes.push(`The working directory is ${before} again: ${now} is outside the directories of this conversation.`);
  }
  const said = notes.filter(Boolean).join("\n");
  return {
    content: [output || (said ? "" : "(no output)"), said].filter(Boolean).join("\n\n"),
    ...(ok ? {} : { isError: true }),
    detail: { exitCode: ended.code, interrupted: ended.why === "stopped" },
  };
}

/** A background command, for BashOutput and KillShell; `read` is how far the model has seen it, `left` the group of what it left running. */
type Background = { file: OutputFile; read: number; left: number | null };
const running = new WeakMap<Jobs, Map<string, Background>>();

function background(what: Command, description: string, ctx: ToolContext): ToolOutcome {
  const file = new OutputFile(ctx, `${ctx.toolUseId}-background`);
  const shell: Background = { file, read: 0, left: null };
  // The mode it was allowed in: a later change is not for this command.
  const mode = ctx.mode(), own: ToolContext = { ...ctx, mode: () => mode };
  let id = "";
  const job = ctx.jobs.start({
    kind: "bash",
    description,
    toolUseId: ctx.toolUseId,
    output: () => file.text(),
    async run(signal) {
      const started = Date.now();
      const ended = await runCommand(what, file, own, { signal });
      shell.left = ended.left;
      if (!ended.left) file.close();
      const ok = ended.why === "ended" && ended.code === 0;
      const how = ended.why === "too much" ? "was stopped because it wrote too much" : ended.signal ? `was ended by ${ended.signal}` : `ended with exit code ${ended.code}`;
      const tail = file.text(2000).trim();
      return { ok, report: [`Background command ${id} (${description}) ${how} after ${seconds(Date.now() - started)}.`, tail ? `Its output:\n${tail}` : "It wrote nothing.", file.problem, ok ? "" : denial(tail, what, own), ended.left ? stillRuns(ended.left, file) : ""].filter(Boolean).join("\n") };
    },
  });
  id = job.id;
  let all = running.get(ctx.jobs);
  if (!all) running.set(ctx.jobs, (all = new Map()));
  all.set(id, shell);
  return {
    content: `Started in the background as ${id}. You will be told when it ends, so go on with other work and do not wait for it with sleep. BashOutput with bash_id "${id}" shows what it wrote; KillShell stops it. ${LASTS}${file.whole ? ` Its whole output goes to ${file.whole}.` : ""}`,
    detail: { status: "async_launched", backgroundTaskId: id },
  };
}

// ---------------------------------------------------------------- the tools

/** The text that runs, which is also the text permissions judge: a background command needs no & at its end. */
const textOf = (input: { command: string; run_in_background?: boolean }) => (input.run_in_background ? input.command.trim().replace(/(?<![&\\])&$/, "") : input.command);

const short = (command: string) => {
  const line = command.trim().split("\n", 1)[0]!;
  return line.length > 80 ? `${line.slice(0, 80)}…` : line;
};

/** Which tools to use in place of a command, of those the agent has. */
function insteadOf(has: (tool: string) => boolean): string | false {
  const search = ["Grep", "Glob"].filter(has);
  const all = [has("Read") && "Read (not cat)", has("Edit") && "Edit (not sed)", has("Write") && "Write (not echo or a heredoc)", search.length > 0 && `${search.join(" and ")} (not ${search.length > 1 ? "grep, find or ls" : search[0] === "Grep" ? "grep" : "find or ls"})`].filter(Boolean);
  return all.length > 0 && `- Use the other tools for files: ${all.join(", ")}.`;
}

export const bashTool = defineTool({
  name: "Bash",
  description: (has) => lines(
    "Runs a command in bash and gives back what it printed and its exit code.",
    "- Each call is a new shell. Only the working directory stays (after cd); variables and functions do not.",
    insteadOf(has),
    "- Put quotes around paths with spaces. Join commands that depend on each other with &&.",
    "- There is no terminal: a command that asks something gets no answer. Use flags such as --yes, and never start an editor or a pager.",
    `- Default timeout ${DEFAULT_MS} ms, at most ${MAX_MS} ms.`,
    "- For a server, a watcher or anything long, set run_in_background to true, without & at the end. You are told when it ends.",
    "- Commands may run in a sandbox that lets them write only in the working directories and $TMPDIR. Put temporary files in $TMPDIR, not in /tmp.",
    "- Long output is cut in the middle; the result says which file has all of it.",
    "- Do not commit, push, or delete what you did not make, unless the person asked for it.",
  ),
  params: {
    command: { type: "string", required: true, about: "The command.", also: ["cmd", "script"] },
    description: { type: "string", about: 'What it does, in 5 to 10 words, for the person and in their language: "Run the unit tests".' },
    timeout: { type: "integer", min: 1, max: MAX_MS, about: `Milliseconds after which it is stopped. Default ${DEFAULT_MS}.`, also: ["timeout_ms"], fix: (n: number) => (n <= MAX_MS / 1000 ? n * 1000 : n) },
    run_in_background: { type: "boolean", about: "Go on at once and let the command run beside the work. Default false.", also: ["background", "is_background"] },
    outside_sandbox: { type: "boolean", about: "Run without the sandbox. Only after a command failed because the sandbox blocked a write or the network, and there is no other way. The person is asked. Default false." },
  },
  // Not beside a `cd`: where the others run would depend on who is first, and permissions judged one place.
  parallel: (input) => !input.run_in_background && !/\b(?:cd|pushd|popd)\b/.test(input.command) && isReadOnlyCommand(input.command),
  check: (input) => (input.command.trim() ? undefined : "command is empty."),
  access: (input, ctx) => ({ kind: "command", command: textOf(input), cwd: shellDir(ctx), ...(input.outside_sandbox ? { outside: true } : {}) }),
  async run(input, ctx) {
    const what: Command = { command: textOf(input), outside: input.outside_sandbox ?? false };
    return input.run_in_background ? background(what, input.description ?? short(input.command), ctx) : foreground(what, input.timeout ?? DEFAULT_MS, ctx);
  },
});

const jobId = { type: "string", required: true, about: "The id the command was started with." } as const;
const unknownJob = (id: string, ctx: ToolContext) => {
  const known = ctx.jobs.list();
  return failed(`There is no background job "${id}". ${known.length ? `There are: ${known.map((j) => `${j.id} (${j.description}, ${j.status})`).join("; ")}.` : "None was started."}`);
};

export const bashOutputTool = defineTool({
  name: "BashOutput",
  description: `Shows what a background job has written since you last looked, and whether it still runs.
- You are told by yourself when a job ends, so do not call this over and over. To wait for a job, set wait.`,
  params: {
    bash_id: { ...jobId, also: ["shell_id", "task_id", "id", "job_id"] },
    wait: { type: "integer", min: 0, max: 600, about: "Seconds to wait for the job to end before answering. Default 0." },
  },
  parallel: true,
  access: () => ({ kind: "none" }),
  async run(input, ctx) {
    const id = input.bash_id;
    const find = () => ctx.jobs.list().find((j) => j.id === id);
    let job = find();
    if (!job) return unknownJob(id, ctx);
    const shell = running.get(ctx.jobs)?.get(id);
    // Asked again with nothing new: a moment's wait here is cheaper than the next question.
    const quiet = shell && shell.read > 0 && shell.file.bytes === shell.read ? 2 : 0;
    for (const until = Date.now() + (input.wait || quiet) * 1000; Date.now() < until && job.status === "running" && !ctx.signal.aborted; job = find() ?? job) await Bun.sleep(50);
    const state = job.status === "running" ? `still running (${seconds(Date.now() - job.startedAt)})` : job.status;
    let output: string;
    if (shell) {
      output = shell.file.text(undefined, shell.read).trimEnd() || (shell.read ? `(nothing new${shell.file.whole ? `; all of it is in ${shell.file.whole}` : ""})` : "(no output yet)");
      if (shell.file.problem) output += `\n\n${shell.file.problem}`;
      shell.read = shell.file.bytes;
    } else output = plainText(ctx.jobs.output(id) ?? "") || "(no output yet)";
    const how = job.status !== "running" && job.summary ? ` ${job.summary}` : "";
    return { content: `${id} (${job.description}): ${state}.${how}\n\n${output}`, detail: { status: job.status } };
  },
});

/** Ends what a command left running, by its group; false when nothing of it runs any more. */
async function stopLeft(group: number): Promise<boolean> {
  const there = groups.has(group) && signal(group, 0);
  if (there) await killGroup(group);
  return there;
}

export const killShellTool = defineTool({
  name: "KillShell",
  description: "Stops a background job: a command, or an agent that runs in the background, which then hands over what it has, or a session that you started. Use it instead of kill in Bash, which the sandbox may refuse.",
  params: { shell_id: { ...jobId, about: "The id it was started with; for a session, its name or id.", also: ["bash_id", "task_id", "id", "job_id"] } },
  access: () => ({ kind: "none" }),
  async run(input, ctx) {
    const job = ctx.jobs.list().find((j) => j.id === input.shell_id);
    if (!job) {
      // Left running by `command &`: no job, but known by its group. Only what Bash started is in `groups`.
      const group = /^\d+$/.test(input.shell_id) ? Number(input.shell_id) : 0;
      if (!groups.has(group)) return (await stopSession(input.shell_id.trim(), ctx)) ?? unknownJob(input.shell_id, ctx);
      return { content: (await stopLeft(group)) ? `Stopped what the command had left running (${group}).` : `${group} had ended already.` };
    }
    const left = running.get(ctx.jobs)?.get(job.id)?.left;
    if (left && (await stopLeft(left))) return { content: `Stopped what ${job.id} (${job.description}) had left running.` };
    if (!ctx.jobs.stop(job.id)) return { content: `${job.id} (${job.description}) had ended already: ${job.status}.` };
    const stopped = `Stopped ${job.id} (${job.description}).`;
    if (job.kind === "bash") return { content: stopped, detail: { status: "stopped" } };
    // An agent hands over what it has: its last words, the reports of a swarm's members, where its changes are.
    const words = await ctx.jobs.leftBy(job.id, LEFT_MS);
    return { content: `${stopped}\n\n${words ?? `It is still ending. BashOutput with bash_id "${job.id}" shows what it leaves.`}`, detail: { status: "stopped" } };
  },
});

export const commandTools: Tool[] = [bashTool, bashOutputTool, killShellTool];
