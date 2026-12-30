/**
 * Spawn a runtime process, feed it stdin, collect both streams and wait,
 * honouring a timeout and an abort signal. A kill takes the whole tree, not
 * just a shell wrapper: where `setsid` exists (Linux) the child starts in its
 * own process group and the group is killed; without it (macOS) the child
 * stays in the service's group, so stopping the service still reaches it, and
 * a kill takes the child and every descendant `ps` shows; on Windows `taskkill /T`
 * takes the tree. The process's own exit ends the wait, not the end of its output: a
 * background child it left behind (`server & echo started`) can hold stdout open for as long as it
 * lives. What the pipes still carry gets a moment to arrive, then the output collected so far is it.
 */

import { access, constants, stat } from "node:fs/promises";
import { statSync } from "node:fs";
import { win32 } from "node:path";
import { pastNpmShim } from "./npm-shim.ts";

export type SpawnOptions = {
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** What the process reads: text, bytes, or several byte parts written in order. */
  stdin?: string | Uint8Array | Uint8Array[];
  /** Keeps stdin open instead, for a process that asks as it goes: called once with what writes to it. */
  onStdin?: (write: (text: string) => void) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** At the time limit the tree is asked to end (SIGTERM: git takes its lock files away) and killed this much later; without it, it is killed at once. */
  termMs?: number;
  /** Each line of stdout as it arrives (stdout is still collected whole). */
  onLine?: (line: string) => void;
  /** Each piece of stdout and stderr as it arrives. */
  onOutput?: (text: string) => void;
};

export type SpawnResult = {
  /** Exit code; null when the process was killed. */
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
};

/** How long the pipes may stay open after the process ended, or was killed, before the output so far is taken. */
const EXIT_GRACE_MS = 2_000;
const KILL_GRACE_MS = 200;

/** A write to a process that already exited may fail later, as a rejected promise (EPIPE): drop it, its exit reports it. */
export function quiet(r: unknown): void {
  if (r instanceof Promise) r.catch(() => {});
}

/**
 * Write a started process its whole input and close it. A process that is gone, or answers without
 * reading, makes the write fail at once or later (EPIPE); neither says it did not start: what it
 * printed and its exit code tell.
 */
export function sendInput(stdin: Pick<Bun.FileSink, "write" | "end">, input: string): void {
  for (const step of [() => stdin.write(input), () => stdin.end()]) {
    try {
      quiet(step());
    } catch {
      /* the process is gone */
    }
  }
}

/** A process's working folder, checked before the start: without it the system's error names the program instead (`ENOENT … posix_spawn 'claude'`). */
export function folderThere<T extends string | undefined>(cwd: T): T {
  if (cwd !== undefined && !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`the folder ${cwd} no longer exists`);
  return cwd;
}

/** Throws only when the process cannot be started (no such binary, no such folder). */
export async function spawnCollect(cmd: string[], opts: SpawnOptions = {}): Promise<SpawnResult> {
  // Through setsid a missing binary would only show as setsid's own failure, so look first.
  const bin = cmd[0] ?? "";
  if (!(await startable(bin, (opts.env ?? process.env).PATH))) throw new Error(`${bin}: not found or not executable`);
  const setsid = Bun.which("setsid");
  const start = pastNpmShim(cmd, opts.env);
  const proc = Bun.spawn(setsid ? [setsid, ...start] : start, {
    cwd: folderThere(opts.cwd),
    env: opts.env ?? process.env,
    stdin: opts.stdin !== undefined || opts.onStdin ? "pipe" : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  opts.onStdin?.((text) => {
    const stdin = proc.stdin as Bun.FileSink;
    try {
      quiet(stdin.write(text));
      quiet(stdin.flush());
    } catch {
      /* the child is gone */
    }
  });
  if (opts.stdin !== undefined) {
    const stdin = proc.stdin as Bun.FileSink;
    // A child that exits without reading its stdin (EPIPE) is no error of the spawn: its exit code says what happened.
    try {
      for (const part of Array.isArray(opts.stdin) ? opts.stdin : [opts.stdin]) quiet(stdin.write(part));
    } catch {
      /* the child is gone */
    } finally {
      try {
        quiet(stdin.end());
      } catch {
        /* already closed */
      }
    }
  }
  const lines: string[] = [];
  const split = opts.onLine && lineSplitter((line) => (lines.push(line), opts.onLine!(line)));
  const stdout = collect(proc.stdout, (text) => (split?.push(text), opts.onOutput?.(text)));
  const stderr = collect(proc.stderr, (text) => opts.onOutput?.(text));
  const drained = Promise.all([stdout.done, stderr.done]).then(() => true);
  drained.catch(() => {}); // raced once the process has ended

  let timedOut = false;
  let aborted = false;
  // The tree is listed before anything dies: a killed parent's children move to init.
  const tree = () => (setsid ? [-proc.pid] : [proc.pid, ...descendants(proc.pid)]);
  const send = (pids: number[], signal: "SIGTERM" | "SIGKILL") => {
    for (const pid of pids) {
      try {
        process.kill(pid, signal);
      } catch {
        /* already gone */
      }
    }
  };
  const kill = () => (process.platform === "win32" ? killWindowsTree(proc.pid) : send(tree(), "SIGKILL"));
  /** What was asked to end and is killed when it did not: by the timer, or once the process itself has ended. */
  let asked: number[] = [];
  let killer: ReturnType<typeof setTimeout> | undefined;
  const expire = () => {
    timedOut = true;
    if (opts.termMs === undefined || process.platform === "win32") return kill();
    asked = tree();
    send(asked, "SIGTERM");
    killer = setTimeout(() => send(asked, "SIGKILL"), opts.termMs);
  };
  const timer = opts.timeoutMs === undefined ? undefined : setTimeout(expire, opts.timeoutMs);
  const onAbort = () => ((aborted = true), kill());
  if (opts.signal?.aborted) onAbort();
  else opts.signal?.addEventListener("abort", onAbort, { once: true });

  const code = await proc.exited;
  clearTimeout(timer);
  clearTimeout(killer);
  send(asked, "SIGKILL");
  opts.signal?.removeEventListener("abort", onAbort);

  const killed = timedOut || aborted;
  // In steps, so a busy event loop still reads what is in the pipes before the time is up.
  const step = 50;
  for (let waited = 0; waited < (killed ? KILL_GRACE_MS : EXIT_GRACE_MS); waited += step) {
    if (await Promise.race([drained, Bun.sleep(step).then(() => false)])) break;
  }
  const [out, err] = [stdout.end(), stderr.end()];
  split?.end();
  return { code: killed ? null : code, stdout: split ? lines.join("\n") : out, stderr: err, timedOut, aborted };
}

/**
 * Read a stream as text until it closes or `end` is called. After `end` it is still read but no
 * longer kept: closing it would break a background process that goes on writing to it.
 */
function collect(stream: ReadableStream<Uint8Array>, onText: (text: string) => void): { done: Promise<void>; end(): string } {
  const dec = new TextDecoder();
  let text = "";
  let ended = false;
  const add = (piece: string) => {
    if (!piece) return;
    text += piece;
    onText(piece);
  };
  const done = (async () => {
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!ended) add(dec.decode(value, { stream: true }));
    }
  })();
  return {
    done,
    end() {
      add(dec.decode());
      ended = true;
      return text;
    },
  };
}

/**
 * Windows has no process groups, and the `ps` a Git for Windows PATH offers lists its own pids,
 * not the system's: `taskkill /T` ends the process and every descendant Windows knows of. It runs
 * before the process itself is killed (it finds the children through their parent) and is not
 * waited on synchronously: it takes a few hundred milliseconds.
 */
export function killWindowsTree(pid: number): void {
  const self = () => {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  };
  try {
    const taskkill = win32.join(process.env.SystemRoot?.trim() || String.raw`C:\Windows`, "System32", "taskkill.exe");
    Bun.spawn([taskkill, "/PID", String(pid), "/T", "/F"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited.then(self, self);
  } catch {
    self(); // no taskkill: at least the process itself
  }
}

/** A process that was asked to end and still runs this much later is killed, with its children. */
export const END_GRACE_MS = 4_000;
const ending = new WeakSet<Bun.Subprocess>();

/**
 * Ask a runtime process to end (SIGTERM), `tree` its children too, and kill (SIGKILL) what still runs
 * `graceMs` later: a CLI that hangs, or takes the signal and goes on, would otherwise stay with everything
 * it started. The children of a process that ended by itself in that time are left, unless they were
 * asked too: what it left on purpose (a shared background service) is not ours. Nothing waits for the
 * timer, a shutdown included. Repeating it changes nothing.
 */
export function endProcess(proc: Bun.Subprocess, opts: { tree?: boolean; graceMs?: number } = {}): void {
  // Until it has been reaped the id is the process's own; after that it may be anyone's.
  const running = () => proc.exitCode === null && proc.signalCode === null;
  if (!running() || ending.has(proc)) return;
  ending.add(proc);
  const send = (pids: number[], signal: "SIGTERM" | "SIGKILL") => {
    for (const pid of pids) {
      try {
        process.kill(pid, signal);
      } catch {
        /* already gone */
      }
    }
  };
  // Windows has no signal to ignore: this ends it at once.
  if (process.platform === "win32") return void proc.kill();
  // Listed before anything ends: a parent's children move to init.
  const asked = opts.tree ? startTimes(descendants(proc.pid)) : new Map<number, number>();
  send([proc.pid, ...asked.keys()], "SIGTERM");
  setTimeout(() => {
    const tree = running() ? [proc.pid, ...descendants(proc.pid)] : [];
    // `ps` tells a start to the second, on Linux from a clock that may be one off.
    const now = asked.size ? startTimes([...asked.keys()]) : asked;
    const left = [...now].filter(([pid, at]) => Math.abs(at - asked.get(pid)!) <= 2_000).map(([pid]) => pid);
    send([...new Set([...tree, ...left])], "SIGKILL");
  }, opts.graceMs ?? END_GRACE_MS).unref?.();
}

/** When each of these processes that runs started (ms), which tells one from a later one with its id. */
function startTimes(pids: number[]): Map<number, number> {
  const out = new Map<number, number>();
  if (!pids.length) return out;
  try {
    const r = Bun.spawnSync(["ps", "-o", "pid=,lstart=", "-p", pids.join(",")], { stdout: "pipe", stderr: "ignore", env: { ...process.env, LC_ALL: "C" } });
    for (const line of r.stdout.toString().split("\n")) {
      const [, pid, at] = /^\s*(\d+)\s+(.+)$/.exec(line) ?? [];
      const ms = Date.parse(at ?? "");
      if (pid && Number.isFinite(ms)) out.set(Number(pid), ms);
    }
  } catch {
    /* no `ps` */
  }
  return out;
}

/** Every process below `root`, from one `ps` listing; none when it cannot be read. */
export function descendants(root: number): number[] {
  let listing = "";
  try {
    const r = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid="], { stdout: "pipe", stderr: "ignore" });
    listing = r.stdout.toString();
  } catch {
    return [];
  }
  const children = new Map<number, number[]>();
  for (const line of listing.split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (!pid || !ppid) continue;
    children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  }
  const out: number[] = [];
  const queue = [root];
  while (queue.length) for (const pid of children.get(queue.shift()!) ?? []) if (!out.includes(pid)) out.push(pid), queue.push(pid);
  return out;
}

/** Cut text that arrives in pieces into its lines, blank ones left out; `end` delivers the last partial line. */
function lineSplitter(onLine: (line: string) => void): { push(text: string): void; end(): void } {
  let rest = "";
  return {
    push(text) {
      const lines = (rest + text).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) onLine(line);
    },
    end() {
      if (rest.trim()) onLine(rest);
      rest = "";
    },
  };
}

/** Read newline-delimited output as it arrives; the last partial line is delivered at the end. */
export async function pumpLines(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
  const split = lineSplitter(onLine);
  const reader = stream.getReader();
  const dec = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    split.push(dec.decode(value, { stream: true }));
  }
  split.end();
}

/** Whether `bin` names a program that can be started: a path to an executable file, or a name on PATH. */
async function startable(bin: string, path: string | undefined): Promise<boolean> {
  if (!bin) return false;
  if (!bin.includes("/")) return Boolean(Bun.which(bin, path === undefined ? {} : { PATH: path }));
  try {
    await access(bin, constants.X_OK);
    return (await stat(bin)).isFile();
  } catch {
    return false;
  }
}
