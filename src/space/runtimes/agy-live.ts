import { approvalTitle, COMPACTING, compactedLine, liveFingerprint, LIVE_STOP_GRACE_MS, PendingApprovals, readLines, tail, rememberCall, type LiveProcess } from "./live.ts";
import { commandsLine, type RuntimeCommand, reportedCommands } from "./claude-live.ts";
import { quiet } from "./process.ts";
import { SESSION_ID_RE, addCompact, toolHint } from "./transcripts.ts";
import { clipOutput } from "./tool-text.ts";
import { CHAT_EFFORTS, type ApprovalDecision, type ChatCallbacks, type ChatHandle, type ChatTurn, type TranscriptMessage, type TranscriptStep } from "./types.ts";

/**
 * Antigravity CLI live chat (docs/runtimes.md#live-chat): one `agy acp` process
 * per conversation, spoken to in the Agent Client Protocol over stdio
 * (newline-delimited JSON-RPC), its session kept open between turns.
 *
 * - Approvals: `agy acp` asks `session/request_permission` before an action its
 *   mode does not cover; the answer selects `allow_once` or `reject_once` from
 *   the options it offered.
 * - Stop: `session/cancel`; the prompt settles with `stopReason: "cancelled"` and
 *   the process stays open for the next turn.
 * - Reuse: `session/new` names the session the conversation keeps; a later process
 *   for the same conversation resumes it with `session/resume`.
 * - Model, effort and mode: `session/set_model`, `session/set_config_option`
 *   (`thought_level`), and `session/set_mode` switch them between turns.
 *   `bypassPermissions` uses `--dangerously-skip-permissions` at spawn, so it is
 *   part of the process fingerprint.
 * - Compact: the CLI's own `/compact`, sent as the prompt. It answers with no word at all, only the turn's end,
 *   so what happened is said from here; words mean there was nothing to compact, and they say so. With something
 *   to keep written after it, the CLI compacts and then answers that as a message.
 * - A side question: `session/fork`, whose copy is deleted again once it has answered (`forgetAgyConversation`).
 * - What the CLI reports besides (`available_commands_update`, `usage_update`) becomes the `commands` and
 *   `context_usage` events of the other runtimes: the `/` list and the context ring.
 * - Transcripts: `readAgyTranscript` replays a saved session via `session/load`
 *   (no LLM call) so the panel can restore past conversations without reading
 *   Antigravity's private database files.
 */

const PROTOCOL_VERSION = 1;
const THOUGHT_LEVEL_CONFIG_ID = "thought_level";
const TRANSCRIPT_TIMEOUT_MS = 10_000;

/** The ACP mode id for ai-space's write tier (`bypassPermissions` uses the CLI flag instead). */
export function agyAcpMode(permissionMode: string | undefined): string {
  if (permissionMode === "acceptEdits") return "accept-edits";
  if (permissionMode === "plan") return "plan";
  return "default";
}

/**
 * What a turn must match to reuse a live `agy acp` process: the agent identity
 * plus whether `--dangerously-skip-permissions` was passed at spawn.
 */
export function agyLiveFingerprint(turn: ChatTurn): string {
  return `${liveFingerprint(turn)}:${turn.permissionMode === "bypassPermissions" ? "bypass" : "std"}`;
}

type Rpc = {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
};

type Content = { type?: string; text?: string; content?: unknown };

type Update = {
  sessionUpdate?: string;
  content?: unknown;
  toolCallId?: string;
  title?: string;
  name?: string;
  status?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  availableCommands?: unknown;
  used?: unknown;
  size?: unknown;
};

type SeenTool = { title: string; name?: string; input?: unknown };
type Option = { optionId: string; kind: string };
type Approval = { rpcId: number | string; options: Option[] };

type Turn = {
  cb: ChatCallbacks;
  stopping: boolean;
  /** The person asked to compact the conversation. */
  compact: boolean;
  /** `/compact` came with words, which the CLI answers once it has compacted. */
  worded: boolean;
  /** The turn has said something. */
  spoke: boolean;
  /** The reply text streamed since the last tool call, sent whole as one message by `flushText`. */
  text: string;
  stopTimer?: ReturnType<typeof setTimeout>;
};

/** Read the text of a prompt/update content block or a tool result's content list. */
export function acpContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (content && typeof content === "object" && !Array.isArray(content)) {
    const c = content as Content;
    return c.type === "text" && typeof c.text === "string" ? c.text : "";
  }
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const c = item as Content;
    if (c.type === "content") parts.push(acpContentText(c.content));
    else if (typeof c.text === "string") parts.push(c.text);
  }
  return parts.filter(Boolean).join("\n");
}

function configValue(options: unknown, id: string): string | undefined {
  if (!Array.isArray(options)) return undefined;
  const option = options.find((o) => o && typeof o === "object" && (o as { id?: string }).id === id) as { currentValue?: unknown } | undefined;
  return typeof option?.currentValue === "string" ? option.currentValue : undefined;
}

export type AgyLiveOptions = {
  bin: string[];
  turn: ChatTurn;
};

export class AgyLive implements LiveProcess {
  readonly fingerprint: string;
  sid: string | null;
  alive = true;
  private readonly proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  private readonly ready: Promise<string>;
  private readonly calls = new Map<number, { resolve: (r: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  private readonly tools = new Map<string, SeenTool>();
  private readonly first: ChatTurn;
  private current: Turn | null = null;
  private approvals: PendingApprovals<Approval> | null = null;
  private serial = 0;
  private stderr: { text: () => string } = { text: () => "" };
  /** Why stdout could not be read further (an event line over the limit); the turn ends with it. */
  private readError: string | undefined;
  private model: string | undefined;
  private mode = "default";
  private effort: string | undefined;
  private imageSupport = false;
  private commands: RuntimeCommand[] | null = null;
  /** How full the context was when the CLI last said. */
  private used: number | undefined;

  constructor(opts: AgyLiveOptions) {
    this.first = opts.turn;
    this.fingerprint = agyLiveFingerprint(opts.turn);
    this.sid = opts.turn.fork ? null : opts.turn.sessionId ?? null;
    const args = [...opts.bin, "acp", ...(opts.turn.permissionMode === "bypassPermissions" ? ["--dangerously-skip-permissions"] : [])];
    this.proc = Bun.spawn(args, {
      cwd: opts.turn.cwd,
      env: opts.turn.env ?? process.env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const proc = this.proc;
    this.stderr = tail(proc.stderr);
    void readLines(proc.stdout, (line) => this.line(line))
      .catch((e: unknown) => {
        this.readError = (e as Error).message;
        this.kill();
      })
      .then(() => proc.exited)
      .then((code) => this.exited(code));
    this.ready = this.open();
    this.ready.catch(() => this.kill());
  }

  get busy(): boolean {
    return this.current !== null;
  }

  turn(turn: ChatTurn, cb: ChatCallbacks): ChatHandle {
    const t: Turn = { cb, stopping: false, compact: turn.command === "compact", worded: turn.message.trim() !== "/compact", spoke: false, text: "" };
    this.current = t;
    this.approvals = new PendingApprovals((event) => cb.onEvent(JSON.stringify(event)));
    void (async () => {
      const sid = await this.ready;
      if (this.current !== t) return;
      cb.onSession?.(sid);
      if (t.stopping) return this.endTurn("stopped");
      if (turn.images?.length && !this.imageSupport) throw new Error("Antigravity ACP server did not advertise image support");

      const wantMode = agyAcpMode(turn.permissionMode);
      if (wantMode !== this.mode) {
        await this.call("session/set_mode", { sessionId: sid, modeId: wantMode });
        if (this.current !== t) return;
        this.mode = wantMode;
      }
      if (turn.model && turn.model !== this.model) {
        await this.call("session/set_model", { sessionId: sid, modelId: turn.model });
        if (this.current !== t) return;
        this.model = turn.model;
      }
      const wantEffort = turn.effort && (CHAT_EFFORTS as readonly string[]).includes(turn.effort) ? turn.effort : undefined;
      if (wantEffort && wantEffort !== this.effort) {
        try {
          await this.call("session/set_config_option", { sessionId: sid, configId: THOUGHT_LEVEL_CONFIG_ID, value: wantEffort });
          if (this.current !== t) return;
          this.effort = wantEffort;
        } catch {
          /* some models (such as Orchestrator) do not accept standalone thought_level changes */
        }
      }

      cb.onEvent(JSON.stringify({ type: "system", subtype: "init", session_id: sid, ...(this.model ? { model: this.model } : {}) }));
      if (this.commands) cb.onEvent(commandsLine(this.commands));
      if (t.stopping) return this.endTurn("stopped");
      if (t.compact) cb.onEvent(COMPACTING);

      const prompt = [
        ...(turn.message ? [{ type: "text", text: turn.message }] : []),
        ...(turn.images ?? []).map((image) => ({ type: "image", data: image.data, mimeType: image.mediaType })),
      ];
      const result = await this.call("session/prompt", { sessionId: sid, prompt });
      if (this.current !== t) return;
      const reason = String(result.stopReason ?? "end_turn");
      this.flushText(t);
      if (reason === "cancelled") {
        cb.onEvent(JSON.stringify({ type: "result", session_id: sid, is_error: false, subtype: "cancelled", result: "" }));
        return this.endTurn(t.stopping ? "stopped" : null);
      }
      if (reason === "refusal") {
        const error = "the agent refused the turn";
        cb.onEvent(JSON.stringify({ type: "result", session_id: sid, is_error: true, result: error }));
        return this.endTurn(error);
      }
      if (t.compact && !t.spoke) cb.onEvent(compactedLine("manual", this.used));
      cb.onEvent(JSON.stringify({ type: "result", session_id: sid, is_error: false, result: "" }));
      this.endTurn(null);
    })().catch((e) => {
      if (this.current === t) this.endTurn(t.stopping ? "stopped" : `could not run Antigravity CLI: ${(e as Error).message}`);
    });
    return {
      kill: () => this.stop(t),
      respond: (id, decision) => this.respond(t, id, decision),
    };
  }

  get whenExited(): Promise<number> {
    return this.proc.exited;
  }

  close(): void {
    if (!this.alive) return;
    if (this.sid) this.write({ jsonrpc: "2.0", id: ++this.serial, method: "session/close", params: { sessionId: this.sid } });
    this.alive = false;
    try {
      quiet(this.proc.stdin.end());
    } catch {
      /* already closed */
    }
    setTimeout(() => this.kill(), 500).unref?.();
  }

  // ------------------------------------------------------------------ turn operations

  private stop(t: Turn): void {
    if (this.current !== t || t.stopping) return;
    t.stopping = true;
    for (const id of this.approvals?.ids() ?? []) this.respond(t, id, "deny");
    this.cancel();
    t.stopTimer = setTimeout(() => this.kill(), LIVE_STOP_GRACE_MS);
    t.stopTimer.unref?.();
  }

  private cancel(): void {
    if (this.sid) this.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.sid } });
  }

  private respond(t: Turn, id: string, decision: ApprovalDecision): boolean {
    if (this.current !== t) return false;
    const approval = this.approvals?.take(id, decision);
    if (!approval) return false;
    const option = decision === "allow"
      ? approval.options.find((o) => o.kind === "allow_once") ?? approval.options.find((o) => o.kind === "allow_always")
      : approval.options.find((o) => o.kind === "reject_once") ?? approval.options.find((o) => o.kind === "reject_always");
    this.write({
      jsonrpc: "2.0",
      id: approval.rpcId,
      result: option ? { outcome: { outcome: "selected", optionId: option.optionId } } : { outcome: { outcome: "cancelled" } },
    });
    return true;
  }

  // ------------------------------------------------------------------ protocol

  private async open(): Promise<string> {
    const init = await this.call("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: "ai-space", version: "1.0" } });
    const caps = init.agentCapabilities as { promptCapabilities?: { image?: unknown } } | undefined;
    this.imageSupport = caps?.promptCapabilities?.image === true;
    const base = { cwd: this.first.cwd, mcpServers: [] };
    const result = this.first.sessionId
      ? await this.call(this.first.fork ? "session/fork" : "session/resume", { sessionId: this.first.sessionId, ...base })
      : await this.call("session/new", {
          ...base,
          ...(this.first.systemPrompt ? { _meta: { systemPrompt: { append: this.first.systemPrompt } } } : {}),
        });
    const sid = typeof result.sessionId === "string" ? result.sessionId : this.first.fork ? undefined : this.first.sessionId;
    if (!sid) throw new Error("Antigravity CLI did not name the session");
    this.sid = sid;
    const models = result.models as { currentModelId?: unknown } | undefined;
    if (typeof models?.currentModelId === "string") this.model = models.currentModelId;
    const modes = result.modes as { currentModeId?: unknown } | undefined;
    if (typeof modes?.currentModeId === "string") this.mode = modes.currentModeId;
    this.effort = configValue(result.configOptions, THOUGHT_LEVEL_CONFIG_ID);
    return sid;
  }

  private call(method: string, params: unknown): Promise<Record<string, unknown>> {
    if (!this.alive) return Promise.reject(new Error("Antigravity CLI is not running"));
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve, reject });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  private line(line: string): void {
    let m: Rpc;
    try {
      m = JSON.parse(line) as Rpc;
    } catch {
      return;
    }
    if (!m || typeof m !== "object") return;
    if (m.method && m.id !== undefined) return this.serverRequest(m);
    if (m.id !== undefined) {
      const call = this.calls.get(Number(m.id));
      if (!call) return;
      this.calls.delete(Number(m.id));
      if (m.error) call.reject(new Error(m.error.message ?? "Antigravity ACP protocol error"));
      else call.resolve(m.result ?? {});
      return;
    }
    if (m.method === "session/update" && m.params) this.update(m.params);
  }

  private serverRequest(m: Rpc): void {
    if (m.method === "session/request_permission" && m.params) return this.permission(m);
    this.write({ jsonrpc: "2.0", id: m.id!, error: { code: -32601, message: `ai-space does not handle ${m.method}` } });
  }

  private permission(m: Rpc): void {
    const params = m.params ?? {};
    const callId = String((params.toolCall as { toolCallId?: string } | undefined)?.toolCallId ?? "");
    const seen = this.tools.get(callId);
    const options = (Array.isArray(params.options) ? params.options : [])
      .filter((o): o is Option => Boolean(o) && typeof o === "object" && typeof (o as Option).optionId === "string" && typeof (o as Option).kind === "string")
      .map((o) => ({ optionId: o.optionId, kind: o.kind }));
    const t = this.current;
    if (!t || t.stopping || !this.approvals || (this.sid && typeof params.sessionId === "string" && params.sessionId !== this.sid)) {
      this.write({ jsonrpc: "2.0", id: m.id!, result: { outcome: { outcome: "cancelled" } } });
      return;
    }
    const input = seen?.input;
    const reason = input && typeof input === "object"
      ? [(input as Record<string, unknown>).description, (input as Record<string, unknown>).justification].find((v) => typeof v === "string" && v)
      : undefined;
    const id = `agy-${String(m.id)}`;
    this.approvals.add(id, { rpcId: m.id!, options }, {
      tool: seen?.name ?? seen?.title ?? "Tool",
      title: approvalTitle(input) || seen?.title || "Antigravity CLI",
      ...(typeof reason === "string" ? { detail: reason.slice(0, 2000) } : {}),
      input,
    });
  }

  private update(params: Record<string, unknown>): void {
    if (this.sid && typeof params.sessionId === "string" && params.sessionId !== this.sid) return;
    const u = (params.update ?? {}) as Update;
    const t = this.current;
    // Said when the session opens, which may be before its turn listens: kept, and told by the turn.
    if (u.sessionUpdate === "available_commands_update") {
      this.commands = reportedCommands({ commands: u.availableCommands });
      if (this.commands && t && this.sid) t.cb.onEvent(commandsLine(this.commands));
      return;
    }
    if (u.sessionUpdate === "usage_update") {
      // A compaction's own count is what it read and wrote, not what is left: the next turn tells that.
      if (typeof u.used !== "number" || u.used <= 0 || t?.compact) return;
      this.used = u.used;
      t?.cb.onEvent(JSON.stringify({ type: "system", subtype: "context_usage", tokens: u.used, ...(typeof u.size === "number" && u.size > 0 ? { window: u.size } : {}) }));
      return;
    }
    if (!t) return;
    const emit = (event: unknown) => t.cb.onEvent(JSON.stringify(event));
    if (u.sessionUpdate === "agent_message_chunk") {
      // A chunk is a piece of one message, often cut mid-line or mid-word: stream it as
      // a delta and send the message whole later, since a whole `assistant` message is
      // read as a separate paragraph (a blank line between two of them breaks Markdown).
      const text = acpContentText(u.content);
      if (!text) return;
      if (t.compact && t.worded && !t.spoke) t.cb.onEvent(compactedLine("manual", this.used));
      t.spoke = true;
      t.text += text;
      emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
      return;
    }
    if (u.sessionUpdate === "tool_call" && u.toolCallId) {
      this.flushText(t);
      const input = u.rawInput ?? {};
      rememberCall(this.tools, u.toolCallId, { title: String(u.title ?? u.name ?? "Tool"), ...(u.name ? { name: u.name } : {}), input });
      emit({ type: "assistant", message: { content: [{ type: "tool_use", id: u.toolCallId, name: u.name ?? u.title ?? "tool", input }] } });
      return;
    }
    if (u.sessionUpdate === "tool_call_update" && u.toolCallId && (u.status === "completed" || u.status === "failed")) {
      const seen = this.tools.get(u.toolCallId);
      if (seen && typeof u.title === "string" && u.title) seen.title = u.title;
      const output = acpContentText(u.content) || (typeof u.rawOutput === "string" ? u.rawOutput : "");
      emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: u.toolCallId, is_error: u.status === "failed", content: clipOutput(output, 12_000) }] } });
    }
  }

  /** Send the text streamed so far as one `assistant` message, as Claude Code does after its deltas. */
  private flushText(t: Turn): void {
    if (!t.text) return;
    const text = t.text;
    t.text = "";
    t.cb.onEvent(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }));
  }

  private endTurn(error: string | null): void {
    const t = this.current;
    if (!t) return;
    this.flushText(t);
    clearTimeout(t.stopTimer);
    for (const id of this.approvals?.ids() ?? []) this.approvals?.take(id, "cancelled");
    this.current = null;
    this.approvals = null;
    t.cb.onFinish(error);
  }

  private exited(code: number): void {
    this.alive = false;
    for (const call of this.calls.values()) call.reject(new Error("Antigravity CLI exited"));
    this.calls.clear();
    if (!this.current) return;
    this.endTurn(this.current.stopping ? "stopped" : (this.readError ?? (this.stderr.text().trim() || `Antigravity CLI exited with ${code}`)).slice(-800));
  }

  private write(message: unknown): void {
    if (!this.alive) return;
    try {
      // An asynchronous failure (EPIPE) kills too, so exited() still ends the turn with the error.
      for (const r of [this.proc.stdin.write(JSON.stringify(message) + "\n"), this.proc.stdin.flush()]) if (r instanceof Promise) r.catch(() => this.kill());
    } catch {
      this.kill();
    }
  }

  private kill(): void {
    this.alive = false;
    try {
      this.proc.kill();
    } catch {
      /* already gone */
    }
  }
}

// ------------------------------------------------------------------ transcript replay via ACP

type ToolStep = Extract<TranscriptStep, { kind: "tool" }>;

/**
 * Restore a past `agy` conversation via `agy acp`'s `session/load`, which replays
 * the stored turns as `session/update` notifications without invoking a model.
 */
export async function readAgyTranscript(bin: string[], cwd: string, sessionId: string, env: Record<string, string | undefined> = process.env): Promise<TranscriptMessage[] | null> {
  if (!SESSION_ID_RE.test(sessionId)) return null;
  let proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  try {
    proc = Bun.spawn([...bin, "acp"], { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  } catch {
    return null;
  }
  const messages: TranscriptMessage[] = [];
  const calls = new Map<string, ToolStep>();
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const send = (msg: unknown) => {
    try {
      quiet(proc.stdin.write(JSON.stringify(msg) + "\n"));
      quiet(proc.stdin.flush());
    } catch {
      /* closed */
    }
  };
  const close = () => {
    clearTimeout(timer);
    try {
      quiet(proc.stdin.end());
    } catch {
      /* closed */
    }
    try {
      proc.kill();
    } catch {
      /* exited */
    }
  };

  return await new Promise<TranscriptMessage[] | null>((resolve) => {
    const finish = (out: TranscriptMessage[] | null) => {
      if (settled) return;
      settled = true;
      close();
      resolve(out);
    };
    timer = setTimeout(() => finish(null), TRANSCRIPT_TIMEOUT_MS);
    timer.unref?.();

    const addUserText = (text: string) => {
      const last = messages[messages.length - 1];
      if (last?.role === "user") last.text += text;
      else messages.push({ role: "user", text });
    };
    const ensureAi = () => {
      let last = messages[messages.length - 1];
      if (last?.role !== "ai") messages.push((last = { role: "ai", text: "", tools: [], steps: [] }));
      return last;
    };
    const addAiText = (text: string) => {
      const ai = ensureAi();
      ai.text += text;
      const steps = ai.steps!;
      const prev = steps[steps.length - 1];
      if (prev?.kind === "text") prev.text += text;
      else steps.push({ kind: "text", text });
    };
    const addTool = (id: string, name: string, input: unknown) => {
      const ai = ensureAi();
      ai.tools.push({ name, hint: toolHint(input) });
      const step: ToolStep = { kind: "tool", name, input: clipOutput(typeof input === "string" ? input : JSON.stringify(input ?? {}), 4_000), output: "", failed: false };
      ai.steps!.push(step);
      calls.set(id, step);
    };

    // `/compact` comes as a chunk of its own, what to keep as a second one that begins with the space between them.
    // Alone and answered it found nothing to compact, and is a message like any other.
    let asked: "alone" | "worded" | null = null;
    const settleCompact = (answered: boolean) => {
      if (asked === null) return;
      if (answered && asked === "alone") addUserText("/compact");
      else addCompact(messages);
      asked = null;
    };

    void readLines(proc.stdout, (line) => {
      let m: Rpc;
      try {
        m = JSON.parse(line) as Rpc;
      } catch {
        return;
      }
      if (!m || typeof m !== "object") return;
      if (m.id === 1) {
        if (m.error) return finish(null);
        send({ jsonrpc: "2.0", id: 2, method: "session/load", params: { sessionId, cwd, mcpServers: [] } });
        return;
      }
      if (m.id === 2) {
        if (m.error) return finish(null);
        settleCompact(false);
        return finish(messages.length ? messages : null);
      }
      if (m.method === "session/update" && m.params) {
        const u = (m.params.update ?? {}) as Update;
        if (u.sessionUpdate === "user_message_chunk") {
          const text = acpContentText(u.content);
          if (asked === "alone" && /^\s/.test(text)) return void (asked = "worded");
          settleCompact(false);
          if (text.trim() === "/compact") asked = "alone";
          else if (text) addUserText(text);
        } else if (u.sessionUpdate === "agent_message_chunk") {
          const text = acpContentText(u.content);
          if (text) {
            settleCompact(true);
            addAiText(text);
          }
        } else if (u.sessionUpdate === "tool_call" && u.toolCallId) {
          settleCompact(true);
          addTool(u.toolCallId, u.name ?? u.title ?? "tool", u.rawInput ?? {});
        } else if (u.sessionUpdate === "tool_call_update" && u.toolCallId && (u.status === "completed" || u.status === "failed")) {
          const step = calls.get(u.toolCallId);
          if (step) {
            const output = acpContentText(u.content) || (typeof u.rawOutput === "string" ? u.rawOutput : "");
            step.output = clipOutput(output, 12_000);
            step.failed = u.status === "failed";
          }
        }
      }
    })
      .catch(() => finish(null))
      .then(() => proc.exited)
      .then(() => finish(null));

    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: "ai-space", version: "1.0" } } });
  });
}
