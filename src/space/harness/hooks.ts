import { type Fields, fieldsOrNull } from "../decode.ts";
import { beginGroup, OWN_GROUP, signalGroup } from "./process-group.ts";
import { shellCall } from "./sandbox.ts";
import type { HookCommand, HookEvent, HookSettings } from "./settings.ts";
import type { PermissionMode, ToolOutcome } from "./types.ts";

/**
 * Hooks: the person's own commands around a tool call, a prompt and the end of a turn, as Claude Code runs them. One
 * gets the event as JSON on stdin. Exit code 2 refuses, and its stderr goes to the model; exit code 0 may say more in
 * JSON on stdout (`hookSpecificOutput.permissionDecision`, `decision`, `additionalContext`, `updatedInput`). Any
 * other code, none in time, or JSON that says nothing known is the hook's own failure and refuses nothing; the person
 * is told.
 */

export type HookOptions = {
  sessionId: string;
  cwd: string;
  mode(): PermissionMode;
  env: Record<string, string | undefined>;
  transcript?: string;
  /** Tells the person of a hook that failed. */
  note?(text: string): void;
};

export type Hooks = {
  /** `allow`: a hook answers the question the rules would put to the person. */
  before(tool: string, input: unknown, signal: AbortSignal): Promise<{ block?: string; ask?: string; allow?: true; input?: unknown; context?: string }>;
  after(tool: string, input: unknown, outcome: ToolOutcome, signal: AbortSignal): Promise<{ block?: string; context?: string }>;
  stop(active: boolean, signal: AbortSignal): Promise<{ block?: string }>;
  /** UserPromptSubmit: `block` keeps the message from the model; `context` goes with it. */
  prompt(text: string, signal: AbortSignal): Promise<{ block?: string; context?: string }>;
};

type Said = { block?: string; ask?: string; allow?: boolean; input?: unknown; context?: string };

const TIMEOUT_S = 60;
/** Of a hook's words, for the model. */
const MAX_CHARS = 20_000;
/** Of its stdout: the whole input of a call may be in it, and half an answer is none. */
const MAX_ANSWER = 4_000_000;

export function createHooks(settings: HookSettings, o: HookOptions): Hooks {
  const env: Record<string, string> = {};
  // The model's key is the harness's own, not for whatever a hook starts.
  for (const [name, value] of Object.entries(o.env)) if (value !== undefined && !/^ANTHROPIC_(AUTH_TOKEN|API_KEY)$/.test(name)) env[name] = value;
  env.CLAUDE_PROJECT_DIR = o.cwd;

  async function run(event: HookEvent, about: Fields, signal: AbortSignal, tool?: string): Promise<Said> {
    const commands = new Map<string, HookCommand>();
    for (const { matcher, hooks } of settings[event] ?? []) if (tool === undefined || matches(matcher, tool)) for (const hook of hooks) commands.set(hook.command, hook);
    if (!commands.size || signal.aborted) return {};
    const input = JSON.stringify({ session_id: o.sessionId, transcript_path: o.transcript ?? "", cwd: o.cwd, permission_mode: o.mode(), hook_event_name: event, ...about });
    const said = await Promise.all([...commands.values()].map((hook) => one(event, hook, input, signal)));
    const context = said.flatMap((s) => s.context ?? []).join("\n");
    const block = said.find((s) => s.block !== undefined)?.block;
    const ask = said.find((s) => s.ask !== undefined)?.ask;
    const changed = said.findLast((s) => s.input !== undefined);
    return { ...(block !== undefined ? { block } : {}), ...(ask !== undefined ? { ask } : {}), ...(block === undefined && ask === undefined && said.some((s) => s.allow) ? { allow: true } : {}), ...(changed ? { input: changed.input } : {}), ...(context ? { context } : {}) };
  }

  async function one(event: HookEvent, hook: HookCommand, input: string, signal: AbortSignal): Promise<Said> {
    const failed = (what: string): Said => {
      if (!signal.aborted) o.note?.(`The ${event} hook \`${hook.command}\` ${what}; it had no say in this.`);
      return {};
    };
    let ended: Ended;
    try {
      ended = await execute(hook, input, { cwd: o.cwd, env, signal });
    } catch (e) {
      return failed(`could not be started (${e instanceof Error ? e.message : String(e)})`);
    }
    if (ended.code === null) return failed(`did not finish within ${hook.timeout ?? TIMEOUT_S} seconds and was stopped`);
    if (ended.code === 2) return { block: ended.stderr || ended.stdout.slice(0, MAX_CHARS) || `the hook \`${hook.command}\` refused without a reason` };
    if (ended.code !== 0) return failed(`failed with exit code ${ended.code}${ended.stderr ? `: ${ended.stderr.slice(0, 300)}` : ""}`);
    const said = answer(event, ended.stdout);
    return typeof said === "string" ? failed(said) : said;
  }

  return {
    async before(tool, input, signal) {
      const { allow, ...said } = await run("PreToolUse", { tool_name: tool, tool_input: input }, signal, tool);
      return { ...said, ...(allow ? { allow: true as const } : {}) };
    },
    async after(tool, input, outcome, signal) {
      const { block, context } = await run("PostToolUse", { tool_name: tool, tool_input: input, tool_response: outcome.detail ?? outcome.content }, signal, tool);
      return { ...(block !== undefined ? { block } : {}), ...(context ? { context } : {}) };
    },
    async stop(active, signal) {
      const { block } = await run("Stop", { stop_hook_active: active }, signal);
      return block !== undefined ? { block } : {};
    },
    async prompt(text, signal) {
      const { block, context } = await run("UserPromptSubmit", { prompt: text }, signal);
      return { ...(block !== undefined ? { block } : {}), ...(context ? { context } : {}) };
    },
  };
}

/** A matcher is a pattern for the whole name; one that is no pattern matches everything, so that a guard is not lost to a typing error. */
function matches(matcher: string | undefined, tool: string): boolean {
  if (!matcher || matcher === "*") return true;
  try {
    return new RegExp(`^(?:${matcher})$`).test(tool);
  } catch {
    return true;
  }
}

const DECISIONS = ["deny", "block", "ask", "allow", "approve"];

/** What a hook that ended well wants, from its stdout; a text is what is wrong with it. */
function answer(event: HookEvent, stdout: string): Said | string {
  let doc: Fields | null = null;
  if (stdout.startsWith("{")) {
    if (stdout.length > MAX_ANSWER) return `gave an answer longer than ${MAX_ANSWER} characters`;
    try {
      doc = fieldsOrNull(JSON.parse(stdout));
    } catch (e) {
      return `gave an answer that is not JSON (${e instanceof Error ? e.message : String(e)})`;
    }
  }
  // Only for a prompt are plain words meant for the model.
  if (!doc) return event === "UserPromptSubmit" && stdout ? { context: stdout.slice(0, MAX_CHARS) } : {};
  const own = fieldsOrNull(doc.hookSpecificOutput) ?? {};
  const word = (...values: unknown[]) => values.find((v): v is string => typeof v === "string" && v.trim() !== "")?.slice(0, MAX_CHARS);
  const reason = word(own.permissionDecisionReason, doc.reason, doc.stopReason) ?? "the hook gave no reason";
  const context = word(own.additionalContext);
  const said: Said = context ? { context } : {};
  // `continue: false` ends the work: at the end of a turn that is what happens anyway.
  if (doc.continue === false) return event === "Stop" ? said : { ...said, block: reason };
  const decision = event === "PreToolUse" ? (own.permissionDecision ?? doc.decision) : doc.decision;
  if (decision !== undefined && decision !== null && !DECISIONS.some((d) => d === decision)) return `decided ${JSON.stringify(decision).slice(0, 100)}, which is not one of ${DECISIONS.join(", ")}`;
  if (decision === "deny" || decision === "block") return { ...said, block: reason };
  if (event !== "PreToolUse") return said;
  return { ...said, ...(decision === "ask" ? { ask: reason } : {}), ...(decision === "allow" || decision === "approve" ? { allow: true } : {}), ...(fieldsOrNull(own.updatedInput) ? { input: own.updatedInput } : {}) };
}

type Ended = { /** Null: stopped before its end. */ code: number | null; stdout: string; stderr: string };

async function execute(hook: HookCommand, input: string, o: { cwd: string; env: Record<string, string>; signal: AbortSignal }): Promise<Ended> {
  const shell = shellCall(hook.command);
  const proc = Bun.spawn(shell.argv, { cwd: o.cwd, env: { ...o.env, ...shell.env }, stdin: "pipe", stdout: "pipe", stderr: "pipe", ...OWN_GROUP });
  beginGroup(proc.pid);
  let stopped = false;
  const stop = () => {
    stopped = true;
    // Also what it started.
    signalGroup(proc.pid, "SIGKILL");
  };
  const timer = setTimeout(stop, Math.max(0.05, hook.timeout ?? TIMEOUT_S) * 1000);
  o.signal.addEventListener("abort", stop, { once: true });
  if (o.signal.aborted) stop();
  const collect = (stream: ReadableStream<Uint8Array>, max: number) => {
    const got = { text: "", done: Promise.resolve() };
    const decoder = new TextDecoder();
    got.done = (async () => {
      const reader = stream.getReader();
      for (let r = await reader.read(); !r.done; r = await reader.read()) if (got.text.length <= max) got.text += decoder.decode(r.value, { stream: true });
    })().catch(() => {});
    return got;
  };
  const out = collect(proc.stdout, MAX_ANSWER), err = collect(proc.stderr, MAX_CHARS);
  try {
    // A hook that does not read its input closes the pipe; that is its right.
    await Promise.resolve(proc.stdin.write(input)).then(() => proc.stdin.end()).catch(() => {});
    const code = await proc.exited;
    // Something it left running may hold the pipes open for ever.
    await Promise.race([Promise.all([out.done, err.done]), Bun.sleep(300)]);
    return { code: stopped ? null : code, stdout: out.text.trim(), stderr: err.text.trim().slice(0, MAX_CHARS) };
  } finally {
    clearTimeout(timer);
    o.signal.removeEventListener("abort", stop);
    // Lets go of the group when nothing of it is left.
    signalGroup(proc.pid, 0);
  }
}
