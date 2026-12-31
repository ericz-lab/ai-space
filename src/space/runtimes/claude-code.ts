import { randomBytes } from "node:crypto";
import { apiCost } from "./anthropic-api.ts";
import { TurnShares } from "./claude-figures.ts";
import { ClaudeSettingsFiles } from "./claude-settings.ts";
import { ClaudeLive, addDirArgs } from "./claude-live.ts";
import { claudeCliArgs, claudeConversation, claudeHeld } from "./cli-handoff.ts";
import { liveFingerprint, LivePool } from "./live.ts";
import { type Fields, fieldsOrNull } from "../decode.ts";
import type { GatewayLink } from "../gateway/types.ts";
import { gatewayFigures } from "../gateway/trace.ts";
import { gatewayModelGone } from "./gateway-models.ts";
import { GATEWAY_CALLER_KEY, gatewayClaudeEnv, gatewayClaudeSettings, overGatewayTiers } from "./gateway-env.ts";
import { pastNpmShim } from "./npm-shim.ts";
import { endProcess, folderThere, pumpLines, sendInput, spawnCollect, type SpawnResult } from "./process.ts";
import { ustar } from "./tar.ts";
import { readClaudeTranscript } from "./transcripts.ts";
import { assertCompletionMode, CHAT_EFFORTS, FILE_NAME_PATTERN, PERMISSION_MODES, SSH_HOST_PATTERN, type AgentOutcome, type AgentRun, type Backend, type ChatCallbacks, type ChatTurn, type ClaudeCodeSpec, type CompleteFile, type CompleteInput, type CompleteOutcome, type OnDelta, type RuntimeAdapter, type TierModels, type Usage } from "./types.ts";

/**
 * Claude Code as a runtime. Three operations, one CLI:
 *
 *   complete   `claude -p --output-format json`, started lean (below), the prompt on stdin;
 *              over ssh when the spec names a host, borrowing that machine's login. A caller
 *              that wants the text as it is produced gets `stream-json` instead and the
 *              text deltas as they come; the result envelope is the stream's last line
 *   agent      `claude -p --output-format json` in the app directory with the CLI's own
 *              system prompt and tools, the prompt file on stdin; always local
 *   chat       `claude -p <message> --output-format stream-json`, events forwarded as is;
 *              `--resume <sid>` for continuity; always local. An interactive turn goes to the
 *              conversation's live process instead (`claude-live.ts`)
 *
 * Why `complete` is started lean: left alone, `claude -p` sends its own system
 * prompt, every built-in tool's description, the MCP servers of the machine and
 * the CLAUDE.md files it finds, measured at 24K tokens ahead of a one-line
 * prompt. `--system-prompt` replaces the prompt, `--tools ""` drops the tool
 * set, `--strict-mcp-config` drops the servers; the same prompt then costs 393
 * tokens. A call that asks for tools gets exactly those and nothing else.
 * Thinking is the other fixed cost. A request's `thinking` cap becomes
 * `MAX_THINKING_TOKENS` in the runtime's environment. Claude Code applies it
 * only to models with a fixed thinking budget; on Opus 5.5, Sonnet 5.5,
 * Haiku 5.5 and the Fable models it has no effect (0 included) and the effort
 * level decides how much they think. `complete` passes no effort, so those
 * models run at the CLI's default.
 *
 * Files (the chat service's image attachments) are opened by the CLI's Read
 * tool: the call gets `Read` among its tools and a note at the end of the
 * prompt naming each file and where it is. Locally that is the path the
 * caller gave. Over ssh the bytes travel on the same stdin as the prompt:
 * one tar archive (tar.ts), which the remote command unpacks into a directory
 * of its own; it then runs the CLI and removes the directory.
 *
 * The CLI answers with one json envelope: the text under `result`, token counts
 * under `usage`, its own cost figure; `is_error` marks a failed run, and its
 * `result` is the reason the caller sees, whether the CLI exited 0 or not (a
 * lapsed login exits 1 with nothing on stderr). An older CLI answering in plain
 * text still works, with no usage recorded (nothing is estimated).
 */

export { PERMISSION_MODES };

/** `own`: the runtime of the gateway's own models (gateway-models.ts), whose every call goes to the one model the turn names. */
export function createClaudeCode(spec: ClaudeCodeSpec & { models?: TierModels }, deps: { gateway?: GatewayLink; own?: boolean; settings?: ClaudeSettingsFiles } = {}): RuntimeAdapter {
  const sshHost = spec.sshHost?.trim() ?? "";
  if (sshHost && !SSH_HOST_PATTERN.test(sshHost)) throw new Error(`runtime ${spec.name}: ssh host is not a host name: ${sshHost}`);
  if (sshHost && (spec.gatewayUrl || spec.gateway)) throw new Error(`runtime ${spec.name}: a runtime that answers through a model gateway runs on this machine, not over ssh`);
  const cli = spec.bin.length ? spec.bin : ["claude"];
  const backend: Backend = sshHost ? `ssh:${sshHost}` : "local";
  const space = spec.gateway === "space";
  // The pool and the process must name a conversation the same way, or no turn ever finds its process.
  const fingerprint = space ? gatewayFingerprint : liveFingerprint;
  const live = new LivePool({ fingerprint });
  const settingsFiles = deps.settings ?? new ClaudeSettingsFiles();

  /**
   * How one process reaches its model gateway (docs/model-gateway.md): the address
   * runtimes.yaml names and the caller key, or the built-in gateway's loopback address and a token issued for this process alone.
   * The same variables go in its environment and, read per call so a pin saved in Settings
   * applies, as `--settings`, which outranks the user's ~/.claude/settings.json. Nothing else.
   * `open` is called for a process that does start; `done` when it ended, for the settings file that holds its token.
   */
  type Command = { bin: string[]; done: () => void };
  type Route = { env: (base: Record<string, string | undefined> | undefined) => Record<string, string | undefined> | undefined; open: () => Command; run?: string };
  const plain = (bin: string[]) => () => ({ bin, done: () => {} });
  const route = (model?: string): Route | { error: string } => {
    if (spec.gatewayProblem) return { error: `runtime ${spec.name}: ${spec.gatewayProblem}` };
    const other = spec.gatewayUrl;
    if (other) return { env: (b) => gatewayClaudeEnv(other, GATEWAY_CALLER_KEY, spec.models, b ?? process.env), open: plain([...cli, "--settings", gatewayClaudeSettings(other, GATEWAY_CALLER_KEY, spec.models)]) };
    if (!space) return { env: (b) => b, open: plain(cli) };
    const link = deps.gateway;
    const url = link?.base();
    if (!link || !url) return { error: `runtime ${spec.name} answers through the built-in model gateway, which is off: ${link?.problem() ?? "this space has none"}` };
    if (deps.own && !model) return { error: gatewayModelGone("its model") };
    const grant = link.issue();
    const opts = { fill: true, extra: SPACE_GATEWAY_ENV };
    // Its own pin, else the gateway's tier, else (fill) the nearest of those: read per process, so a tier saved in Settings applies.
    // A model the person picked by name stands behind every alias too: the CLI's background calls go to it, never to another provider or a dearer model.
    const tiers = deps.own ? { basic: model } : overGatewayTiers(spec.models, link.tiers());
    const open = () => {
      const file = settingsFiles.write(gatewayClaudeSettings(url, grant.token, tiers, opts));
      return { bin: [...cli, "--settings", file.path], done: file.remove };
    };
    return { env: (b) => gatewayClaudeEnv(url, grant.token, tiers, b ?? process.env, opts), open, run: grant.run };
  };
  const openLive = (r: Route, turn: ChatTurn, priced?: (line: string) => string) => {
    const cmd = r.open();
    try {
      const proc = new ClaudeLive(cmd.bin, turn, chatExtraArgs(spec), undefined, fingerprint, priced);
      void proc.whenExited.finally(cmd.done);
      return proc;
    } catch (e) {
      cmd.done();
      throw e;
    }
  };

  return {
    name: spec.name,
    kind: "claude-code",
    backend,
    capabilities: { complete: !deps.own, agent: !deps.own, chat: true },

    async complete(input, signal, onDelta) {
      assertCompletionMode(input);
      const stream = onDelta !== undefined;
      const badName = input.files?.find((f) => !FILE_NAME_PATTERN.test(f.name));
      if (badName) return { ok: false, error: `file name not allowed: ${badName.name}`, backend };
      if (sshHost) {
        let blobs: FileBlob[];
        try {
          blobs = await readFiles(input.files ?? []);
        } catch (e) {
          return { ok: false, error: `could not read a file: ${(e as Error).message}`, backend };
        }
        const remote = remoteCommand(cli, input, stream, blobs);
        if ("bad" in remote) return { ok: false, error: `argument not allowed over ssh: ${remote.bad}`, backend };
        const stdin = remote.spool ? remote.spool.archive : input.prompt;
        return runCompletion(["ssh", "-o", "BatchMode=yes", sshHost, `bash -lc '${remote.command}'`], input, stdin, backend, signal, onDelta);
      }
      const r = route(input.model);
      if ("error" in r) return { ok: false, error: r.error, backend };
      const cmd = r.open();
      const outcome = await runCompletion(cliArgs(cmd.bin, input, stream), input, input.prompt + filesNote(input.files ?? [], (f) => f.path), "local", signal, onDelta, r.env(process.env)).finally(cmd.done);
      if (r.run) return servedFromTrace(outcome, deps.gateway!, r.run);
      return spec.gatewayUrl ? { ...outcome, costUsd: namedModelCost(input.model, outcome.usage) } : outcome;
    },

    async runAgent(run) {
      const r = route(run.model);
      if ("error" in r) return { ok: false, error: r.error, output: "", timedOut: false, backend: "local" };
      const cmd = r.open();
      const res = await spawnCollect([...cmd.bin, ...agentArgs(run)], { cwd: run.cwd, env: r.env(run.env), stdin: run.prompt, signal: run.signal }).finally(cmd.done);
      if (r.run) return agentOutcome(res, () => tracedCost(deps.gateway!, r.run!));
      return agentOutcome(res, (parsed) => ({ costUsd: spec.gatewayUrl ? namedModelCost(run.model, parsed.usage) : parsed.costUsd }));
    },

    chat(original, cb) {
      const r = route(original.model);
      if ("error" in r) {
        queueMicrotask(() => cb.onFinish(r.error));
        return { kill: () => {} };
      }
      const routed: ChatTurn = spec.gatewayUrl || space ? { ...original, env: r.env(original.env) } : original;
      // A side question asks nothing back: a one-shot process, whose copy of the conversation is not kept (`chatArgs`).
      const talks = routed.interactive && !routed.aside;
      const turn = talks ? withStepList(routed) : routed;
      const priced = r.run ? turnCosts(deps.gateway!, r.run) : undefined;
      if (talks) return live.run(turn, cb, () => openLive(r, turn, priced));
      const cmd = r.open();
      const onFinish: ChatCallbacks["onFinish"] = (error) => {
        cmd.done();
        cb.onFinish(error);
      };
      return chatStream([...cmd.bin, ...chatArgs(turn, chatExtraArgs(spec))], turn, { ...cb, onFinish, ...(priced ? { onEvent: (line: string) => cb.onEvent(priced(line)) } : {}) });
    },

    warm(original) {
      const r = route(original.model);
      if ("error" in r) return;
      const turn = withStepList(spec.gatewayUrl || space ? { ...original, env: r.env(original.env) } : original);
      live.warm(turn, () => openLive(r, turn, r.run ? turnCosts(deps.gateway!, r.run) : undefined));
    },

    closeLive: () => live.closeAll(),
    retireLive: () => live.retire(),

    transcript: (cwd, sid) => readClaudeTranscript(cwd, sid, spec.transcriptHome),

    // Develop: chat or CLI (docs/develop.md#chat-or-cli): the same binary, gateway and environment as a chat turn's
    interactiveCli(s) {
      // Local whatever `ssh` says, as chat is.
      const r = route(s.model);
      if ("error" in r) return { error: r.error };
      const sid = s.sessionId ?? s.newSessionId;
      const cmd = r.open();
      return {
        argv: pastNpmShim([...cmd.bin, ...claudeCliArgs(s)], s.env),
        done: cmd.done,
        env: (spec.gatewayUrl || space ? r.env(s.env) : s.env) ?? s.env,
        held: (pid, since) => claudeHeld(pid, since, spec.transcriptHome),
        conversation: (since, known) => claudeConversation(s.cwd, since, { ...known, expected: sid }, spec.transcriptHome),
      };
    },
    closeLiveSession: (sid) => live.closeSession(sid),
  };
}

/**
 * How a conversation's live process on the built-in model gateway is matched to its next turn: its
 * token does not name it, since a new one is issued each time.
 */
export const gatewayFingerprint = (t: ChatTurn): string => liveFingerprint({ ...t, env: { ...t.env, ANTHROPIC_AUTH_TOKEN: undefined } });

/**
 * Set for a Claude Code process answering through the built-in model gateway: Claude Code's own
 * switch that stops it sending pre-release fields and their `anthropic-beta` values, which another
 * vendor's Messages endpoint refuses ("Extra inputs are not permitted"; Claude Code's LLM gateway
 * documentation). Only in that process's environment.
 */
export const SPACE_GATEWAY_ENV: Record<string, string> = { CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1" };

/**
 * The to-do tool for a conversation's turns, on every model (docs/runtimes.md#the-list-of-steps): Claude
 * Code leaves it out on models after Opus 4.7, Sonnet 4.6 and Haiku 4.5. `TodoWrite` rather than the four
 * Task tools: one definition instead of four, and one call that carries the whole list. A Claude Code
 * older than these switches ignores them. A person's own setting stands.
 */
export const STEP_LIST_ENV = { CLAUDE_CODE_ENABLE_TODO_TOOLS: "1", CLAUDE_CODE_ENABLE_TASKS: "0" } as const;
const withStepList = (t: ChatTurn): ChatTurn => ({ ...t, env: { ...STEP_LIST_ENV, ...(t.env ?? process.env) } });

/**
 * What the built-in gateway says answered the run, as the outcome's `served`, and what it cost at
 * the answering models' prices (docs/model-gateway.md#prices). The CLI's own figure is dropped:
 * it prices another vendor's model at Claude's list prices. No gateway price: no cost.
 */
export function servedFromTrace(outcome: CompleteOutcome, link: GatewayLink, run: string): CompleteOutcome {
  const trace = link.trace(run);
  const { costUsd: _, ...rest } = outcome;
  return gatewayFigures(rest as CompleteOutcome, trace);
}

/**
 * A chat process's `result` lines with what the turn cost by the gateway's trace of the process
 * (`turn_cost_usd`), in place of the CLI's running total, which prices every model at Claude's list
 * prices. No gateway price for an answer: no cost.
 */
export function turnCosts(link: Pick<GatewayLink, "trace">, run: string): (line: string) => string {
  let before: number | undefined = 0;
  return (line) => {
    if (!line.includes('"result"')) return line;
    let ev: Fields | null;
    try {
      ev = fieldsOrNull(JSON.parse(line));
    } catch {
      return line;
    }
    if (ev?.type !== "result") return line;
    const trace = link.trace(run);
    const { total_cost_usd: _, turn_cost_usd: _listed, ...rest } = ev;
    const own = trace?.costUsd !== undefined && before !== undefined && trace.costUsd >= before ? trace.costUsd - before : undefined;
    // An answer without a price leaves the rest of the process without a figure; a turn that was not answered cost nothing.
    before = trace?.unpriced?.length ? undefined : (trace?.costUsd ?? 0);
    return JSON.stringify({ ...rest, ...(own !== undefined ? { turn_cost_usd: own } : {}) });
  };
}

/**
 * What a run through a gateway at an address cost: the CLI's own figure prices another vendor's model at Claude's
 * list prices, so the call is priced like an API call instead, at the list price of the model it
 * names, else left without one (docs/model-gateway.md#other-gateways).
 */
function namedModelCost(model: string | undefined, usage: Usage | undefined): number | undefined {
  return model && usage ? apiCost(model, usage) : undefined;
}

// ---------------------------------------------------------------- complete

/** The output format flags: one json envelope, or the event stream with partial messages when the caller wants deltas. */
function formatArgs(stream: boolean): string[] {
  return stream ? ["--output-format", "stream-json", "--verbose", "--include-partial-messages"] : ["--output-format", "json"];
}

/** The tools a call gets: what it asked for, plus Read when it carries files. */
function toolList(input: CompleteInput): string {
  const tools = input.files?.length && !input.tools.includes("Read") ? ["Read", ...input.tools] : input.tools;
  return tools.join(",");
}

/** The lines appended to a prompt that carries files: each name and where the CLI finds it. */
export function filesNote(files: CompleteFile[], pathOf: (f: CompleteFile) => string): string {
  if (!files.length) return "";
  return `\n\nAttached files (open them with the Read tool; refer to them by these names):\n${files.map((f) => `- ${f.name}: ${pathOf(f)}`).join("\n")}\n`;
}

/** The write tier a full-mode call asked for; without one the headless CLI refuses tools that need approval. */
function permissionArgs(input: CompleteInput): string[] {
  return input.permissionMode ? ["--permission-mode", input.permissionMode] : [];
}

/** Command line for the CLI on this machine; exported for tests. */
export function cliArgs(bin: string[], input: CompleteInput, stream = false): string[] {
  assertCompletionMode(input);
  const tools = toolList(input);
  const context = input.mode === "full" ? [] : ["--safe-mode", "--strict-mcp-config"];
  const toolArgs = input.mode === "full" && !tools ? [] : ["--tools", tools, ...(tools ? ["--allowedTools", tools] : [])];
  return [...bin, "-p", ...formatArgs(stream), "--model", input.model, ...context, ...permissionArgs(input), ...toolArgs,
    ...(input.system ? ["--system-prompt", input.system] : [])];
}

export type FileBlob = { name: string; bytes: Uint8Array };

async function readFiles(files: CompleteFile[]): Promise<FileBlob[]> {
  return Promise.all(files.map(async (f) => ({ name: f.name, bytes: await Bun.file(f.path).bytes() })));
}

const SAFE_ARG = /^[A-Za-z0-9._:/@,()*-]+$/;

/**
 * The words that bound a CLI over ssh by the call's deadline: killing the local ssh sends the remote
 * side no hangup (no tty), so the CLI would run, and bill, to its end. `find` looks for `timeout`
 * (`gtimeout` on a Mac with coreutils) on the remote; `prefix` goes before the CLI's words and,
 * unquoted, expands to nothing on a host with neither, which then runs the CLI unbounded as before.
 * `VAR=value` words before it still reach the CLI through `timeout`. Nothing for no deadline.
 */
export function remoteDeadline(timeoutMs: number): { find: string; prefix: string } {
  if (!(timeoutMs > 0)) return { find: "", prefix: "" };
  return { find: "t=$(command -v timeout || command -v gtimeout || true); ", prefix: `\${t:+$t --signal=TERM --kill-after=5s ${Math.ceil(timeoutMs / 1000)}s}` };
}

/**
 * The same command as one shell string for `ssh <host> bash -lc '…'`. Every
 * bare word is checked against SAFE_ARG; the system prompt, which is free
 * text, travels base64-encoded and is decoded by the remote shell, so no byte
 * of it is interpreted. Returns the offending word instead of a command when
 * one fails the check.
 */
export function remoteCommand(bin: string[], input: CompleteInput, stream = false, blobs: FileBlob[] = []): { command: string; spool?: { dir: string; archive: Uint8Array } } | { bad: string } {
  const tools = toolList(input);
  assertCompletionMode(input);
  const words = [...bin, "-p", ...formatArgs(stream), "--model", input.model, ...(input.mode === "full" ? [] : ["--safe-mode", "--strict-mcp-config"]), ...permissionArgs(input)];
  const bad = [...words, ...(tools ? [tools] : []), ...blobs.map((b) => b.name)].find((w) => !SAFE_ARG.test(w) || (blobs.some((b) => b.name === w) && !FILE_NAME_PATTERN.test(w)));
  if (bad) return { bad };
  const system = Buffer.from(input.system, "utf8").toString("base64");
  const env = input.thinking === undefined ? [] : [`MAX_THINKING_TOKENS=${Math.trunc(input.thinking)}`];
  const limit = remoteDeadline(input.timeoutMs);
  const parts = [...env, ...(limit.prefix ? [limit.prefix] : []), ...words, ...(input.mode === "full" && !tools ? [] : ["--tools", `"${tools ?? ""}"`, ...(tools ? ["--allowedTools", `"${tools}"`] : [])]), ...(input.system ? ["--system-prompt", `"$(printf %s ${system} | base64 -d)"`] : [])];
  // The prompt is spooled to a file before the CLI starts: the CLI gives up on stdin after 3 s,
  // and a prompt of a few hundred KB can take longer than that to cross a slow ssh link.
  if (!blobs.length) return { command: `${limit.find}f=$(mktemp) && cat > "$f" && ${parts.join(" ")} < "$f"; rc=$?; rm -f "$f"; exit $rc` };
  // With files, stdin is one tar archive of the prompt and every file; the directory name is
  // chosen here so the prompt can name the paths, and `mkdir` without -p refuses a reused one.
  const dir = `/tmp/sc-${randomBytes(8).toString("hex")}`;
  const prompt = new TextEncoder().encode(input.prompt + filesNote(blobs.map((b) => ({ name: b.name, path: `${dir}/${b.name}` })), (f) => f.path));
  return {
    command: `${limit.find}dir=${dir}; mkdir "$dir" && tar -xf - -C "$dir" && ${parts.join(" ")} < "$dir/prompt"; rc=$?; rm -rf "$dir"; exit $rc`,
    spool: { dir, archive: ustar([{ name: "prompt", bytes: prompt }, ...blobs]) },
  };
}

/** Environment of a local CLI run: the process's own plus the thinking cap. */
export function cliEnv(input: CompleteInput, base: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
  return input.thinking === undefined ? base : { ...base, MAX_THINKING_TOKENS: String(Math.trunc(input.thinking)) };
}

type CliResult = {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  total_cost_usd?: number;
  usage?: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number };
};

/**
 * The result envelope in the CLI's output: the whole of it, or one line of it, the last such, when
 * something else wrote to the same stdout (a login profile's banner over ssh).
 */
function envelopeOf(raw: string): CliResult | undefined {
  const read = (text: string): CliResult | undefined => {
    try {
      const j = JSON.parse(text) as CliResult;
      return j && typeof j === "object" && j.type === "result" ? j : undefined;
    } catch {
      return undefined;
    }
  };
  const whole = read(raw);
  if (whole || !raw.includes("\n")) return whole;
  for (const line of raw.split("\n").reverse()) {
    const found = line.startsWith("{") ? read(line) : undefined;
    if (found) return found;
  }
  return undefined;
}

/** Read the CLI's json envelope; undefined when the output has none. */
export function parseCliOutput(raw: string): { text?: string; error?: string; usage?: Usage; costUsd?: number } | undefined {
  const j = envelopeOf(raw);
  if (!j) return undefined;
  const u = j.usage;
  const usage: Usage | undefined = u
    ? { inputTokens: u.input_tokens ?? 0, cacheWriteTokens: u.cache_creation_input_tokens ?? 0, cacheReadTokens: u.cache_read_input_tokens ?? 0, outputTokens: u.output_tokens ?? 0 }
    : undefined;
  const costUsd = typeof j.total_cost_usd === "number" ? j.total_cost_usd : undefined;
  if (j.is_error) return { error: (j.result ?? j.subtype ?? "the runtime reported an error").trim(), usage, costUsd };
  const text = j.result?.trim() ?? "";
  if (!text) return { error: "empty answer", usage, costUsd };
  return { text, usage, costUsd };
}

/**
 * The reason an `is_error` envelope gives, or undefined. The CLI reports most failures
 * (a lapsed login, a refused request) this way and exits 1 with nothing on stderr, so a
 * failed run's raw output would otherwise be all the caller sees.
 */
export function reportedError(raw: string): string | undefined {
  const j = envelopeOf(raw);
  if (!j?.is_error) return undefined;
  return (j.result || j.subtype || "").trim() || undefined;
}

type StreamEvent = { type?: string; event?: { type?: string; delta?: { type?: string; text?: string } } };

/**
 * One line of the `stream-json` output: the text of a `content_block_delta`,
 * or the `result` envelope when the line is that; anything else (init,
 * whole assistant messages, tool events) is nothing to us.
 */
export function readStreamLine(line: string): { delta: string } | { result: string } | undefined {
  let ev: StreamEvent;
  try {
    ev = JSON.parse(line) as StreamEvent;
  } catch {
    return undefined;
  }
  if (!ev || typeof ev !== "object") return undefined;
  if (ev.type === "result") return { result: line };
  if (ev.type === "stream_event" && ev.event?.type === "content_block_delta" && ev.event.delta?.type === "text_delta" && ev.event.delta.text) return { delta: ev.event.delta.text };
  return undefined;
}

async function runCompletion(cmd: string[], input: CompleteInput, stdin: string | Uint8Array, backend: Backend, signal?: AbortSignal, onDelta?: OnDelta, env: Record<string, string | undefined> = process.env): Promise<CompleteOutcome> {
  let result: string | undefined;
  const onLine = onDelta
    ? (line: string) => {
        const ev = readStreamLine(line);
        if (!ev) return;
        if ("result" in ev) result = ev.result;
        else onDelta(ev.delta);
      }
    : undefined;
  let r: Awaited<ReturnType<typeof spawnCollect>>;
  try {
    r = await spawnCollect(cmd, { env: cliEnv(input, env), stdin, signal, timeoutMs: input.timeoutMs, onLine });
  } catch (e) {
    return { ok: false, error: `could not start ${cmd[0]}: ${(e as Error).message}`, backend };
  }
  if (r.timedOut) return { ok: false, error: `timed out after ${Math.round(input.timeoutMs / 1000)}s`, backend };
  if (r.aborted) return { ok: false, error: "aborted", backend };
  const out = r.stdout.trim();
  const err = r.stderr.trim();
  if (r.code !== 0) return { ok: false, error: (reportedError(result ?? out) || err || out || `exited with ${r.code}`).slice(-800), backend };
  const parsed = parseCliOutput(result ?? out);
  if (!parsed) {
    // A CLI without `--output-format json`: the whole output is the answer, no usage is known.
    return out ? { ok: true, text: out, backend } : { ok: false, error: "empty answer", backend };
  }
  if (parsed.error !== undefined) return { ok: false, error: parsed.error, usage: parsed.usage, costUsd: parsed.costUsd, backend };
  return { ok: true, text: parsed.text!, usage: parsed.usage, costUsd: parsed.costUsd, backend };
}

// ---------------------------------------------------------------- agent

type Figures = Pick<AgentOutcome, "costUsd" | "priceBasis">;

/**
 * Through the built-in gateway the CLI prices another vendor's model at Claude's list prices: the
 * gateway's own figure, at each answering model's price, is kept instead.
 */
export function tracedCost(link: Pick<GatewayLink, "trace">, run: string): Figures {
  const trace = link.trace(run);
  return { costUsd: trace?.costUsd, ...(trace?.priceBasis ? { priceBasis: trace.priceBasis } : {}) };
}

/** What an agent task's process came to, by its exit and its result envelope; `figures` says what it cost. */
export function agentOutcome(res: SpawnResult, figures: (parsed: { usage?: Usage; costUsd?: number }) => Figures): AgentOutcome {
  const output = [res.stdout, res.stderr].filter(Boolean).join("\n--- stderr ---\n");
  if (res.timedOut || res.aborted) return { ok: false, error: "timed out", output, timedOut: true, backend: "local" };
  if (res.code !== 0) return { ok: false, error: reportedError(res.stdout.trim()) ?? `exit code ${res.code}`, output, timedOut: false, backend: "local" };
  const parsed = parseCliOutput(res.stdout);
  if (!parsed) return { ok: true, output, timedOut: false, backend: "local" };
  const cost = figures(parsed);
  if (parsed.error !== undefined) return { ok: false, error: parsed.error, output, usage: parsed.usage, ...cost, timedOut: false, backend: "local" };
  return { ok: true, output, text: parsed.text, usage: parsed.usage, ...cost, timedOut: false, backend: "local" };
}

/** Arguments for an agent task; exported for tests. The prompt travels on stdin. */
export function agentArgs(run: Pick<AgentRun, "model" | "permissionMode" | "allowedTools">): string[] {
  const args = ["-p", "--output-format", "json"];
  if (run.model) args.push("--model", run.model);
  if (run.permissionMode) args.push("--permission-mode", run.permissionMode);
  if (run.allowedTools?.length) args.push("--allowedTools", run.allowedTools.join(","));
  return args;
}

// ---------------------------------------------------------------- chat

/**
 * Claude Code's own ways to put a page on claude.ai: the Artifact tool and the Claude Docs connector.
 * Left on, a chat takes them before W-Pages, and the work leaves this machine (docs/pages.md#when-an-agent-publishes).
 */
const CLAUDE_AI_PAGE_TOOLS = ["Artifact", "mcp__claude_ai_Claude_Docs"] as const;

/** What the runtime adds to every chat turn: those tools off unless runtimes.yaml keeps them, then its own `chatArgs`. Exported for tests. */
export function chatExtraArgs(spec: Pick<ClaudeCodeSpec, "chatArgs" | "claudeAiPages">): string[] {
  return [...(spec.claudeAiPages ? [] : ["--disallowedTools", CLAUDE_AI_PAGE_TOOLS.join(",")]), ...spec.chatArgs];
}

/**
 * Arguments after the binary; exported for tests. The message travels on stdin (`chatInput`): as an
 * argument, one starting with `-` would be read as an option.
 */
export function chatArgs(t: ChatTurn, extra: string[] = []): string[] {
  const args = ["-p", ...(t.images?.length ? ["--input-format", "stream-json"] : []), "--output-format", "stream-json", "--verbose", "--include-partial-messages"];
  if (t.model) args.push("--model", t.model);
  if (t.sessionId) args.push("--resume", t.sessionId, ...(t.fork ? ["--fork-session"] : []), ...(t.aside ? ["--no-session-persistence"] : []), ...(t.fork && t.resumeAt ? ["--resume-session-at", t.resumeAt] : []));
  if ((PERMISSION_MODES as readonly string[]).includes(t.permissionMode ?? "")) args.push("--permission-mode", t.permissionMode!);
  if (t.effort && (CHAT_EFFORTS as readonly string[]).includes(t.effort)) args.push("--effort", t.effort);
  if (t.systemPrompt) args.push("--append-system-prompt", t.systemPrompt);
  args.push(...addDirArgs(t));
  args.push(...extra);
  return args;
}

/** What a one-shot chat turn writes to the CLI's stdin: the message, or a stream-json user message with its images. */
export function chatInput(t: ChatTurn): string {
  return t.images?.length ? chatImageInput(t) : t.message;
}

export function chatImageInput(t: ChatTurn): string {
  return JSON.stringify({ type: "user", message: { role: "user", content: [
    ...(t.message ? [{ type: "text", text: t.message }] : []),
    ...(t.images ?? []).map((image) => ({ type: "image", source: { type: "base64", media_type: image.mediaType, data: image.data } })),
  ] } }) + "\n";
}

/** A line of a one-shot turn's stream; a `result` line with what the turn used and cost (claude-figures.ts). */
function withShare(shares: TurnShares, line: string): string {
  if (!/"type"\s*:\s*"(result|system)"/.test(line)) return line;
  let ev: Fields | null;
  try {
    ev = fieldsOrNull(JSON.parse(line));
  } catch {
    return line;
  }
  if (ev?.type === "system") shares.init(ev);
  return ev?.type === "result" ? shares.result(line, ev) : line;
}

/** One turn in a process of its own. `ownTotals`: the CLI counts from zero in every process, also one that resumes a conversation. */
export function chatStream(cmd: string[], t: ChatTurn, cb: ChatCallbacks, ownTotals = false): { kill: () => void } {
  let proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  try {
    proc = Bun.spawn(pastNpmShim(cmd, t.env), { cwd: folderThere(t.cwd), env: t.env ?? process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    sendInput(proc.stdin, chatInput(t));
  } catch (e) {
    queueMicrotask(() => cb.onFinish(`could not start the runtime: ${(e as Error).message}`));
    return { kill: () => {} };
  }

  let sessionSeen = false;
  const shares = new TurnShares(!!t.sessionId && !ownTotals);
  let reported: string | undefined;
  const stderr = new Response(proc.stderr).text();
  const emit = (line: string) => {
    if (line.includes('"is_error":true')) reported = reportedError(line) ?? reported;
    if (!sessionSeen && cb.onSession && line.includes('"session_id"')) {
      try {
        const ev = JSON.parse(line) as { session_id?: unknown };
        if (typeof ev.session_id === "string") {
          sessionSeen = true;
          cb.onSession(ev.session_id);
        }
      } catch {
        /* partial line */
      }
    }
    cb.onEvent(withShare(shares, line));
  };

  void (async () => {
    await pumpLines(proc.stdout, emit).catch(() => {});
    const code = await proc.exited;
    const err = (await stderr).trim();
    cb.onFinish(code === 0 ? null : (reported || err || `runtime exited with ${code}`).slice(-800));
  })();

  return { kill: () => endProcess(proc) };
}
