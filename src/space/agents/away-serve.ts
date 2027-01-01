import { bodyFields } from "../decode.ts";
import { OWN_GROUP, beginGroup, signalGroup } from "../harness/process-group.ts";
import { type Handler, error, json, mayTakeLong } from "../http.ts";
import type { AwayBrief } from "./away.ts";

/**
 * What a Space does for an agent of one of its apps that runs on a connected Space (away.ts), as peer routes
 * (peers/serve.ts) under the `agents` scope and the app's grant, like a turn with that agent here:
 *
 *   GET  /api/peer/agents/:app/:agent/brief   the agent's words about the app, for its prompt there
 *   POST /api/peer/agents/:app/:agent/exec    { command: [program, …arguments], stdin?, timeoutMs? } → { ok, code, stdout,
 *                                             stderr, cut?, timedOut? }: the command run in the app's directory with a turn's environment
 *
 * It opens nothing a turn here does not: whoever may start one can have its agent run any command. What the person
 * is asked before a command, they are asked on the machine the conversation is on.
 */

/** Where an agent's commands run: its directory, a turn's environment without a run token, and the app's installed code held until `release`. */
export type Workplace = { dir: string; env: Record<string, string | undefined>; release?: () => void };

export type AwayServeOptions = {
  /** Undefined for an agent that is not an app's of this Space. */
  brief: (app: string, agent: string) => Promise<AwayBrief | undefined>;
  workplace: (app: string, agent: string) => Promise<Workplace | undefined>;
  log?: (line: string) => void;
};

/** How long a command may take: what it gets when it asks for nothing, and at most. */
export const EXEC_MS = 2 * 60_000;
export const MAX_EXEC_MS = 10 * 60_000;
/** Of each stream, what comes back. */
const MAX_OUTPUT = 200_000;
const MAX_ARGUMENTS = 256;
const MAX_COMMAND = 100_000;
const MAX_STDIN = 1_000_000;
/** A command told to end gets this long before it is ended. */
const GRACE_MS = 2_000;

export type Exec = { command: string[]; stdin?: string; timeoutMs: number };
export type Executed = { code: number; stdout: string; stderr: string; /** More was printed than came back. */ cut?: true; timedOut?: true };

/** The command a request names, or why it cannot run. */
export function execOf(body: Record<string, unknown> | null): Exec | string {
  const { command, stdin, timeoutMs = EXEC_MS } = body ?? {};
  if (!Array.isArray(command) || !command.length || command.length > MAX_ARGUMENTS || !command.every((a): a is string => typeof a === "string" && !a.includes("\0")) || !command[0]) return `command must be a program and its arguments, at most ${MAX_ARGUMENTS}`;
  if (command.reduce((n, a) => n + a.length, 0) > MAX_COMMAND) return `the command is longer than ${MAX_COMMAND} characters; pass a long text with --stdin`;
  if (stdin !== undefined && (typeof stdin !== "string" || stdin.length > MAX_STDIN)) return `stdin must be a text of at most ${MAX_STDIN} characters`;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_EXEC_MS) return `timeoutMs must be at most ${MAX_EXEC_MS}`;
  return { command, ...(stdin !== undefined ? { stdin } : {}), timeoutMs };
}

export function createAwayServeRoutes(opts: AwayServeOptions): Record<string, Partial<Record<"GET" | "POST", Handler>>> {
  const unknown = (app = "", agent = "") => error(404, `unknown agent: ${app}/${agent}`);
  return {
    "/api/agents/:app/:agent/brief": {
      GET: async (req) => {
        const { app = "", agent = "" } = req.params;
        const brief = await opts.brief(app, agent);
        return brief ? json(brief) : unknown(app, agent);
      },
    },
    "/api/agents/:app/:agent/exec": {
      POST: async (req, server) => {
        const { app = "", agent = "" } = req.params;
        mayTakeLong(req, server);
        const exec = execOf(await bodyFields(req));
        if (typeof exec === "string") return error(400, exec);
        const at = await opts.workplace(app, agent);
        if (!at) return unknown(app, agent);
        try {
          // The program alone: an argument may be the person's own text.
          opts.log?.(`[agents] ${app}/${agent} on another machine runs ${exec.command[0]!.slice(0, 200)} here`);
          return json({ ok: true, ...(await run(exec, at, req.signal)) });
        } catch (e) {
          return error(400, `${exec.command[0]!.slice(0, 200)} could not run: ${(e as Error).message}`);
        } finally {
          at.release?.();
        }
      },
    },
  };
}

/** Run to its end, its time limit, or the caller's going away; what it left running goes with it. */
async function run(exec: Exec, at: Workplace, gone: AbortSignal): Promise<Executed> {
  gone.throwIfAborted();
  const proc = Bun.spawn(exec.command, { cwd: at.dir, env: at.env, stdin: exec.stdin === undefined ? "ignore" : new Blob([exec.stdin]), stdout: "pipe", stderr: "pipe", ...OWN_GROUP });
  beginGroup(proc.pid);
  let timedOut = false;
  let killer: ReturnType<typeof setTimeout> | undefined;
  const end = () => {
    signalGroup(proc.pid, "SIGTERM");
    killer ??= setTimeout(() => signalGroup(proc.pid, "SIGKILL"), GRACE_MS);
  };
  const timer = setTimeout(() => ((timedOut = true), end()), exec.timeoutMs);
  gone.addEventListener("abort", end, { once: true });
  const out = new Kept(proc.stdout), err = new Kept(proc.stderr);
  try {
    const code = await proc.exited;
    // Something it started may hold its output open: what it printed itself is here by then.
    signalGroup(proc.pid, "SIGTERM");
    await Promise.race([Promise.all([out.read, err.read]), Bun.sleep(GRACE_MS)]);
    return { code, stdout: out.text(), stderr: err.text(), ...(out.cut || err.cut ? { cut: true } : {}), ...(timedOut ? { timedOut: true } : {}) };
  } finally {
    clearTimeout(timer);
    clearTimeout(killer);
    gone.removeEventListener("abort", end);
    signalGroup(proc.pid, "SIGKILL");
  }
}

/** The start of a stream; the rest is read and dropped, so that the command does not wait for a reader. */
class Kept {
  cut = false;
  readonly read: Promise<void>;
  private readonly parts: Uint8Array[] = [];
  private size = 0;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.read = this.take(stream).catch(() => {});
  }

  private async take(stream: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stream.getReader();
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      const part = r.value;
      const room = MAX_OUTPUT - this.size;
      if (part.length > room) this.cut = true;
      if (room <= 0) continue;
      this.parts.push(part.slice(0, room));
      this.size += Math.min(part.length, room);
    }
  }

  text(): string {
    return new TextDecoder().decode(Buffer.concat(this.parts));
  }
}
