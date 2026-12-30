import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACP_CLIENT, ACP_PROTOCOL_VERSION, acpOptions, acpOutcome, AcpPeer, acpText, type AcpOption, type RpcId } from "./acp-peer.ts";
import { approvalTitle, liveFingerprint, LIVE_STOP_GRACE_MS, PendingApprovals, rememberCall, askedText, bodyOf, approvalBody, type LiveProcess } from "./live.ts";
import type { ApprovalDecision, ChatCallbacks, ChatHandle, ChatTurn } from "./types.ts";
import { clipOutput } from "./tool-text.ts";

/**
 * DeepSeek Harness live chat (docs/runtimes.md#live-chat): one `dsh --profile acp`
 * process per conversation, spoken to in the Agent Client Protocol over stdio
 * (newline-delimited JSON-RPC), its session kept open between turns.
 *
 * - Approvals: the harness asks `session/request_permission` before an action its
 *   sandbox and approval preset do not cover; the answer selects `allow_once` or
 *   `reject_once` from the options the harness offered.
 * - Stop: `session/cancel`; the prompt settles with `stopReason: "cancelled"` and
 *   the process stays open for the next turn.
 * - Reuse: `session/new` names the session the conversation keeps; a later process
 *   for the same conversation resumes it with `session/resume`.
 * - Model: the overlay sets the first route, `session/set_config_option` switches
 *   it between turns.
 *
 * ACP carries one prompt at a time and has no way to add a message to a running
 * turn, so a live DeepSeek Harness turn has no `steer`.
 *
 * The persona travels in the process's `--patch` overlay (the ACP profile's own
 * prompt is replaced); the profile and its tools stay as configured.
 */

const MODEL_CONFIG_ID = "model";
/** The model a conversation starts on when the first turn names none. */
const DEFAULT_MODELS: Record<string, string> = { "deepseek-official": "deepseek-v4-flash", "deepseek-account": "deepseek-flash" };

export type AcpPatchOptions = {
  /** The agent's prompt: the harness's own identity and runtime context stay. */
  persona?: string;
  provider: string;
  model: string;
};

/** ACP's opaque model option value: the full route as JSON. */
export function acpModelValue(provider: string, model: string): string {
  return JSON.stringify([provider, model]);
}

/** `provider:model` or a bare model, with the configured route as the default provider. */
export function acpModel(model: string, provider: string): { provider: string; model: string } {
  const i = model.indexOf(":");
  return i > 0 ? { provider: model.slice(0, i), model: model.slice(i + 1) } : { provider, model };
}

/** The model a process starts on. */
export function defaultAcpModel(provider: string): string {
  return DEFAULT_MODELS[provider] ?? "deepseek-v4-flash";
}

/** The `--patch` overlay for a live process: the persona and the session's first model route. */
export function buildAcpPatch(o: AcpPatchOptions): string {
  const rows: string[] = [];
  if (o.persona) rows.push(`- id: system-prompt\n  config:\n    personaPrefix: ${JSON.stringify(o.persona)}`);
  rows.push(`- id: acp\n  config:\n    provider: ${JSON.stringify(o.provider)}\n    model: ${JSON.stringify(o.model)}`);
  return `${rows.join("\n")}\n`;
}

type Update = {
  sessionUpdate?: string;
  content?: unknown;
  toolCallId?: string;
  title?: string;
  name?: string;
  status?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
};

type SeenTool = { title: string; name?: string; input?: unknown };

type Approval = { rpcId: RpcId; options: AcpOption[] };

type Turn = {
  cb: ChatCallbacks;
  stopping: boolean;
  stopTimer?: ReturnType<typeof setTimeout>;
};

export { acpText as contentText };

/** The model a `configOptions` list reports as current. */
function currentModel(options: unknown): { provider: string; model: string } | undefined {
  if (!Array.isArray(options)) return undefined;
  const option = options.find((o) => o && typeof o === "object" && (o as { id?: string }).id === MODEL_CONFIG_ID) as { currentValue?: unknown } | undefined;
  if (typeof option?.currentValue !== "string") return undefined;
  try {
    const value = JSON.parse(option.currentValue) as unknown;
    if (Array.isArray(value) && typeof value[0] === "string" && typeof value[1] === "string") return { provider: value[0], model: value[1] };
  } catch {
    /* an unknown value keeps the model the overlay set */
  }
  return undefined;
}

export type DshLiveOptions = {
  bin: string[];
  profile: string;
  provider: string;
  turn: ChatTurn;
};

export class DshLive implements LiveProcess {
  readonly fingerprint: string;
  sid: string | null;
  private readonly peer: AcpPeer;
  private readonly ready: Promise<string>;
  private readonly tools = new Map<string, SeenTool>();
  private readonly dir: string;
  private readonly first: ChatTurn;
  private current: Turn | null = null;
  private approvals: PendingApprovals<Approval> | null = null;
  private model: { provider: string; model: string };
  private imageSupport = false;

  constructor(opts: DshLiveOptions) {
    this.first = opts.turn;
    this.fingerprint = liveFingerprint(opts.turn);
    this.sid = opts.turn.sessionId ?? null;
    this.model = acpModel(opts.turn.model ?? defaultAcpModel(opts.provider), opts.provider);
    this.dir = mkdtempSync(join(tmpdir(), "space-dsh-acp-"));
    const file = join(this.dir, "patch.yml");
    writeFileSync(file, buildAcpPatch({ persona: opts.turn.systemPrompt, provider: this.model.provider, model: this.model.model }), { mode: 0o600 });
    try {
      this.peer = new AcpPeer({
        cmd: [...opts.bin, "--profile", opts.profile, "--patch", file],
        cwd: opts.turn.cwd,
        env: opts.turn.env ?? process.env,
        label: "DeepSeek Harness",
        unexplained: "DeepSeek Harness protocol error",
        onNotify: (method, params) => {
          if (method === "session/update") this.update(params);
        },
        onRequest: (id, method, params) => {
          if (method !== "session/request_permission" || !params) return false;
          this.permission(id, params);
          return true;
        },
        onExit: (why) => {
          rmSync(this.dir, { recursive: true, force: true });
          if (this.current) this.endTurn(this.current.stopping ? "stopped" : why);
        },
      });
    } catch (e) {
      // A missing CLI or directory throws here, before onExit could remove the overlay.
      rmSync(this.dir, { recursive: true, force: true });
      throw e;
    }
    this.ready = this.open();
    this.ready.catch(() => this.peer.kill());
  }

  get alive(): boolean {
    return this.peer.alive;
  }

  get busy(): boolean {
    return this.current !== null;
  }

  turn(turn: ChatTurn, cb: ChatCallbacks): ChatHandle {
    const t: Turn = { cb, stopping: false };
    this.current = t;
    this.approvals = new PendingApprovals((event) => cb.onEvent(JSON.stringify(event)));
    void (async () => {
      const sid = await this.ready;
      if (this.current !== t) return;
      cb.onSession?.(sid);
      cb.onEvent(JSON.stringify({ type: "system", subtype: "init", session_id: sid, model: `${this.model.provider}:${this.model.model}` }));
      if (t.stopping) return this.endTurn("stopped");
      if (turn.images?.length && !this.imageSupport) throw new Error("this model route does not support images");
      const want = acpModel(turn.model ?? defaultAcpModel(this.model.provider), this.model.provider);
      if (want.provider !== this.model.provider || want.model !== this.model.model) {
        await this.peer.call("session/set_config_option", { sessionId: sid, configId: MODEL_CONFIG_ID, value: acpModelValue(want.provider, want.model) });
        if (this.current !== t) return;
        this.model = want;
        if (t.stopping) return this.endTurn("stopped");
      }
      const prompt = [
        ...(turn.message ? [{ type: "text", text: turn.message }] : []),
        ...(turn.images ?? []).map((image) => ({ type: "image", data: image.data, mimeType: image.mediaType })),
      ];
      const result = await this.peer.call("session/prompt", { sessionId: sid, prompt });
      if (this.current !== t) return;
      const reason = String(result.stopReason ?? "end_turn");
      if (reason === "cancelled") {
        cb.onEvent(JSON.stringify({ type: "result", session_id: sid, is_error: false, subtype: "cancelled", result: "" }));
        return this.endTurn(t.stopping ? "stopped" : null);
      }
      if (reason === "refusal") {
        const error = "the agent refused the turn";
        cb.onEvent(JSON.stringify({ type: "result", session_id: sid, is_error: true, result: error }));
        return this.endTurn(error);
      }
      cb.onEvent(JSON.stringify({ type: "result", session_id: sid, is_error: false, result: "" }));
      this.endTurn(null);
    })().catch((e) => {
      if (this.current === t) this.endTurn(t.stopping ? "stopped" : `could not run DeepSeek Harness: ${(e as Error).message}`);
    });
    return {
      kill: () => this.stop(t),
      respond: (id, decision) => this.respond(t, id, decision),
    };
  }

  get whenExited(): Promise<number> {
    return this.peer.whenExited;
  }

  close(): void {
    this.peer.close(this.sid ? { method: "session/close", params: { sessionId: this.sid } } : undefined);
  }

  // ------------------------------------------------------------------ turn operations

  private stop(t: Turn): void {
    if (this.current !== t || t.stopping) return;
    t.stopping = true;
    for (const id of this.approvals?.ids() ?? []) this.respond(t, id, "deny");
    this.cancel();
    t.stopTimer = setTimeout(() => this.peer.kill(), LIVE_STOP_GRACE_MS);
    t.stopTimer.unref?.();
  }

  private cancel(): void {
    if (this.sid) this.peer.notify("session/cancel", { sessionId: this.sid });
  }

  private respond(t: Turn, id: string, decision: ApprovalDecision): boolean {
    if (this.current !== t) return false;
    const approval = this.approvals?.take(id, decision);
    if (!approval) return false;
    const option = decision === "allow"
      ? approval.options.find((o) => o.kind === "allow_once") ?? approval.options.find((o) => o.kind === "allow_always")
      : approval.options.find((o) => o.kind === "reject_once") ?? approval.options.find((o) => o.kind === "reject_always");
    this.peer.answer(approval.rpcId, acpOutcome(option));
    return true;
  }

  // ------------------------------------------------------------------ protocol

  /** Handshake, then the conversation's session: resumed when the turn names one, else a new one. */
  private async open(): Promise<string> {
    const init = await this.peer.call("initialize", { protocolVersion: ACP_PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: ACP_CLIENT });
    const image = (init.agentCapabilities as { promptCapabilities?: { image?: unknown } } | undefined)?.promptCapabilities?.image;
    this.imageSupport = image === true;
    const base = { cwd: this.first.cwd, mcpServers: [] };
    const result = this.first.sessionId
      ? await this.peer.call("session/resume", { sessionId: this.first.sessionId, ...base })
      : await this.peer.call("session/new", base);
    // A resumed session answers with its options only; the id is the one the turn named.
    const sid = typeof result.sessionId === "string" ? result.sessionId : this.first.sessionId;
    if (!sid) throw new Error("DeepSeek Harness did not name the session");
    this.sid = sid;
    const current = currentModel(result.configOptions);
    if (current) this.model = current;
    return sid;
  }

  private permission(rpcId: RpcId, params: Record<string, unknown>): void {
    const callId = String((params.toolCall as { toolCallId?: string } | undefined)?.toolCallId ?? "");
    const seen = this.tools.get(callId);
    const options = acpOptions(params.options);
    const t = this.current;
    if (!t || t.stopping || !this.approvals || (this.sid && typeof params.sessionId === "string" && params.sessionId !== this.sid)) {
      this.peer.answer(rpcId, acpOutcome(undefined));
      return;
    }
    const input = seen?.input;
    const reason = input && typeof input === "object"
      ? [(input as Record<string, unknown>).description, (input as Record<string, unknown>).justification].find((v) => typeof v === "string" && v)
      : undefined;
    const id = `dsh-${String(rpcId)}`;
    this.approvals.add(id, { rpcId, options }, {
      tool: seen?.name ?? seen?.title ?? "Tool",
      title: approvalTitle(input) || seen?.title || "DeepSeek Harness",
      ...bodyOf(approvalBody(input)),
      ...(typeof reason === "string" ? { detail: askedText(reason) } : {}),
      input,
    });
  }

  private update(params: Record<string, unknown>): void {
    const t = this.current;
    if (!t) return;
    if (this.sid && typeof params.sessionId === "string" && params.sessionId !== this.sid) return;
    const u = (params.update ?? {}) as Update;
    const emit = (event: unknown) => t.cb.onEvent(JSON.stringify(event));
    if (u.sessionUpdate === "agent_message_chunk") {
      const text = acpText(u.content);
      if (text) emit({ type: "assistant", message: { content: [{ type: "text", text }] } });
      return;
    }
    if (u.sessionUpdate === "tool_call" && u.toolCallId) {
      const input = u.rawInput ?? {};
      rememberCall(this.tools, u.toolCallId, { title: String(u.title ?? u.name ?? "Tool"), ...(u.name ? { name: u.name } : {}), input });
      emit({ type: "assistant", message: { content: [{ type: "tool_use", id: u.toolCallId, name: u.name ?? u.title ?? "tool", input }] } });
      return;
    }
    if (u.sessionUpdate === "tool_call_update" && u.toolCallId && (u.status === "completed" || u.status === "failed")) {
      const seen = this.tools.get(u.toolCallId);
      if (seen && typeof u.title === "string" && u.title) seen.title = u.title;
      const output = acpText(u.content) || (typeof u.rawOutput === "string" ? u.rawOutput : "");
      emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: u.toolCallId, is_error: u.status === "failed", content: clipOutput(output, 12_000) }] } });
    }
  }

  private endTurn(error: string | null): void {
    const t = this.current;
    if (!t) return;
    clearTimeout(t.stopTimer);
    for (const id of this.approvals?.ids() ?? []) this.approvals?.take(id, "cancelled");
    this.current = null;
    this.approvals = null;
    t.cb.onFinish(error);
  }
}
