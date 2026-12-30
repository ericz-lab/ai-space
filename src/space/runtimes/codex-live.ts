import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMPACTING, compactedLine, liveFingerprint, LIVE_STOP_GRACE_MS, agentQuestions, PendingApprovals, questionAnswers, readLines, tail, rememberCall, askedText, bodyOf, type LiveProcess } from "./live.ts";
import { fieldsOrNull } from "../decode.ts";
import { pastNpmShim } from "./npm-shim.ts";
import { endProcess, folderThere } from "./process.ts";
import { codexRetry } from "./retry.ts";
import type { AgentQuestion, ApprovalDecision, ApprovalScope, ChatCallbacks, ChatHandle, ChatTurn, QuestionAnswers, SteerInput } from "./types.ts";
import { isPlainCall } from "./plain-command.ts";
import { clipOutput } from "./tool-text.ts";

/**
 * Codex live chat (docs/runtimes.md#live-chat): one `codex app-server` process per conversation,
 * spoken to in JSON-RPC over stdio, its thread kept open between turns. Events are translated into
 * Claude Code's `stream-json` shapes, as the one-shot `codex exec` chat does.
 *
 * - Approvals: the thread runs with `approvalPolicy: "on-request"` (unless the tier is "all
 *   permissions"), so a command or edit outside the sandbox becomes a request to the host.
 *   A connector's (MCP) tool that needs approval comes as an elicitation marked `codex_approval_kind`; what a
 *   connector asks by itself (a form, a page to open) is declined, and the turn says so.
 *   A plain call of one of the turn's `spaceCommands` is let through: ai-space asks about it itself.
 * - The run token: Codex keeps variables named TOKEN from the commands it runs, so the turn's is set for the thread.
 * - Questions: `request_user_input`, which Codex otherwise offers only in plan mode, is enabled for
 *   every turn; its questions reach the panel as an approval request with `questions`.
 * - Steering: `turn/steer` adds input to the running turn; it fails once the turn has ended.
 * - Stop: `turn/interrupt`; the thread stays open for the next turn.
 * - Compact: `thread/compact/start` runs a turn of its own that says nothing but its `contextCompaction` item
 *   (Codex compacts by itself in the middle of a turn with the same item). It would replace a running turn, so
 *   it only ever starts on an idle thread.
 * - A side question: an `ephemeral` fork, which Codex never writes to disk.
 */

type Sandbox = { mode: "read-only" | "workspace-write" | "danger-full-access"; policy: Record<string, unknown> };

/** The panel's tier as Codex's approval policy and sandbox. */
export function codexLivePolicy(permissionMode: string | undefined, addDirs: string[] = []): { approvalPolicy: "on-request" | "never"; sandbox: Sandbox } {
  if (permissionMode === "bypassPermissions") return { approvalPolicy: "never", sandbox: { mode: "danger-full-access", policy: { type: "dangerFullAccess" } } };
  if (permissionMode === "acceptEdits") {
    // The turn's extra directories (its memory, its app's source) join the workspace as writable roots.
    return { approvalPolicy: "on-request", sandbox: { mode: "workspace-write", policy: { type: "workspaceWrite", writableRoots: [...addDirs], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false } } };
  }
  const readOnly = { mode: "read-only" as const, policy: { type: "readOnly", networkAccess: false } };
  // Plan mode reads and answers; nothing to approve.
  return { approvalPolicy: permissionMode === "plan" ? "never" : "on-request", sandbox: readOnly };
}

type Rpc = { id?: number | string; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { message?: string } };
type Item = { type?: string; id?: string; text?: string; command?: string; aggregatedOutput?: string | null; exitCode?: number | null; status?: string; changes?: { path: string; kind?: unknown; diff?: string }[]; server?: string; durationMs?: number | null; summary?: string[]; tool?: string; arguments?: unknown; result?: unknown; error?: { message?: string } | null; query?: string; content?: { type?: string; text?: string }[] };

type Turn = {
  cb: ChatCallbacks;
  spaceCommands: readonly string[];
  /** The turn is a compaction the person asked for; it takes no messages. */
  compact: boolean;
  /** What the context held when a compaction began. */
  before?: number;
  id: string | null;
  /** The turn's own message item has not shown up yet. */
  ownPending: boolean;
  stopping: boolean;
  /** Codex said that it asks the model service again, and nothing since. */
  retrying?: boolean;
  stopTimer?: ReturnType<typeof setTimeout>;
  /** The thread's token totals when the turn began; undefined when they are not known (a resumed thread before its first report). */
  base?: TokenBreakdown;
  /** Codex reported token counts during the turn. */
  reported?: boolean;
  /** What each of the turn's requests used, where Codex said so. */
  requests: TokenBreakdown[];
  /** The turn's id was told (`system`/`runtime_turn`). */
  named?: boolean;
};

/** Codex's token counts (`thread/tokenUsage/updated`): `inputTokens` includes the cached ones. */
type TokenBreakdown = { inputTokens: number; cachedInputTokens: number; cacheWriteInputTokens: number; outputTokens: number; totalTokens: number };
const TOKEN_KINDS = ["inputTokens", "cachedInputTokens", "cacheWriteInputTokens", "outputTokens"] as const;
const NO_TOKENS: TokenBreakdown = { inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, totalTokens: 0 };

type Approval = { rpcId: number | string; kind: "command" | "file" | "permissions" | "question" | "connector"; permissions?: unknown; questions?: AgentQuestion[] };

/**
 * The process's command after the binary: live web search, the plan tool (docs/runtimes.md#the-list-of-steps;
 * Codex 0.175 leaves it out unless asked), and the question tool outside plan mode.
 */
export const CODEX_LIVE_ARGS = ["app-server", "-c", 'web_search="live"', "-c", "tools.update_plan.enabled=true", "--enable", "default_mode_request_user_input"];

const TOOL_ITEMS = new Set(["commandExecution", "fileChange", "mcpToolCall", "webSearch"]);

export class CodexLive implements LiveProcess {
  readonly fingerprint: string;
  sid: string | null;
  alive = true;
  private readonly proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  private readonly ready: Promise<string>;
  private readonly calls = new Map<number, { resolve: (r: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  private readonly fileChanges = new Map<string, { title: string; body: string }>();
  /** Questions of the open question requests, by request id. */
  private readonly questions = new Map<string, AgentQuestion[]>();
  private current: Turn | null = null;
  private approvals: PendingApprovals<Approval> | null = null;
  private serial = 0;
  private stderr: { text: () => string } = { text: () => "" };
  /** Why stdout could not be read further (an event line over the limit); the turn ends with it. */
  private readError: string | undefined;
  private imageDir: string | undefined;
  /** The thread's token totals, its last request's and its model's context window, as Codex last reported them. */
  private tokens: { total: TokenBreakdown; last?: TokenBreakdown; window?: number } | undefined;

  constructor(bin: string[], private readonly first: ChatTurn) {
    this.fingerprint = liveFingerprint(first);
    this.sid = first.fork ? null : first.sessionId ?? null;
    this.proc = Bun.spawn(pastNpmShim([...bin, ...CODEX_LIVE_ARGS], first.env), { cwd: folderThere(first.cwd), env: first.env ?? process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const proc = this.proc;
    this.stderr = tail(proc.stderr);
    void readLines(proc.stdout, (line) => this.line(line))
      // A line too long to read (or a broken pipe): end the process, so the turn ends with why.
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
    // A new thread starts from nothing; a resumed or forked one from what Codex reports, once it has.
    const base = this.tokens?.total ?? (this.first.sessionId ? undefined : NO_TOKENS);
    const t: Turn = { cb, spaceCommands: turn.spaceCommands ?? [], compact: turn.command === "compact", id: null, ownPending: true, stopping: false, requests: [], ...(base ? { base } : {}) };
    this.current = t;
    this.approvals = new PendingApprovals((event) => cb.onEvent(JSON.stringify(event)));
    void (async () => {
      const threadId = await this.ready;
      if (this.current !== t) return;
      this.sid = threadId;
      cb.onSession?.(threadId);
      cb.onEvent(JSON.stringify({ type: "system", subtype: "init", session_id: threadId, model: turn.model ?? "codex" }));
      if (t.stopping) return this.endTurn("stopped");
      if (t.compact) {
        // Its answer is empty: `turn/started` names the turn, `turn/completed` ends it.
        t.cb.onEvent(COMPACTING);
        await this.call("thread/compact/start", { threadId });
        return;
      }
      const { approvalPolicy, sandbox } = codexLivePolicy(turn.permissionMode, [...(turn.addDirs ?? []), ...(turn.workDirs ?? [])]);
      const result = await this.call("turn/start", {
        threadId,
        input: await this.input(turn),
        approvalPolicy,
        sandboxPolicy: sandbox.policy,
        ...(turn.model ? { model: turn.model } : {}),
      });
      const id = (result.turn as { id?: string } | undefined)?.id;
      if (this.current !== t) return;
      t.id = id ?? null;
      if (id) this.name(t, id);
      if (t.stopping) this.interrupt(t);
    })().catch((e) => {
      if (this.current === t) this.endTurn(t.stopping ? "stopped" : `could not run Codex: ${(e as Error).message}`);
    });
    return {
      kill: () => this.stop(t),
      steer: (input) => this.steer(t, input),
      respond: (id, decision, answers, scope) => this.respond(t, id, decision, answers, scope),
    };
  }

  get whenExited(): Promise<number> {
    return this.proc.exited;
  }

  close(): void {
    if (!this.alive) return;
    this.kill();
  }

  // ------------------------------------------------------------------ turn operations

  private async steer(t: Turn, input: SteerInput): Promise<void> {
    if (this.current !== t || t.stopping || t.compact || !t.id || !this.sid) throw new Error("the turn cannot take a message now; send it as a new one");
    await this.call("turn/steer", { threadId: this.sid, expectedTurnId: t.id, input: await this.input(input) });
  }

  private respond(t: Turn, id: string, decision: ApprovalDecision, answers?: QuestionAnswers, scope?: ApprovalScope): boolean {
    if (this.current !== t) return false;
    const questions = this.questions.get(id);
    const given = questions && decision === "allow" ? questionAnswers(questions, answers) : null;
    // A question without answers is skipped: Codex gets no answers and the agent goes on without them.
    const approval = this.approvals?.take(id, questions && !given ? "deny" : decision, given ?? undefined);
    if (!approval) return false;
    this.questions.delete(id);
    if (approval.kind === "question") {
      this.write({ id: approval.rpcId, result: { answers: Object.fromEntries(Object.entries(given ?? {}).map(([q, a]) => [q, { answers: a }])) } });
      return true;
    }
    if (approval.kind === "connector") {
      this.write({ id: approval.rpcId, result: elicited(decision === "allow", scope === "session") });
      return true;
    }
    const result = approval.kind === "permissions"
      ? { permissions: decision === "allow" ? approval.permissions ?? {} : {}, scope: decision === "allow" && scope === "session" ? "session" : "turn" }
      : { decision: decision === "allow" ? (scope === "session" ? "acceptForSession" : "accept") : "decline" };
    this.write({ id: approval.rpcId, result });
    return true;
  }

  private stop(t: Turn): void {
    if (this.current !== t || t.stopping) return;
    t.stopping = true;
    for (const id of this.approvals?.ids() ?? []) this.respond(t, id, "deny");
    // Before the turn has an id there is nothing to interrupt yet: `turn` interrupts it once it does.
    if (t.id) this.interrupt(t);
    t.stopTimer = setTimeout(() => this.kill(), LIVE_STOP_GRACE_MS);
    t.stopTimer.unref?.();
  }

  /** The turn's id, kept with the turn (docs/develop.md#transcript): a conversation rewind forks through one. Told once. */
  private name(t: Turn, id: string): void {
    if (t.named) return;
    t.named = true;
    t.cb.onEvent(JSON.stringify({ type: "system", subtype: "runtime_turn", turn_id: id }));
  }

  private interrupt(t: Turn): void {
    if (this.sid && t.id) this.call("turn/interrupt", { threadId: this.sid, turnId: t.id }).catch(() => this.kill());
  }

  // ------------------------------------------------------------------ protocol

  /** Handshake, then the conversation's thread: resumed (or forked) when the turn names one, else a new one. */
  private async open(): Promise<string> {
    await this.call("initialize", { clientInfo: { name: "ai_space", title: "ai-space", version: "1.0" } });
    this.write({ method: "initialized", params: {} });
    const t = this.first;
    const { approvalPolicy, sandbox } = codexLivePolicy(t.permissionMode, [...(t.addDirs ?? []), ...(t.workDirs ?? [])]);
    const params = {
      cwd: t.cwd,
      approvalPolicy,
      sandbox: sandbox.mode,
      ...(t.model ? { model: t.model } : {}),
      ...(t.systemPrompt ? { developerInstructions: t.systemPrompt } : {}),
      ...(t.env?.SPACE_RUN_TOKEN ? { config: { shell_environment_policy: { set: { SPACE_RUN_TOKEN: t.env.SPACE_RUN_TOKEN } } } } : {}),
    };
    // A rewound conversation (docs/develop.md#checkpoints-and-rewind) is a copy through an earlier turn: `lastTurnId`.
    const result = t.sessionId ? await this.call(t.fork ? "thread/fork" : "thread/resume", { threadId: t.sessionId, ...(t.fork && t.resumeAt ? { lastTurnId: t.resumeAt } : {}), ...(t.aside ? { ephemeral: true, excludeTurns: true } : {}), ...params }) : await this.call("thread/start", params);
    const id = (result.thread as { id?: string } | undefined)?.id;
    if (!id) throw new Error("Codex did not name the thread");
    return id;
  }

  private async input(input: SteerInput): Promise<unknown[]> {
    const items: unknown[] = input.message ? [{ type: "text", text: input.message, text_elements: [] }] : [];
    if (input.images?.length) {
      this.imageDir ??= await mkdtemp(join(tmpdir(), "space-chat-images-"));
      for (const image of input.images) {
        const path = join(this.imageDir, `image${++this.serial}.${image.mediaType.split("/")[1]}`);
        await Bun.write(path, Buffer.from(image.data, "base64"));
        items.push({ type: "localImage", path });
      }
    }
    return items;
  }

  private call(method: string, params: unknown): Promise<Record<string, unknown>> {
    if (!this.alive) return Promise.reject(new Error("Codex app-server is not running"));
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve, reject });
      this.write({ id, method, params });
    });
  }

  private line(line: string): void {
    let m: Rpc;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (m.method && m.id !== undefined) return this.serverRequest(m);
    if (m.id !== undefined) {
      const call = this.calls.get(Number(m.id));
      if (!call) return;
      this.calls.delete(Number(m.id));
      if (m.error) call.reject(new Error(m.error.message ?? "Codex protocol error"));
      else call.resolve(m.result ?? {});
      return;
    }
    if (m.method) this.notification(m.method, m.params ?? {});
  }

  private serverRequest(m: Rpc): void {
    const p = m.params ?? {};
    const t = this.current;
    const kind = m.method === "item/commandExecution/requestApproval" ? "command" : m.method === "item/fileChange/requestApproval" ? "file" : m.method === "item/permissions/requestApproval" ? "permissions" : m.method === "item/tool/requestUserInput" ? "question" : m.method === "mcpServer/elicitation/request" ? "connector" : null;
    if (!kind || !t || t.stopping || !this.approvals || (t.id && p.turnId !== t.id && !(kind === "connector" && p.turnId === null))) {
      if (kind === "permissions") return this.write({ id: m.id, result: { permissions: {}, scope: "turn" } });
      if (kind === "question") return this.write({ id: m.id, result: { answers: {} } });
      if (kind === "connector") return this.write({ id: m.id, result: elicited(false) });
      if (kind) return this.write({ id: m.id, result: { decision: "decline" } });
      return this.write({ id: m.id, error: { code: -32601, message: `ai-space does not handle ${m.method}` } });
    }
    if (kind === "command" && isPlainCall(String(p.command ?? ""), t.spaceCommands)) return this.write({ id: m.id, result: { decision: "accept" } });
    const reason = typeof p.reason === "string" && p.reason ? { detail: askedText(p.reason) } : {};
    const id = `codex-${String(m.id)}`;
    if (kind === "question") {
      const questions = agentQuestions(p.questions);
      this.questions.set(id, questions);
      return this.approvals.add(id, { rpcId: m.id!, kind }, { tool: "AskUserQuestion", title: askedText(questions.map((q) => q.question).join("\n")), questions });
    }
    if (kind === "connector") {
      const call = connectorCall(p);
      if (call) return this.approvals.add(id, { rpcId: m.id!, kind }, call);
      t.cb.onEvent(JSON.stringify({ type: "notice", kind: "declined", text: `${connectorName(p)} asked for something ai-space cannot show here, so it was declined: ${String(p.message ?? "")}`.slice(0, 300) }));
      return this.write({ id: m.id, result: elicited(false) });
    }
    const change = this.fileChanges.get(String(p.itemId));
    // Each of these offers the session as a scope: `acceptForSession` for a command or an edit, `scope: "session"` for permissions.
    const scopes = ["session"];
    if (kind === "command") this.approvals.add(id, { rpcId: m.id!, kind }, { tool: "Bash", title: askedText(String(p.command ?? "")), ...reason, input: { command: p.command, cwd: p.cwd }, scopes });
    else if (kind === "file") this.approvals.add(id, { rpcId: m.id!, kind }, { tool: "Edit", title: change?.title ?? String(p.grantRoot ?? ""), ...bodyOf(change?.body ?? ""), ...reason, scopes });
    else this.approvals.add(id, { rpcId: m.id!, kind, permissions: p.permissions }, { tool: "Permissions", title: askedText(JSON.stringify(p.permissions ?? {})), ...reason, scopes });
  }

  private notification(method: string, p: Record<string, unknown>): void {
    if (method === "thread/tokenUsage/updated") return this.tokenUsage(p);
    const t = this.current;
    if (!t || (this.sid && p.threadId !== undefined && p.threadId !== this.sid)) return;
    if (t.id && p.turnId !== undefined && p.turnId !== t.id) return;
    const emit = (event: unknown) => t.cb.onEvent(JSON.stringify(event));
    const retry = method === "error" ? codexRetry(p) : null;
    if (retry) {
      t.retrying = true;
      return emit(retry);
    }
    // The service answers again. Said here: what it begins with (a thought) may have no event of its own for a while.
    if (t.retrying && method.startsWith("item/")) {
      t.retrying = false;
      emit({ type: "system", subtype: "status", status: null });
    }
    if (method === "turn/started" && t.compact && !t.id) {
      const id = (p.turn as { id?: unknown } | undefined)?.id;
      if (typeof id !== "string") return;
      t.id = id;
      this.name(t, id);
      if (t.stopping) this.interrupt(t);
      return;
    }
    if (method === "serverRequest/resolved") {
      this.questions.delete(`codex-${String(p.requestId)}`);
      return void this.approvals?.take(`codex-${String(p.requestId)}`, "cancelled");
    }
    if (method === "item/agentMessage/delta" && typeof p.delta === "string") {
      return emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: p.delta } } });
    }
    if (method === "turn/completed") {
      const turn = (p.turn ?? {}) as { id?: string; status?: string; error?: { message?: string } | null };
      // A turn that ends before `turn/start` has answered still names itself here.
      if (typeof turn.id === "string") this.name(t, turn.id);
      if (turn.status === "completed" && !t.stopping) {
        emit({ type: "result", session_id: this.sid, is_error: false, ...this.turnUsage(t) });
        return this.endTurn(null);
      }
      return this.endTurn(t.stopping || turn.status === "interrupted" ? "stopped" : turn.error?.message ?? `Codex turn ${turn.status ?? "failed"}`);
    }
    // The Develop page's transcript (docs/develop.md#transcript): the plan as a to-do call, a reasoning summary as thinking.
    if (method === "turn/plan/updated" && Array.isArray(p.plan)) {
      const id = `plan:${++this.serial}`;
      emit({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "update_plan", input: { plan: p.plan, ...(typeof p.explanation === "string" ? { explanation: p.explanation } : {}) } }] } });
      return emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "Plan updated" }] } });
    }
    if (method !== "item/started" && method !== "item/completed") return;
    const item = (p.item ?? {}) as Item;
    if (item.type === "contextCompaction") {
      if (method === "item/started") {
        t.before = this.context()?.tokens;
        // The turn that was asked for has said so already.
        return t.compact ? undefined : t.cb.onEvent(COMPACTING);
      }
      t.cb.onEvent(compactedLine(t.compact ? "manual" : "auto", t.before));
      // Codex counts what is left before it says the item is done: said again, for the reader drops the old count here.
      const context = this.context();
      if (context && context.tokens !== t.before) emit({ type: "system", subtype: "context_usage", ...context });
      return;
    }
    if (item.type === "reasoning" && method === "item/completed" && item.summary?.length) {
      return emit({ type: "assistant", message: { content: [{ type: "thinking", thinking: item.summary.join("\n\n") }] } });
    }
    if (item.type === "userMessage" && method === "item/started") {
      if (t.ownPending) t.ownPending = false;
      else emit({ type: "steer", text: (item.content ?? []).flatMap((c) => (c.type === "text" && c.text ? [c.text] : [])).join("\n") });
      return;
    }
    if (item.type === "agentMessage" && method === "item/completed" && item.text) {
      return emit({ type: "assistant", message: { content: [{ type: "text", text: item.text }] } });
    }
    if (!item.type || !TOOL_ITEMS.has(item.type) || !item.id) return;
    if (item.type === "fileChange") rememberCall(this.fileChanges, item.id, fileChange(item.changes ?? []));
    const name = item.type === "commandExecution" ? "Bash" : item.type === "fileChange" ? "Edit" : item.type === "webSearch" ? "WebSearch" : item.tool ?? item.type;
    // A file change carries its per-file diffs too, and an MCP call its server, for the page's renderers.
    const input = item.type === "mcpToolCall" ? item.arguments ?? {} : { command: item.command ?? item.query ?? item.changes?.map((c) => c.path).join(", ") ?? "", ...(item.type === "fileChange" && item.changes ? { changes: item.changes } : {}) };
    emit({ type: "assistant", message: { content: [{ type: "tool_use", id: item.id, name, input, ...(item.type === "mcpToolCall" && item.server ? { server: item.server } : {}) }] } });
    if (method === "item/completed") {
      const failed = item.status === "failed" || item.status === "declined" || (typeof item.exitCode === "number" && item.exitCode !== 0) || Boolean(item.error);
      const output = item.aggregatedOutput ?? item.error?.message ?? item.result ?? item.changes?.map((c) => c.diff ?? c.path).join("\n") ?? "";
      const content = clipOutput(typeof output === "string" ? output : JSON.stringify(output), 12000);
      const extra = { ...(typeof item.exitCode === "number" ? { exitCode: item.exitCode } : {}), ...(typeof item.durationMs === "number" ? { durationMs: item.durationMs } : {}) };
      emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: item.id, is_error: failed, content }] }, ...(Object.keys(extra).length ? { tool_use_result: extra } : {}) });
    }
  }

  /** Codex's running token totals for the thread (docs/develop.md#usage-and-status): kept for the turn's result line. */
  private tokenUsage(p: Record<string, unknown>): void {
    if (this.sid && p.threadId !== undefined && p.threadId !== this.sid) return;
    const u = p.tokenUsage && typeof p.tokenUsage === "object" ? (p.tokenUsage as Record<string, unknown>) : null;
    const total = breakdown(u?.total);
    if (!total) return;
    const last = breakdown(u?.last);
    const before = this.tokens?.total ?? this.current?.base;
    const window = typeof u?.modelContextWindow === "number" && u.modelContextWindow > 0 ? u.modelContextWindow : undefined;
    this.tokens = { total, ...(last ? { last } : {}), ...(window ? { window } : {}) };
    if (this.current) {
      this.current.reported = true;
      // `last` is one request's, but a report may be sent again, or follow requests that had none: it counts when the total grew by it.
      if (last && before && TOKEN_KINDS.some((k) => last[k] > 0) && TOKEN_KINDS.every((k) => total[k] - before[k] === last[k])) this.current.requests.push(last);
      // How full the context is now, for the composer's ring while the turn runs (docs/develop.md#the-context-ring).
      const context = this.context();
      if (context) this.current.cb.onEvent(JSON.stringify({ type: "system", subtype: "context_usage", ...context }));
    }
  }

  /** The context Codex last reported: its newest request's tokens, and the model's window when it named one. */
  private context(): { tokens: number; window?: number } | undefined {
    const now = this.tokens;
    if (!now?.last) return undefined;
    return { tokens: now.last.totalTokens || now.last.inputTokens + now.last.outputTokens, ...(now.window ? { window: now.window } : {}) };
  }

  /**
   * What the turn used, in the result line's Claude Code shape (`usage`, input without the cached
   * tokens), what each of its requests did (`requests`, `[input, cache read, cache write, output]`: a
   * long-context price is one request's), and how full the context is (`context`); nothing when Codex reported nothing or the
   * thread's totals before the turn are unknown. Added fields only: the line is the same otherwise.
   */
  private turnUsage(t: Turn): Record<string, unknown> {
    const now = this.tokens;
    if (!now || !t.reported) return {};
    const out: Record<string, unknown> = {};
    if (t.base) {
      const d = (k: keyof TokenBreakdown) => Math.max(0, now.total[k] - t.base![k]);
      out.usage = { input_tokens: uncached(d), cache_read_input_tokens: d("cachedInputTokens"), cache_creation_input_tokens: d("cacheWriteInputTokens"), output_tokens: d("outputTokens") };
      if (t.requests.length) out.requests = t.requests.map((r) => [uncached((k) => r[k]), r.cachedInputTokens, r.cacheWriteInputTokens, r.outputTokens]);
    }
    const context = this.context();
    if (context) out.context = context;
    return out;
  }

  private endTurn(error: string | null): void {
    const t = this.current;
    if (!t) return;
    clearTimeout(t.stopTimer);
    for (const id of this.approvals?.ids() ?? []) this.approvals?.take(id, "cancelled");
    this.questions.clear();
    this.current = null;
    this.approvals = null;
    t.cb.onFinish(error);
  }

  private exited(code: number): void {
    this.alive = false;
    for (const call of this.calls.values()) call.reject(new Error("Codex app-server exited"));
    this.calls.clear();
    if (this.imageDir) void rm(this.imageDir, { recursive: true, force: true });
    if (!this.current) return;
    this.endTurn(this.current.stopping ? "stopped" : (this.readError ?? (this.stderr.text().trim() || `Codex app-server exited with ${code}`)).slice(-800));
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
    endProcess(this.proc);
  }
}

/** The answer to an elicitation. `persist: "session"`: Codex does not ask for this tool again in the conversation's process. */
const elicited = (yes: boolean, session = false) => ({ action: yes ? "accept" : "decline", content: yes ? {} : null, _meta: yes && session ? { persist: "session" } : null });

const connectorName = (p: Record<string, unknown>): string => {
  const name = fieldsOrNull(p._meta)?.connector_name;
  return typeof name === "string" && name ? name : String(p.serverName ?? "A connector");
};

/** The connector's tool call an elicitation asks the person about; null when the connector asks something of its own. */
function connectorCall(p: Record<string, unknown>): { tool: string; title: string; detail?: string; input?: unknown; scopes: string[] } | null {
  const meta = fieldsOrNull(p._meta);
  if (meta?.codex_approval_kind !== "mcp_tool_call") return null;
  const said = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const params = fieldsOrNull(meta.tool_params);
  const detail = Object.entries(params ?? {}).map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`).join("\n");
  return {
    tool: said(meta.tool_name) ?? "MCP",
    title: `${connectorName(p)}: ${said(meta.tool_title) ?? said(meta.tool_name) ?? said(p.message) ?? ""}`,
    ...(detail ? { detail: askedText(detail) } : {}),
    ...(params ? { input: params } : {}),
    scopes: Array.isArray(meta.persist) && meta.persist.includes("session") ? ["session"] : [],
  };
}

/** A file change as a request says it: the files, and each one's diff (a new file's whole text), under its name when there are several. */
const fileChange = (changes: { path?: string; diff?: string }[]) => ({
  title: askedText(changes.map((c) => c.path).join(", ")),
  body: askedText(changes.flatMap((c) => (c.diff ? [changes.length > 1 ? `${c.path}\n${c.diff}` : c.diff] : [])).join("\n\n")),
});

/** The input that was neither read from the cache nor written to it. */
const uncached = (of: (k: keyof TokenBreakdown) => number) => Math.max(0, of("inputTokens") - of("cachedInputTokens") - of("cacheWriteInputTokens"));

/** One of Codex's token breakdowns, or undefined for anything else. */
function breakdown(raw: unknown): TokenBreakdown | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const n = (k: string) => (typeof r[k] === "number" && Number.isFinite(r[k]) && (r[k] as number) >= 0 ? (r[k] as number) : 0);
  if (typeof r.inputTokens !== "number" && typeof r.outputTokens !== "number") return undefined;
  return { inputTokens: n("inputTokens"), cachedInputTokens: n("cachedInputTokens"), cacheWriteInputTokens: n("cacheWriteInputTokens"), outputTokens: n("outputTokens"), totalTokens: n("totalTokens") };
}
