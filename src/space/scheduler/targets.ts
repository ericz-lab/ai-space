import type { PriceBasis } from "../runtimes/types.ts";
import { join } from "node:path";
import type { RuntimeRegistry } from "../runtimes/registry.ts";
import { spawnCollect } from "../runtimes/process.ts";
import { eventEnv, eventPayload, eventPromptSection } from "./events.ts";
import type { RunStatus, RunTrigger, SpaceEvent, Target } from "./types.ts";
import { hostShell } from "../host-tools.ts";

/**
 * Target runners: turn a task's target into one execution with a timeout.
 *
 * Every runner returns a RunResult and never throws. `output` is truncated so
 * it can be stored with the run record. Command and agent targets run inside
 * the app directory with the app's `.env` merged into the environment.
 *
 * A run started by events carries them: http targets get `event` / `events`
 * merged into a JSON body (and `x-space-trigger` always), commands and agents
 * get `SPACE_TRIGGER`, `SPACE_EVENT`, `SPACE_EVENTS`, and an agent prompt ends
 * with an "Events" section.
 */

export type RunResult = {
  status: RunStatus;
  error?: string;
  output?: string;
  /** Agent targets: what the runtime reported about the model call, for the model ledger. */
  usage?: { inputTokens: number; cacheWriteTokens: number; cacheReadTokens: number; outputTokens: number };
  costUsd?: number;
  /** Through the built-in model gateway: each answer, for the ledger to price again (docs/model-gateway.md#prices). */
  priceBasis?: PriceBasis;
  promptChars?: number;
  /** Agent targets: where the runtime ran (`local`, `ssh:<host>`), for the ledger. */
  backend?: string;
  runtime?: string;
  model?: string;
};

export type RunContext = {
  /** App directory; default cwd for command/agent targets and base for prompt paths. */
  appDir?: string;
  /** Extra variables for command/agent targets, layered over the app's `.env` (storage's space.env). */
  env?: Record<string, string>;
  /** The app's declared `service.port`: `PORT` for its tasks, as its service sees it. */
  port?: number;
  signal: AbortSignal;
  /** Why the run started; default schedule. */
  trigger?: RunTrigger;
  /** Events delivered with this run, oldest first. */
  events?: SpaceEvent[];
  /** The configured runtimes; an agent target names one of them. Absent = agent targets fail. */
  runtimes?: RuntimeRegistry;
  /** How long an http target on this machine waits for a service that refuses connections; default SERVICE_START_GRACE_MS. */
  startGraceMs?: number;
  /** How often it tries again within that grace; default SERVICE_START_POLL_MS. */
  startPollMs?: number;
};

const MAX_OUTPUT_CHARS = 4000;

export function truncate(text: string, max = MAX_OUTPUT_CHARS): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max)}\n…(${t.length - max} more chars)` : t;
}

export async function runTarget(target: Target, ctx: RunContext): Promise<RunResult> {
  try {
    switch (target.kind) {
      case "http":
        return await runHttp(target, ctx);
      case "command":
        return await runCommand(target, ctx);
      case "agent":
        return await runAgent(target, ctx);
      default:
        return { status: "error", error: `unknown target kind: ${String((target as { kind: unknown }).kind)}` };
    }
  } catch (e) {
    const err = e as Error;
    if (ctx.signal.aborted || err.name === "TimeoutError" || err.name === "AbortError") {
      return { status: "error", error: "timed out" };
    }
    return { status: "error", error: err.message ?? String(e) };
  }
}

// ---------------------------------------------------------------- http

async function runHttp(target: Extract<Target, { kind: "http" }>, ctx: RunContext): Promise<RunResult> {
  const vars = await placeholderEnv(ctx.appDir, ctx);
  const headers: Record<string, string> = { "x-space-trigger": ctx.trigger ?? "schedule" };
  for (const [k, v] of Object.entries(target.headers ?? {})) headers[k] = interpolate(v, vars);
  if (target.model) {
    for (const key of Object.keys(headers)) if (key.toLowerCase() === "x-space-model") delete headers[key];
    headers["x-space-model"] = target.model;
  }
  let body: string | undefined;
  const events = ctx.events ?? [];
  // Events ride along in the JSON body. A string body is the app's own format and is sent as is.
  const merged =
    events.length && target.method !== "GET" && (target.body === undefined || (typeof target.body === "object" && target.body !== null && !Array.isArray(target.body)))
      ? { ...((target.body as Record<string, unknown> | undefined) ?? {}), event: eventPayload(events[events.length - 1]!), events: events.map(eventPayload) }
      : target.body;
  if (merged !== undefined && target.method !== "GET") {
    body = typeof merged === "string" ? interpolate(merged, vars) : JSON.stringify(merged);
    if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
      headers["content-type"] = "application/json";
    }
  }
  // Long-running jobs can be silent for minutes. The scheduler's signal owns the
  // deadline; Bun's shorter connection idle timeout must not end the wait early.
  // Jobs are infrequent and may hit a busy application's expired idle connection.
  // Start a fresh connection; retrying a dropped POST could execute a job twice.
  const res = await fetchWhileStarting(interpolate(target.url, vars), { method: target.method, headers, body, signal: ctx.signal, timeout: false, keepalive: false }, ctx.signal, ctx.startGraceMs ?? SERVICE_START_GRACE_MS, ctx.startPollMs ?? SERVICE_START_POLL_MS);
  const raw = await res.text();
  const text = truncate(raw);
  if (!res.ok) return { status: "error", error: `HTTP ${res.status}`, output: text };
  // Light protocol: a 2xx JSON body may carry its own verdict, e.g. an app that
  // skipped a round because the previous one is still running.
  const verdict = parseVerdict(raw);
  if (verdict) return { status: verdict.status, error: verdict.error, output: text };
  return { status: "ok", output: text };
}

/**
 * How long an http target on this machine waits for a refused connection to open: an app's service
 * that was just started (a new app's sync starts it and its interval task in the same moment) or is
 * restarting for a deploy. A refused connection carried no request, so trying again cannot run a job twice.
 */
export const SERVICE_START_GRACE_MS = 30_000;
const SERVICE_START_POLL_MS = 250;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** The `code` of Bun's fetch error for a refused connection: `ECONNREFUSED` since Bun 1.4, `ConnectionRefused` before. */
const REFUSED = new Set(["ECONNREFUSED", "ConnectionRefused"]);

async function fetchWhileStarting(url: string, init: BunFetchRequestInit, signal: AbortSignal, graceMs: number, pollMs: number): Promise<Response> {
  const local = (() => { try { return LOOPBACK.has(new URL(url).hostname); } catch { return false; } })();
  const deadline = Date.now() + graceMs;
  for (;;) {
    try {
      return await fetch(url, init);
    } catch (e) {
      if (!REFUSED.has((e as { code?: string }).code ?? "") || !local || signal.aborted) throw e;
      if (Date.now() >= deadline) throw new Error(`nothing listening at ${new URL(url).host} after ${Math.round(graceMs / 1000)} s: is the app's service running?`);
      await Bun.sleep(pollMs);
    }
  }
}

function parseVerdict(raw: string): { status: RunStatus; error?: string } | undefined {
  try {
    const v = JSON.parse(raw) as { status?: unknown; error?: unknown };
    if (v?.status === "ok" || v?.status === "error" || v?.status === "skipped") {
      return { status: v.status, error: typeof v.error === "string" ? v.error : undefined };
    }
  } catch {
    /* not JSON */
  }
  return undefined;
}

// ---------------------------------------------------------------- command / agent

async function runCommand(target: Extract<Target, { kind: "command" }>, ctx: RunContext): Promise<RunResult> {
  const cwd = target.cwd ?? ctx.appDir ?? process.cwd();
  const vars = { ...(await placeholderEnv(cwd, ctx)), ...(target.env ?? {}) };
  const env = { ...vars, ...eventEnv(ctx.trigger ?? "schedule", ctx.events ?? []), ...(target.model ? { SPACE_TASK_MODEL: target.model } : {}) };
  // ${VAR} placeholders resolve from the same environment as http targets,
  // so machine-specific paths (a venv python, a token) stay out of the manifest.
  // Event data is another app's or a peer's text: it reaches the command as the
  // SPACE_EVENT variables the shell expands, never spliced into the command text.
  const r = await spawnCollect([hostShell("sh"), "-c", interpolate(target.command, vars)], { cwd, env, signal: ctx.signal });
  const output = truncate(joinOutput(r.stdout, r.stderr));
  if (r.aborted || r.timedOut) return { status: "error", error: "timed out", output };
  if (r.code !== 0) return { status: "error", error: `exit code ${r.code}`, output };
  return { status: "ok", output };
}

/**
 * An agent task runs on the runtime the target names, in the app directory,
 * with the prompt file (plus the events section) on stdin. The runtime's own
 * system prompt and tools apply: this is a coding agent at work, not a
 * one-shot answer. What it reported about the model call travels in the
 * result for the ledger.
 */
async function runAgent(target: Extract<Target, { kind: "agent" }>, ctx: RunContext): Promise<RunResult> {
  const selected = target.model && ctx.runtimes ? ctx.runtimes.resolve(target.model.includes("/") ? target.model : `${target.runtime}/${target.model}`) : undefined;
  const runtime = selected?.runtime ?? ctx.runtimes?.get(target.runtime);
  if (!runtime) return { status: "error", error: `runtime ${target.runtime} is not configured` };
  if (!runtime.capabilities.agent) return { status: "error", error: `runtime ${target.runtime} does not run agent tasks` };
  const cwd = target.cwd ?? ctx.appDir ?? process.cwd();
  const promptPath = target.prompt.startsWith("/") ? target.prompt : join(cwd, target.prompt);
  const promptFile = Bun.file(promptPath);
  if (!(await promptFile.exists())) return { status: "error", error: `prompt file not found: ${promptPath}` };
  const prompt = (await promptFile.text()) + (ctx.events?.length ? eventPromptSection(ctx.events) : "");
  const env = { ...process.env, ...(await loadAppEnv(cwd)), ...(ctx.env ?? {}), ...eventEnv(ctx.trigger ?? "schedule", ctx.events ?? []), ...(target.verify ? { SPACE_AGENT_VERIFICATION: "1" } : {}) };
  const r = await runtime.runAgent({
    prompt, cwd, env, model: selected?.model ?? target.model, signal: ctx.signal,
    ...(target.permissionMode ? { permissionMode: target.permissionMode } : {}), ...(target.tools?.length ? { allowedTools: target.tools } : {}),
  });
  const base = { runtime: runtime.name, model: selected?.model ?? target.model, promptChars: prompt.length, backend: r.backend, ...(r.usage ? { usage: r.usage } : {}), ...(r.costUsd !== undefined ? { costUsd: r.costUsd } : {}), ...(r.priceBasis ? { priceBasis: r.priceBasis } : {}) };
  if (!r.ok) return { status: "error", error: r.error ?? "failed", output: truncate(r.output), ...base };
  const answer = r.text ?? r.output;
  if (target.verify) {
    const checked = await spawnCollect([hostShell("sh"), "-c", target.verify], { cwd, env, stdin: answer, signal: ctx.signal });
    const output = truncate(joinOutput(answer, joinOutput(checked.stdout, checked.stderr)));
    if (checked.aborted || checked.timedOut) return { status: "error", error: "verification timed out", output, ...base };
    if (checked.code !== 0) return { status: "error", error: `verification failed (exit ${checked.code}): ${truncate(checked.stderr || checked.stdout, 500)}`, output, ...base };
    return { status: "ok", output, ...base };
  }
  return { status: "ok", output: truncate(answer), ...base };
}

function joinOutput(stdout: string, stderr: string): string {
  return [stdout, stderr].filter(Boolean).join("\n--- stderr ---\n");
}

// ---------------------------------------------------------------- env helpers

/**
 * What an app's http and command tasks see: the scheduler's environment, the
 * app's `.env`, the space's variables for the app (`space.env`), and `PORT`
 * when the app declares a service, so `http://127.0.0.1:${PORT}/...` reaches it.
 */
async function placeholderEnv(dir: string | undefined, ctx: RunContext): Promise<Record<string, string | undefined>> {
  return {
    ...process.env,
    ...(dir ? await loadAppEnv(dir) : {}),
    ...(ctx.env ?? {}),
    ...(ctx.port !== undefined ? { PORT: String(ctx.port) } : {}),
  };
}

/** Resolve `${VAR}` and `${VAR:-default}`, by default from the scheduler's own environment. */
export function interpolate(text: string, env: Record<string, string | undefined> = process.env): string {
  return text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, name: string, def?: string) => {
    const v = env[name];
    if (v !== undefined && v !== "") return v;
    if (def !== undefined) return def;
    throw new Error(`missing environment variable ${name}`);
  });
}

/** Minimal dotenv reader for an app's `.env`; missing file yields {}. */
export async function loadAppEnv(dir: string): Promise<Record<string, string>> {
  const file = Bun.file(join(dir, ".env"));
  if (!(await file.exists())) return {};
  const out: Record<string, string> = {};
  for (const raw of (await file.text()).split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/, "");
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}
