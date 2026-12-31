import { type Fields, decode, fields, fieldsOrNull, isFields } from "../decode.ts";
import { INTERRUPTED, type LoopEvent } from "./loop.ts";
import type { Block, ImageBlock, JobView, PermissionMode, PersonAnswer, TextBlock, TokenUsage } from "./types.ts";

/**
 * Claude Code's `stream-json` as this harness speaks it (docs/harness.md#protocol): the lines it reads and the lines
 * it writes, as `src/space/runtimes/claude-live.ts` sends and reads them. Shapes only; engine.ts decides when.
 */

// ---------------------------------------------------------------- in

export type InLine =
  /** `raw`: the message's content as it came, to be said back. */
  | { type: "user"; content: Block[]; raw: unknown }
  | { type: "control_request"; id: string; subtype: string; request: Fields }
  | { type: "control_response"; id: string; ok: boolean; response: Fields; error?: string }
  /** Nothing to do about it: a keep-alive, a line of a newer client. */
  | { type: "other" };

const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

function blocksOf(content: unknown): Block[] {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) return [];
  return content.flatMap((raw): (TextBlock | ImageBlock)[] => {
    const b = fieldsOrNull(raw);
    if (b?.type === "text" && typeof b.text === "string" && b.text) return [{ type: "text", text: b.text }];
    const source = b?.type === "image" ? fieldsOrNull(b.source) : null;
    if (source?.type === "base64" && typeof source.data === "string" && typeof source.media_type === "string" && IMAGE_TYPES.includes(source.media_type)) {
      return [{ type: "image", source: { type: "base64", media_type: source.media_type, data: source.data } }];
    }
    return [];
  });
}

/** One line of stdin. Throws a `DecodeError` for one that is no JSON object. */
export function readLine(line: string): InLine {
  const doc = decode(line, fields, "stdin");
  if (doc.type === "user") {
    const raw = fieldsOrNull(doc.message)?.content;
    return { type: "user", content: blocksOf(raw), raw };
  }
  if (doc.type === "control_request") {
    const request = fieldsOrNull(doc.request) ?? {};
    return { type: "control_request", id: String(doc.request_id ?? ""), subtype: String(request.subtype ?? ""), request };
  }
  if (doc.type === "control_response") {
    const r = fieldsOrNull(doc.response) ?? {};
    return { type: "control_response", id: String(r.request_id ?? ""), ok: r.subtype === "success", response: fieldsOrNull(r.response) ?? {}, ...(typeof r.error === "string" ? { error: r.error } : {}) };
  }
  return { type: "other" };
}

/** A rule in Claude Code's syntax as the two parts `permission_suggestions` have. */
const ruleParts = (rule: string): { toolName: string; ruleContent?: string } => {
  const m = /^([^(]+)\(([\s\S]*)\)$/.exec(rule);
  return m ? { toolName: m[1]!, ruleContent: m[2]! } : { toolName: rule };
};
const ruleText = (raw: unknown): string[] => {
  const r = fieldsOrNull(raw);
  if (typeof r?.toolName !== "string") return [];
  return [typeof r.ruleContent === "string" && r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName];
};

/** The person's answer to a card: what the client sent back for `can_use_tool`. */
export function personAnswer(line: Extract<InLine, { type: "control_response" }>): PersonAnswer {
  const { response } = line;
  if (line.ok && response.behavior === "allow") {
    const updates = Array.isArray(response.updatedPermissions) ? response.updatedPermissions.filter(isFields) : [];
    const rules = updates.flatMap((u) => (u.type === "addRules" && u.behavior === "allow" && Array.isArray(u.rules) ? u.rules.flatMap(ruleText) : []));
    return { behavior: "allow", ...(isFields(response.updatedInput) ? { updatedInput: response.updatedInput } : {}), ...(rules.length ? { rules } : {}) };
  }
  const why = typeof response.message === "string" && response.message.trim() ? response.message.trim() : line.error;
  return { behavior: "deny", message: why || "The person declined this call." };
}

// ---------------------------------------------------------------- out

export type Line = Record<string, unknown> & { type: string };

/** What the process has spent, by model: the running totals of a `result` line. */
export type Totals = { costUsd: number; models: Record<string, { usage: TokenUsage; costUsd: number; contextWindow: number; maxOutput: number }> };

const now = () => new Date().toISOString();

/** Builds the lines of a session; `session()` is read for each, for `/clear` starts another. */
export class Lines {
  constructor(private readonly session: () => string) {}

  private line(line: Line, uuid: string = crypto.randomUUID()): Line {
    return { ...line, uuid, session_id: this.session() };
  }

  init(o: { cwd: string; model: string; mode: PermissionMode; tools: string[]; mcp: { name: string; status: string }[]; commands: string[]; skills: string[]; agents: string[]; version: string }): Line {
    return this.line({
      type: "system",
      subtype: "init",
      cwd: o.cwd,
      tools: o.tools,
      mcp_servers: o.mcp,
      model: o.model,
      permissionMode: o.mode,
      slash_commands: o.commands,
      skills: o.skills,
      agents: o.agents,
      output_style: "default",
      harness: "space",
      harness_version: o.version,
      // Not a claim to be it: clients read from this whether a resumed process counts its totals from zero, as this one and Claude Code before 2.1.277 do (claude-figures.ts).
      claude_code_version: "1.0.0",
    });
  }

  /** What the loop said; `parent` names the call whose subagent said it. Null for what has no line of its own. */
  event(e: LoopEvent, parent: string | null = null): Line | null {
    switch (e.type) {
      case "stream":
        return this.line({ type: "stream_event", event: e.event, parent_tool_use_id: parent });
      case "assistant":
        return this.line({ type: "assistant", message: { id: e.id || `msg_${e.uuid}`, type: "message", role: "assistant", model: e.model, content: e.content, stop_reason: e.stopReason, stop_sequence: null, usage: e.usage }, parent_tool_use_id: parent, timestamp: now() }, e.uuid);
      case "result":
        return this.line({ type: "user", message: { role: "user", content: [e.block] }, parent_tool_use_id: parent, timestamp: now(), ...(e.detail !== undefined ? { tool_use_result: e.detail } : {}) }, e.uuid);
      case "compacting":
        return this.line({ type: "system", subtype: "status", status: "compacting" });
      case "compacted":
        return this.line({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: e.trigger, ...(e.preTokens ? { pre_tokens: e.preTokens } : {}) } });
      case "compact_failed":
        return this.line({ type: "system", subtype: "status", status: null, compact_result: "failed", compact_error: e.error });
      case "again":
        return this.retry({ attempt: e.attempt, maxRetries: e.attempt, delayMs: e.delayMs, status: null, error: e.error });
      case "incoming":
        return null;
    }
  }

  /** The compaction went well; its `compact_boundary` follows. */
  compactDone(): Line {
    return this.line({ type: "system", subtype: "status", status: null, compact_result: "success" });
  }

  permissionMode(mode: PermissionMode): Line {
    return this.line({ type: "system", subtype: "status", status: null, permissionMode: mode });
  }

  /** A message of the person's when it is read, said back for a client that asked for it (`--replay-user-messages`). Pictures without their bytes: the client has them, and together they are more than it reads in one line (live.ts `MAX_EVENT_LINE`). */
  replay(raw: unknown, uuid?: string): Line {
    return this.line({ type: "user", message: { role: "user", content: Array.isArray(raw) ? raw.map(withoutBytes) : raw }, parent_tool_use_id: null, isReplay: true, timestamp: now() }, uuid);
  }

  /** A report the agent took in while a turn ran: never the person's words. */
  notice(text: string, uuid: string): Line {
    return this.line({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, isReplay: true, origin: { kind: "task-notification" }, timestamp: now() }, uuid);
  }

  /** The harness's own answer, in no model's name (`/status`). */
  own(text: string): Line {
    return this.line({ type: "assistant", message: { id: `msg_${crypto.randomUUID()}`, type: "message", role: "assistant", model: "<synthetic>", content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null }, parent_tool_use_id: null });
  }

  interrupted(): Line {
    return this.line({ type: "user", message: { role: "user", content: [{ type: "text", text: INTERRUPTED }] }, parent_tool_use_id: null });
  }

  retry(r: { attempt: number; maxRetries: number; delayMs: number; status: number | null; error: string }): Line {
    return this.line({ type: "system", subtype: "api_retry", attempt: r.attempt, max_retries: r.maxRetries, retry_delay_ms: r.delayMs, error_status: r.status, error: r.error });
  }

  jobsChanged(jobs: JobView[]): Line {
    return this.line({ type: "system", subtype: "background_tasks_changed", tasks: jobs.filter((j) => j.status === "running").map((j) => ({ task_id: j.id, task_type: taskType(j), description: j.description })) });
  }
  jobStarted(j: JobView): Line {
    return this.line({ type: "system", subtype: "task_started", task_id: j.id, ...(j.toolUseId ? { tool_use_id: j.toolUseId } : {}), description: j.description, is_backgrounded: true, task_type: taskType(j) });
  }
  jobUpdated(j: JobView): Line {
    return this.line({ type: "system", subtype: "task_updated", task_id: j.id, patch: { status: j.status, end_time: j.endedAt } });
  }
  jobEnded(j: JobView): Line {
    return this.line({ type: "system", subtype: "task_notification", task_id: j.id, ...(j.toolUseId ? { tool_use_id: j.toolUseId } : {}), status: j.status, summary: jobSummary(j) });
  }

  canUseTool(id: string, r: { tool: string; input: unknown; toolUseId: string; reason: string; routine?: true; rules: string[]; agent?: string }): Line {
    // What the call is for, in the model's words, then why it asks: a client shows `description` when there is one.
    const said = r.tool === "Bash" && isFields(r.input) && typeof r.input.description === "string" ? r.input.description.trim() : "";
    const why = r.routine ? "" : r.reason;
    return {
      type: "control_request",
      request_id: id,
      request: {
        subtype: "can_use_tool",
        tool_name: r.tool,
        input: r.input,
        tool_use_id: r.toolUseId,
        ...(said ? { description: [said, why].filter(Boolean).join(" · ") } : {}),
        ...(why ? { decision_reason: why } : {}),
        ...(r.agent ? { agent_id: r.agent } : {}),
        ...(r.rules.length ? { permission_suggestions: [{ type: "addRules", rules: r.rules.map(ruleParts), behavior: "allow", destination: "session" }] } : {}),
      },
    };
  }
  /** An open card is void: the turn was stopped. */
  cancel(id: string): Line {
    return { type: "control_cancel_request", request_id: id };
  }
  done(id: string, response: Record<string, unknown> = {}): Line {
    return { type: "control_response", response: { subtype: "success", request_id: id, response } };
  }
  refused(id: string, error: string): Line {
    return { type: "control_response", response: { subtype: "error", request_id: id, error } };
  }

  /** An answer beside the conversation (`/btw`): of a type of its own, so that nobody takes it for what the agent said in its turn. */
  aside(a: { id: string; question: string; status: "started" | "answered" | "failed"; text?: string; error?: string }): Line {
    return this.line({ type: "aside", ...a });
  }

  result(r: {
    subtype: "success" | "error_during_execution" | "error_max_turns";
    text: string;
    ms: number;
    apiMs: number;
    turns: number;
    stopReason: string | null;
    usage: TokenUsage;
    totals: Totals;
    denials: { tool: string; toolUseId: string; input: unknown }[];
    origin?: "task-notification";
  }): Line {
    return this.line({
      type: "result",
      subtype: r.subtype,
      is_error: r.subtype !== "success",
      duration_ms: Math.round(r.ms),
      duration_api_ms: Math.round(r.apiMs),
      num_turns: r.turns,
      result: r.text,
      stop_reason: r.stopReason,
      total_cost_usd: r.totals.costUsd,
      usage: { ...r.usage },
      modelUsage: Object.fromEntries(
        Object.entries(r.totals.models).map(([model, m]) => [
          model,
          { inputTokens: m.usage.input_tokens, outputTokens: m.usage.output_tokens, cacheReadInputTokens: m.usage.cache_read_input_tokens, cacheCreationInputTokens: m.usage.cache_creation_input_tokens, costUSD: m.costUsd, contextWindow: m.contextWindow, maxOutputTokens: m.maxOutput },
        ]),
      ),
      permission_denials: r.denials.map((d) => ({ tool_name: d.tool, tool_use_id: d.toolUseId, tool_input: d.input })),
      ...(r.origin ? { origin: { kind: r.origin } } : {}),
    });
  }
}

const withoutBytes = (block: unknown): unknown => {
  const b = fieldsOrNull(block), source = b?.type === "image" ? fieldsOrNull(b.source) : null;
  return b && source ? { ...b, source: { ...source, data: "" } } : block;
};

const taskType = (j: JobView) => (j.kind === "bash" ? "local_bash" : j.kind === "agent" ? "local_agent" : "session");
const jobSummary = (j: JobView) => `${j.kind === "bash" ? "Background command" : j.kind === "agent" ? "Agent" : "Session"} "${j.description}" ${j.status}${j.summary ? `: ${j.summary}` : ""}`.slice(0, 500);

/** A job's report as the agent reads it and the session keeps it: Claude Code's head (runtimes/tool-text.ts `taskNotice`), then all of what the job said. */
export const jobReport = (j: JobView, report: string): string =>
  ["<task-notification>", `<task-id>${j.id}</task-id>`, ...(j.toolUseId ? [`<tool-use-id>${j.toolUseId}</tool-use-id>`] : []), `<status>${j.status}</status>`, `<summary>${jobSummary(j).replaceAll("<", "&lt;")}</summary>`, "</task-notification>", report].join("\n");
