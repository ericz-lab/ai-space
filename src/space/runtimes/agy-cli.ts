import { AgyLive, agyLiveFingerprint, readAgyTranscript } from "./agy-live.ts";
import { LivePool, runApart } from "./live.ts";
import { pumpLines, quiet, spawnCollect } from "./process.ts";
import { clipOutput } from "./tool-text.ts";
import { SESSION_ID_RE } from "./transcripts.ts";
import { CHAT_EFFORTS, Unsupported, type AgyCliSpec, type AgentOutcome, type ChatCallbacks, type ChatTurn, type RuntimeAdapter, type Usage } from "./types.ts";

/**
 * Antigravity CLI (`agy`) as a local runtime: supports `agent` (scheduler tasks
 * via headless `agy --input-format stream-json --output-format stream-json`) and
 * `chat` (live interactive turns via `agy acp`, or one-shot headless stream-json).
 *
 * Intentionally does NOT implement `complete` (`capabilities.complete = false`):
 * Google Antigravity's Terms of Service explicitly permit wrapping the unmodified
 * harness via ACP or running headless CLI agent tasks, while prohibiting
 * repurposing the harness as a raw model proxy / inference backend.
 */

/**
 * Default Agent Mode (ask before edits and commands) as `--settings` spells it:
 * the empty string, which `/config` also saves to settings.json. The CLI rejects
 * `"default"` there ("unrecognized value"); only ACP's `session/set_mode` takes
 * the id `default`.
 */
const DEFAULT_SETTINGS_READONLY = JSON.stringify({ agentMode: "" });

/** Permission flags for headless `agy`: absent stays in Default mode rather than `auto`. */
export function agyPermissionArgs(mode: string | undefined): string[] {
  if (mode === "bypassPermissions") return ["--dangerously-skip-permissions"];
  if (mode === "acceptEdits") return ["--mode", "accept-edits"];
  if (mode === "plan") return ["--mode", "plan"];
  return ["--settings", DEFAULT_SETTINGS_READONLY];
}

/** Arguments for headless streaming `agy` (`runAgent` and one-shot `chat`). */
export function agyStreamArgs(opts: { model?: string; effort?: string; permissionMode?: string; sessionId?: string }): string[] {
  const args = [
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--disable-slash-commands",
    ...agyPermissionArgs(opts.permissionMode),
  ];
  if (opts.model) args.push("--model", opts.model);
  if (opts.effort && (CHAT_EFFORTS as readonly string[]).includes(opts.effort)) args.push("--effort", opts.effort);
  if (opts.sessionId) args.push("--conversation", opts.sessionId);
  return args;
}

/** One NDJSON user prompt line for `agy --input-format stream-json`. */
export function agyUserLine(content: string): string {
  return JSON.stringify({ event: "user", message: { content } }) + "\n";
}

// ---------------------------------------------------------------- events

type AgyUsageRaw = {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
};

type AgyToolInfo = {
  name?: string;
  parameters?: unknown;
  output?: string;
  error?: { type?: string; message?: string };
};

type AgyStepUpdate = {
  conversation_id?: string;
  step_index?: number;
  state?: string;
  step_type?: string;
  tool_name?: string;
  text_delta?: string;
  tool_info?: AgyToolInfo;
};

type AgyResultPayload = {
  conversation_id?: string;
  status?: string;
  response?: string;
  error?: string;
  usage?: AgyUsageRaw;
};

type AgyStreamEvent = {
  event?: string;
  conversation_id?: string;
  init?: { cwd?: string; model?: string; permission_mode?: string };
  step_update?: AgyStepUpdate;
  result?: AgyResultPayload;
};

export type ParsedAgyRun = {
  sessionId?: string;
  status?: string;
  text?: string;
  error?: string;
  usage?: Usage;
  done: boolean;
};

function parseLine(line: string): AgyStreamEvent | undefined {
  if (!line.trim()) return undefined;
  try {
    const ev = JSON.parse(line) as AgyStreamEvent;
    return ev && typeof ev === "object" ? ev : undefined;
  } catch {
    return undefined;
  }
}

export function parseAgyUsage(raw: AgyUsageRaw | undefined): Usage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const inputTokens = typeof raw.input_tokens === "number" ? raw.input_tokens : 0;
  const outputTokens = typeof raw.output_tokens === "number" ? raw.output_tokens : 0;
  const cacheReadTokens = typeof raw.cache_read_tokens === "number" ? raw.cache_read_tokens : 0;
  if (!inputTokens && !outputTokens && !cacheReadTokens) return undefined;
  return { inputTokens, cacheWriteTokens: 0, cacheReadTokens, outputTokens };
}

/** Fold the NDJSON events of one headless `agy` run into its result, session id and usage. */
export function parseAgyStream(stdout: string): ParsedAgyRun {
  const out: ParsedAgyRun = { done: false };
  const chunks: string[] = [];
  for (const line of stdout.split("\n")) {
    const ev = parseLine(line);
    if (!ev) continue;
    if (ev.event === "init" && typeof ev.conversation_id === "string") {
      out.sessionId = ev.conversation_id;
    } else if (ev.event === "step_update" && ev.step_update) {
      if (typeof ev.step_update.conversation_id === "string") out.sessionId ??= ev.step_update.conversation_id;
      if (ev.step_update.step_type === "agent_response" && typeof ev.step_update.text_delta === "string") {
        chunks.push(ev.step_update.text_delta);
      }
    } else if (ev.event === "result" && ev.result) {
      out.done = true;
      if (typeof ev.result.conversation_id === "string" && ev.result.conversation_id) out.sessionId = ev.result.conversation_id;
      if (typeof ev.result.status === "string") out.status = ev.result.status;
      if (typeof ev.result.response === "string") out.text = ev.result.response.trim();
      if (typeof ev.result.error === "string" && ev.result.error) out.error = ev.result.error;
      const u = parseAgyUsage(ev.result.usage);
      if (u) out.usage = u;
    }
  }
  if (!out.text && chunks.length) out.text = chunks.join("").trim();
  return out;
}

/** What `translateAgyEvent` carries from one line to the next. */
type AgyStreamState = { sid?: string; failed?: string; seenTools: Set<string>; /** reply text streamed since the last tool call */ text?: string };

/**
 * The reply text streamed so far as one whole `assistant` message (none when there is
 * none), clearing it: Claude Code's `stream-json` sends its text deltas, then the message.
 */
function flushAgyText(state: AgyStreamState): string[] {
  const text = state.text;
  state.text = "";
  return text ? [JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } })] : [];
}

/**
 * Translate one headless `agy` `stream-json` line into Claude Code's `stream-json`
 * shapes that the panel reads. A text delta is a piece of one message, often cut
 * mid-line or mid-word, so it goes out as a `stream_event` delta and the message
 * whole before the next tool call or the result: the panel reads each `assistant`
 * message as a paragraph of its own.
 */
export function translateAgyEvent(line: string, state: AgyStreamState): string[] {
  const ev = parseLine(line);
  if (!ev) return [];
  if (ev.event === "init") {
    const sid = ev.conversation_id;
    if (sid) state.sid = sid;
    return [JSON.stringify({ type: "system", subtype: "init", ...(sid ? { session_id: sid } : {}), ...(ev.init?.cwd ? { cwd: ev.init.cwd } : {}), ...(ev.init?.model ? { model: ev.init.model } : {}) })];
  }
  if (ev.event === "step_update" && ev.step_update) {
    const u = ev.step_update;
    if (u.conversation_id && !state.sid) state.sid = u.conversation_id;
    if (u.step_type === "agent_response" && typeof u.text_delta === "string" && u.text_delta) {
      state.text = (state.text ?? "") + u.text_delta;
      return [JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: u.text_delta } } })];
    }
    if (u.step_type === "tool" && u.tool_info) {
      const id = `agy-step-${u.step_index ?? 0}`;
      const out: string[] = flushAgyText(state);
      if (!state.seenTools.has(id)) {
        state.seenTools.add(id);
        out.push(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name: u.tool_info.name ?? u.tool_name ?? "tool", input: u.tool_info.parameters ?? {} }] } }));
      }
      if (u.state === "DONE") {
        const err = u.tool_info.error;
        const content = err ? (err.message ?? JSON.stringify(err)) : (u.tool_info.output ?? "");
        out.push(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: Boolean(err), content: clipOutput(content, 12_000) }] } }));
      }
      return out;
    }
    return [];
  }
  if (ev.event === "result" && ev.result) {
    const r = ev.result;
    if (r.conversation_id) state.sid = r.conversation_id;
    const isError = r.status !== "SUCCESS";
    if (isError) state.failed = r.error || `Antigravity CLI finished with status ${r.status ?? "ERROR"}`;
    return [...flushAgyText(state), JSON.stringify({ type: "result", ...(state.sid ? { session_id: state.sid } : {}), is_error: isError, result: isError ? state.failed : (r.response ?? "") })];
  }
  return [];
}

// ---------------------------------------------------------------- adapter

export function createAgyCli(spec: AgyCliSpec): RuntimeAdapter {
  const bin = spec.bin.length ? spec.bin : ["agy"];
  const live = new LivePool({ fingerprint: agyLiveFingerprint, unused: (sid, turn) => forgetAgyConversation(bin, turn, sid) });

  return {
    name: spec.name,
    kind: "agy-cli",
    backend: "local",
    capabilities: { complete: false, agent: true, chat: true },

    complete: () => Promise.reject(new Unsupported(spec.name, "completions")),

    async runAgent(run): Promise<AgentOutcome> {
      const args = [...bin, ...agyStreamArgs({ model: run.model, permissionMode: run.permissionMode })];
      const r = await spawnCollect(args, { cwd: run.cwd, env: run.env, stdin: agyUserLine(run.prompt), signal: run.signal });
      const output = [r.stdout, r.stderr].filter(Boolean).join("\n--- stderr ---\n");
      if (r.timedOut || r.aborted) return { ok: false, error: "timed out", output, timedOut: true, backend: "local" };
      const parsed = parseAgyStream(r.stdout);
      const base = { output, ...(parsed.usage ? { usage: parsed.usage } : {}), timedOut: false, backend: "local" as const };
      if (r.code !== 0) return { ok: false, error: parsed.error ?? `exit code ${r.code}`, ...base };
      if (parsed.error) return { ok: false, error: parsed.error, ...base };
      if (parsed.status && parsed.status !== "SUCCESS") return { ok: false, error: `status: ${parsed.status}`, ...base };
      return { ok: true, ...(parsed.text !== undefined ? { text: parsed.text } : {}), ...base };
    },

    chat(turn, cb) {
      if (turn.aside) {
        let copy: string | undefined;
        return runApart(turn, {
          ...cb,
          onSession: (sid) => {
            copy = sid;
            cb.onSession?.(sid);
          },
          onFinish: (error) => {
            if (copy && copy !== turn.sessionId) forgetAgyConversation(bin, turn, copy);
            cb.onFinish(error);
          },
        }, new AgyLive({ bin, turn }));
      }
      if (turn.interactive) {
        return live.run(turn, cb, () => new AgyLive({ bin, turn }));
      }
      if (turn.images?.length) {
        queueMicrotask(() => cb.onFinish("Antigravity CLI only accepts images in interactive live chat"));
        return { kill: () => {} };
      }
      return chatStream(bin, turn, cb);
    },

    warm: (turn) => live.warm(turn, () => new AgyLive({ bin, turn })),

    closeLive: () => live.closeAll(),
    retireLive: () => live.retire(),

    transcript: (cwd, sid) => readAgyTranscript(bin, cwd, sid),
  };
}

/** Delete a conversation nobody wrote in, or a side question's copy of one: the CLI stores both at once. Best effort. */
function forgetAgyConversation(bin: string[], turn: ChatTurn, id: string): void {
  if (!SESSION_ID_RE.test(id)) return;
  try {
    Bun.spawn([...bin, "conversations", "clean", "--yes", id], { cwd: turn.cwd, env: turn.env ?? process.env, stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
  } catch {
    /* it stays in the CLI's own list */
  }
}

function chatStream(bin: string[], turn: ChatTurn, cb: ChatCallbacks): { kill: () => void } {
  let proc: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined;
  let killed = false;
  const prompt = turn.systemPrompt && !turn.sessionId ? `${turn.systemPrompt}\n\n${turn.message}` : turn.message;
  const args = [...bin, ...agyStreamArgs({ model: turn.model, effort: turn.effort, permissionMode: turn.permissionMode, sessionId: turn.sessionId })];
  try {
    proc = Bun.spawn(args, { cwd: turn.cwd, env: turn.env ?? process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    quiet(proc.stdin.write(agyUserLine(prompt)));
    quiet(proc.stdin.end());
  } catch (e) {
    queueMicrotask(() => cb.onFinish(`could not start Antigravity CLI: ${(e as Error).message}`));
    return { kill: () => {} };
  }
  const state: AgyStreamState = { seenTools: new Set() };
  let sessionReported = false;
  const stderrPromise = new Response(proc.stderr).text();
  void pumpLines(proc.stdout, (line) => {
    for (const out of translateAgyEvent(line, state)) {
      if (state.sid && !sessionReported) {
        sessionReported = true;
        cb.onSession?.(state.sid);
      }
      cb.onEvent(out);
    }
  })
    .then(async () => {
      const code = await proc!.exited;
      const stderr = (await stderrPromise).trim();
      for (const out of flushAgyText(state)) cb.onEvent(out);
      if (killed) return cb.onFinish("stopped");
      if (state.failed) return cb.onFinish(state.failed);
      if (code !== 0) return cb.onFinish((stderr || `Antigravity CLI exited with ${code}`).slice(-800));
      cb.onFinish(null);
    })
    .catch((e) => {
      cb.onFinish(killed ? "stopped" : `could not read Antigravity CLI output: ${(e as Error).message}`);
    });
  return {
    kill: () => {
      killed = true;
      try {
        proc?.kill();
      } catch {
        /* already exited */
      }
    },
  };
}
