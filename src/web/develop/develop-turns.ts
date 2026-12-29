/**
 * The Develop page's transcript as turns (docs/develop.md#transcript): one turn per message of the
 * person's, holding the agent's work in order (text, thinking, tool calls with their full input and
 * result, approvals, compaction), how it ended and what the runtime said it cost. The same builder
 * reads a session's history (Claude Code's own transcript lines, or the agent's transcript route
 * turned into the same shapes) and a running turn's event stream (Claude Code's `stream-json`, which
 * the Codex adapter translates into), so a turn looks the same while it runs and afterwards.
 *
 * Pure: no React, no fetch. Every value is read from `unknown` with the guards below, since the
 * events come from outside the page.
 */
import type { RunSource } from "../../space/agents/run-source.ts";
import { commandOf } from "./develop-composer-rules.ts";
import type { Card } from "../../space/agents/cards.ts";
import type { DelegationView } from "../../space/agents/delegation-view.ts";
import type { ChatImage } from "../chat-images.ts";
import { delegationStarted, toolVariant } from "../chat-steps.ts";
import { taskNotice, toolErrorText } from "../../space/runtimes/tool-text.ts";

// ------------------------------------------------------------------ reading unknown values

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const time = (v: unknown): number | undefined => {
  const n = num(v);
  if (n !== undefined) return n;
  const s = str(v);
  const t = s ? Date.parse(s) : NaN;
  return Number.isFinite(t) ? t : undefined;
};

/** The longest tool output a step keeps, as the chat's steps do. */
export const OUTPUT_MAX = 12_000;

/** A content block's or a tool result's text: a string, the text blocks of a list, else JSON. */
export function resultText(content: unknown): string {
  if (content == null) return "";
  if (typeof content === "string") return content.slice(0, OUTPUT_MAX);
  const texts = list(content).flatMap((b) => (rec(b)?.type === "text" && typeof rec(b)?.text === "string" ? [String(rec(b)!.text)] : []));
  if (texts.length) return texts.join("\n").slice(0, OUTPUT_MAX);
  return (JSON.stringify(content) ?? "").slice(0, OUTPUT_MAX);
}

// ------------------------------------------------------------------ the model

export type ToolState = "running" | "background" | "completed" | "failed" | "incomplete" | "stopped";
export type ApprovalState = "waiting" | "allowed" | "denied" | "cancelled";
export type Question = { id: string; header: string; question: string; options: { label: string; description: string }[]; multiSelect: boolean };

export type ToolStep = {
  kind: "tool";
  id: string;
  name: string;
  input: Rec;
  output: string;
  state: ToolState;
  /** What the runtime adds to a result beyond its text (Claude Code's `toolUseResult`: a patch, counts). */
  result?: Rec;
  startedAt?: number;
  endedAt?: number;
  /** A sub-agent's own steps, when the stream nests them under its call. */
  children: DevStep[];
};
export type DevStep =
  | { kind: "text"; id: string; text: string; live: boolean }
  | { kind: "thinking"; id: string; text: string; ms?: number }
  | ToolStep
  | { kind: "approval"; id: string; name: string; title: string; detail: string; state: ApprovalState; questions?: Question[]; answers?: Record<string, string[]>; scopes: string[]; zh?: { title: string; detail?: string } }
  | { kind: "steer"; id: string; text: string }
  | { kind: "notice"; id: string; text: string; detail: string }
  /** Work given to another agent; `view` is what the newest event said of it, absent in a restored transcript. */
  | { kind: "delegation"; id: string; delegation: number; view?: DelegationView }
  | { kind: "compact"; id: string; trigger: string; preTokens?: number };

export type TurnCard = { card: Card; index: number; token?: string };

export type TurnEnd = "running" | "done" | "interrupted" | "failed";
export type TurnUsage = { input: number; output: number; cacheRead: number; cacheWrite: number };

export type DevTurn = {
  /** `turn:<what began it>`: the entry's number (`seq`) or its id (`uuid`), else its place among the turns, from 0 (a running turn is `turn:live`). */
  id: string;
  /** The person's message; null for a turn the agent started by itself. */
  person: string | null;
  /** The pictures sent with it, where the agent's transcript route gives them. */
  images?: ChatImage[];
  /** What an app's tools did this turn (docs/chat-cards.md), with the token its actions need when it came live. */
  cards?: TurnCard[];
  steps: DevStep[];
  end: TurnEnd;
  /** The context is being compacted now. */
  compacting?: boolean;
  startedAt?: number;
  endedAt?: number;
  model?: string;
  /**
   * From the runtime's result line (a live run's `result`), or for a past turn from what the Server
   * logged of its run (the transcript route's `turn` mark); absent when neither carried it.
   */
  durationMs?: number;
  usage?: TurnUsage;
  costUsd?: number;
  error?: string;
  /** Seen here to its end: its run, and on whose account that ran, where the Space was certain (src/space/agents/run-source.ts). */
  run?: { id: string; source?: RunSource };
  // Rewind (docs/develop.md#checkpoints-and-rewind)
  /** The id of the person's message that started the turn (Claude Code's record), what a rewind names. */
  uuid?: string;
  /** The session's snapshot of the files before this turn, as the transcript route placed it. */
  snapshot?: number;
};

// ------------------------------------------------------------------ the builder

/** Enough of a card, a delegation and a picture for what draws them to be safe with it; the Space checked the rest. */
const isCard = (v: unknown): v is Card => typeof rec(v)?.kind === "string" && Array.isArray(rec(v)?.items);
const isDelegation = (v: unknown): v is DelegationView => {
  const d = rec(v);
  return !!d && typeof d.id === "number" && typeof d.state === "string" && !!rec(d.to) && Array.isArray(d.notes) && Array.isArray(d.asking);
};
const isImage = (v: unknown): v is ChatImage => typeof rec(v)?.data === "string" && typeof rec(v)?.mediaType === "string";

const isPersonText = (text: string) => !!text.trim() && !text.trimStart().startsWith("<");
const INTERRUPTED = /^\[Request interrupted by user/;

/**
 * Builds turns from events in order. `apply` takes one event (with the time it was seen, for a
 * stream whose lines carry none); `turns()` is a snapshot.
 */
export class TurnBuilder {
  private list: DevTurn[] = [];
  private streaming: string | null = null;
  serial = 0;
  /** What names the event being read, whatever part of the transcript is here; and how many turns it began. */
  private key: string | undefined;
  private began = 0;
  /** Before the number of a step: the turn's own name, where it has one. */
  private of = "";
  private readonly tools = new Map<string, ToolStep>();
  /**
   * The last line was the results of the agent's tool calls: the agent is between two calls of one
   * turn. A person's message read there was added to the running turn (Claude Code reads such a
   * message once the running call ends and records it as a plain user line), not a new turn.
   */
  private betweenCalls = false;

  private id(kind: "turn" | "compact"): string {
    return `${kind}:${this.key === undefined ? this.list.length : this.began ? `${this.key}.${this.began}` : this.key}`;
  }

  /** A turn of the person's (or the agent's, with `null`) begins. */
  start(person: string | null, at?: number, id = this.id("turn")): DevTurn {
    this.close();
    if (this.key !== undefined) {
      this.of = `${this.key}.${this.began++}.`;
      this.serial = 0;
    }
    const turn: DevTurn = { id, person, steps: [], end: "running", ...(at !== undefined ? { startedAt: at } : {}) };
    this.list.push(turn);
    return turn;
  }

  /**
   * A person's message: added to the running turn when the agent is between calls or a call of its
   * is still open (an approval waiting), else a turn of its own. A message the transcript route marked
   * as the start of a logged run (`own`) is a turn of its own whatever comes before it.
   */
  private person(text: string, at?: number, own = false): DevTurn | null {
    const last = this.list.at(-1);
    if (!own && (this.betweenCalls || (last && hasRunning(last.steps))) && last && last.end === "running") {
      this.betweenCalls = false;
      last.steps.push({ kind: "steer", id: `steer:${this.of}${++this.serial}`, text });
      this.stamp(last, at);
      return null;
    }
    this.betweenCalls = false;
    return this.start(text, at);
  }

  /** A message the record or the route says was added to a running turn: a step of the newest turn. */
  private steer(text: string, at?: number): void {
    this.betweenCalls = false;
    const last = this.list.at(-1);
    if (!last) return void this.start(text, at);
    last.steps.push({ kind: "steer", id: `steer:${this.of}${++this.serial}`, text });
    this.stamp(last, at);
  }

  private current(at?: number): DevTurn {
    const last = this.list.at(-1);
    if (last && last.end === "running") return last;
    return this.start(null, at);
  }

  /** The turn before the next one ends: done, unless something said otherwise. */
  private close() {
    const last = this.list.at(-1);
    if (last && last.end === "running") this.finish(last, "done");
  }

  private finish(turn: DevTurn, end: Exclude<TurnEnd, "running">) {
    turn.end = end;
    delete turn.compacting;
    const walk = (steps: DevStep[]) => {
      for (const s of steps) {
        if (s.kind === "tool") {
          if (s.state === "running") s.state = end === "interrupted" ? "stopped" : "incomplete";
          walk(s.children);
        }
        if (s.kind === "approval" && s.state === "waiting") s.state = "cancelled";
        if (s.kind === "text") s.live = false;
      }
    };
    walk(turn.steps);
    this.streaming = null;
  }

  private stamp(turn: DevTurn, at: number | undefined) {
    if (at === undefined) return;
    if (turn.startedAt === undefined || at < turn.startedAt) turn.startedAt = at;
    if (turn.endedAt === undefined || at > turn.endedAt) turn.endedAt = at;
  }

  /** Where a step goes: a sub-agent's steps under its call, else the turn. */
  private place(turn: DevTurn, parent: string | undefined): DevStep[] {
    const call = parent ? this.tools.get(parent) : undefined;
    return call ? call.children : turn.steps;
  }

  private text(turn: DevTurn, text: string, final: boolean) {
    const current = this.streaming ? turn.steps.find((s) => s.id === this.streaming) : undefined;
    if (current && current.kind === "text") {
      current.text = final ? text : current.text + text;
      if (final) {
        current.live = false;
        this.streaming = null;
      }
      return;
    }
    const id = `text:${this.of}${++this.serial}`;
    turn.steps.push({ kind: "text", id, text, live: !final });
    if (!final) this.streaming = id;
  }

  apply(raw: unknown, seenAt?: number): void {
    const ev = rec(raw);
    if (!ev) return;
    const key = num(ev.seq)?.toString() ?? str(ev.uuid);
    if (key !== this.key) this.began = 0;
    this.key = key;
    const type = str(ev.type);
    const at = time(ev.timestamp) ?? seenAt;
    const parent = str(ev.parent_tool_use_id) ?? undefined;
    const message = rec(ev.message);
    const content = message?.content;

    if (type === "user") {
      if (ev.isMeta === true || ev.isCompactSummary === true || ev.isVisibleInTranscriptOnly === true) return;
      // The transcript route's marks (docs/develop.md#transcript): added to a running run, or the start of one.
      const steered = ev.steer === true;
      const own = !steered && (rec(ev.turn) !== undefined || num(ev.snapshot) !== undefined);
      // What Claude Code writes to the model itself (a picture's size, a skill's text): `isMeta` in its
      // record, `isSynthetic` in its live stream. A job's report comes marked the same and is shown.
      const ownNote = ev.isSynthetic === true;
      if (typeof content === "string") {
        const notice = taskNotice(content);
        if (notice) return void this.current(at).steps.push({ kind: "notice", id: `notice:${this.of}${++this.serial}`, text: notice.line, detail: notice.detail });
        if (INTERRUPTED.test(content.trim())) return this.interrupted(at);
        if (ownNote) return;
        if (isPersonText(content)) {
          if (steered) return this.steer(content, at);
          this.markStarted(this.person(content, at, own), ev);
        }
        return;
      }
      const blocks = list(content).map(rec).filter((b): b is Rec => !!b);
      const results = blocks.filter((b) => b.type === "tool_result");
      for (const b of results) {
        const step = this.tools.get(String(b.tool_use_id));
        if (!step) continue;
        const failed = b.is_error === true;
        const text = resultText(b.content);
        step.output = failed ? toolErrorText(text) : text;
        const extra = rec(ev.toolUseResult) ?? rec(ev.tool_use_result);
        if (extra) step.result = extra;
        step.state = failed ? "failed" : step.input.run_in_background === true ? "background" : "completed";
        if (at !== undefined) step.endedAt = at;
        this.stamp(this.current(at), at);
      }
      if (results.length && !parent) this.betweenCalls = true;
      if (results.length || parent) return;
      const text = blocks.filter((b) => b.type === "text").map((b) => str(b.text) ?? "").join("");
      if (INTERRUPTED.test(text.trim())) return this.interrupted(at);
      if (ownNote) return;
      const pictures = blocks.filter((b) => b.type === "image").length;
      if (isPersonText(text) || pictures) {
        const said = text || `[${pictures} image${pictures > 1 ? "s" : ""}]`;
        if (steered) return this.steer(said, at);
        this.markStarted(this.person(said, at, own), ev);
      }
      return;
    }

    // A message added to a running turn as Claude Code records it: an attachment (`queued_command`)
    // the next request carries, after the running call's results; a background job's report the
    // same way (`task-notification`).
    if (type === "attachment") {
      const att = rec(ev.attachment);
      if (att?.type !== "queued_command") return;
      const prompt = att.prompt;
      const blocks = list(prompt).map(rec).filter((b): b is Rec => !!b);
      const text = typeof prompt === "string" ? prompt : blocks.filter((b) => b.type === "text").map((b) => str(b.text) ?? "").join("");
      const mode = str(att.commandMode);
      if (mode === "task-notification") {
        const notice = taskNotice(text);
        if (notice) this.current(at).steps.push({ kind: "notice", id: `notice:${this.of}${++this.serial}`, text: notice.line, detail: notice.detail });
        return;
      }
      if (mode !== undefined && mode !== "prompt") return;
      const pictures = blocks.filter((b) => b.type === "image").length;
      if (text.trim() || pictures) this.steer(text.trim() ? text : `[${pictures} image${pictures > 1 ? "s" : ""}]`, at);
      return;
    }

    if (type === "assistant") {
      if (!parent) this.betweenCalls = false;
      const turn = this.current(at);
      this.stamp(turn, at);
      const model = str(message?.model);
      if (model && !model.startsWith("<")) turn.model = model;
      const into = this.place(turn, parent);
      for (const b of list(content).map(rec)) {
        if (!b) continue;
        if (b.type === "text" && typeof b.text === "string" && b.text) {
          if (parent) into.push({ kind: "text", id: `text:${this.of}${++this.serial}`, text: b.text, live: false });
          else this.text(turn, b.text, true);
        }
        if (b.type === "thinking" || b.type === "redacted_thinking") {
          const ms = num(ev.thinkingDurationMs);
          into.push({ kind: "thinking", id: `thinking:${this.of}${++this.serial}`, text: str(b.thinking) ?? "", ...(ms !== undefined ? { ms } : {}) });
        }
        if (b.type === "tool_use" && typeof b.id === "string") {
          const known = this.tools.get(b.id);
          const input = rec(b.input) ?? {};
          if (known) {
            known.input = input;
            continue;
          }
          // Codex's MCP call names its server beside the tool (codex-live.ts): drawn as an MCP tool.
          const named = str(b.name) ?? "tool";
          const server = str(b.server);
          const step: ToolStep = { kind: "tool", id: b.id, name: server && !named.startsWith("mcp__") ? `mcp__${server}__${named}` : named, input, output: "", state: "running", children: [], ...(at !== undefined ? { startedAt: at } : {}) };
          this.tools.set(b.id, step);
          into.push(step);
        }
      }
      return;
    }

    if (type === "stream_event") {
      const delta = rec(rec(ev.event)?.delta);
      if (!parent && delta?.type === "text_delta" && typeof delta.text === "string") this.text(this.current(at), delta.text, false);
      return;
    }

    if (type === "system") {
      const sub = str(ev.subtype);
      if (sub === "init") {
        const model = str(ev.model);
        if (model) this.current(at).model = model;
      }
      if (sub === "status") {
        const turn = this.list.at(-1);
        if (ev.status === "compacting") this.current(at).compacting = true;
        else if (turn) delete turn.compacting;
      }
      if (sub === "compact_boundary") {
        const meta = rec(ev.compactMetadata) ?? rec(ev.compact_metadata) ?? {};
        const pre = num(meta.preTokens) ?? num(meta.pre_tokens);
        // Between turns (the last one had answered) it stands on its own; in the middle of work, where it happened.
        const last = this.list.at(-1);
        if (last) delete last.compacting;
        const answered = last?.steps.at(-1)?.kind === "text" && !hasRunning(last.steps);
        const turn = last && last.end === "running" && !answered ? last : this.start(null, at, this.id("compact"));
        turn.steps.push({ kind: "compact", id: `compact:${this.of}${++this.serial}`, trigger: str(meta.trigger) ?? "auto", ...(pre !== undefined ? { preTokens: pre } : {}) });
        if (turn.id.startsWith("compact:")) this.finish(turn, "done");
      }
      if (sub === "task_notification") {
        const summary = str(ev.summary) ?? str(ev.task_id) ?? "";
        this.current(at).steps.push({ kind: "notice", id: `notice:${this.of}${++this.serial}`, text: summary, detail: [summary, str(ev.status) && `status: ${str(ev.status)}`].filter(Boolean).join("\n") });
      }
      return;
    }

    if (type === "result") {
      const turn = this.current(at);
      const ms = num(ev.duration_ms);
      if (ms !== undefined) turn.durationMs = ms;
      const cost = num(ev.turn_cost_usd) ?? num(ev.total_cost_usd);
      if (cost !== undefined) turn.costUsd = cost;
      const u = rec(ev.usage);
      if (u && (num(u.input_tokens) !== undefined || num(u.output_tokens) !== undefined)) {
        turn.usage = { input: num(u.input_tokens) ?? 0, output: num(u.output_tokens) ?? 0, cacheRead: num(u.cache_read_input_tokens) ?? 0, cacheWrite: num(u.cache_creation_input_tokens) ?? 0 };
      }
      if (!turn.model) {
        const models = Object.keys(rec(ev.modelUsage) ?? {});
        if (models.length === 1) turn.model = models[0];
      }
      this.stamp(turn, at);
      if (ev.is_error === true) {
        turn.error = str(ev.result) ?? str(ev.subtype) ?? "";
        this.finish(turn, "failed");
      } else this.finish(turn, "done");
      return;
    }

    if (type === "approval_request" && typeof ev.id === "string") {
      const turn = this.current(at);
      if (turn.steps.some((s) => s.kind === "approval" && s.id === ev.id)) return;
      const questions = list(ev.questions).map(questionOf).filter((q): q is Question => !!q);
      const zh = rec(ev.zh), zhTitle = str(zh?.title), zhDetail = str(zh?.detail);
      turn.steps.push({ kind: "approval", id: ev.id, name: str(ev.tool) ?? "tool", title: str(ev.title) ?? "", detail: str(ev.detail) ?? "", state: "waiting", scopes: list(ev.scopes).filter((s): s is string => typeof s === "string"), ...(zhTitle ? { zh: { title: zhTitle, ...(zhDetail ? { detail: zhDetail } : {}) } } : {}), ...(questions.length ? { questions } : {}) });
      return;
    }
    if (type === "approval_resolved" && typeof ev.id === "string") {
      for (const turn of this.list) {
        const step = turn.steps.find((s) => s.kind === "approval" && s.id === ev.id);
        if (step?.kind !== "approval") continue;
        step.state = ev.decision === "allow" ? "allowed" : ev.decision === "deny" ? "denied" : "cancelled";
        const answers = rec(ev.answers);
        if (answers) step.answers = Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, list(v).map(String)]));
      }
      return;
    }
    if (type === "cards") {
      const token = str(ev.token);
      const cards = list(ev.cards).flatMap((card, index) => (isCard(card) ? [{ card, index, ...(token ? { token } : {}) }] : []));
      if (!cards.length) return;
      const turn = this.current(at);
      turn.cards = [...(turn.cards ?? []), ...cards];
      return;
    }
    if (type === "delegation") {
      const view = isDelegation(ev.delegation) ? ev.delegation : undefined;
      const id = view?.id ?? num(ev.id);
      if (id === undefined) return;
      const known = this.list.flatMap((t) => t.steps).find((s) => s.kind === "delegation" && s.delegation === id);
      if (known?.kind === "delegation") {
        if (view) known.view = view;
      } else this.current(at).steps.push({ kind: "delegation", id: `delegation:${id}`, delegation: id, ...(view ? { view } : {}) });
      return;
    }
    // The Space's own word that the run failed (the process died, a timeout): no result line comes then.
    if (type === "error" && typeof ev.error === "string" && ev.status !== "stopped") return void (this.current(at).error = ev.error);
    if (type === "steer" && typeof ev.text === "string") return void this.current(at).steps.push({ kind: "steer", id: `steer:${this.of}${++this.serial}`, text: ev.text });
    if (type === "notice" && typeof ev.text === "string") return void this.current(at).steps.push({ kind: "notice", id: `notice:${this.of}${++this.serial}`, text: ev.text, detail: str(ev.detail) ?? "" });
  }

  /** Rewind: the message's id and the snapshot the transcript route placed on it. */
  /** A message that started a turn of its own carries that turn's marks; one added to a running turn carries none. */
  private markStarted(turn: DevTurn | null, ev: Rec) {
    if (turn) this.mark(turn, ev);
  }

  private mark(turn: DevTurn, ev: Rec) {
    const uuid = str(ev.uuid);
    if (uuid) turn.uuid = uuid;
    const images = list(ev.images).filter(isImage);
    if (images.length) turn.images = images;
    const n = num(ev.snapshot);
    if (n !== undefined && Number.isSafeInteger(n) && n > 0) turn.snapshot = n;
    // What the Server logged of the run the message started (docs/develop.md#transcript): never estimated.
    const logged = rec(ev.turn);
    if (logged) {
      const ms = num(logged.durationMs);
      if (ms !== undefined && ms >= 0) turn.durationMs = ms;
      const u = rec(logged.usage);
      if (u && (num(u.inputTokens) !== undefined || num(u.outputTokens) !== undefined)) turn.usage = { input: num(u.inputTokens) ?? 0, output: num(u.outputTokens) ?? 0, cacheRead: num(u.cacheReadTokens) ?? 0, cacheWrite: num(u.cacheWriteTokens) ?? 0 };
      const cost = num(logged.costUsd);
      if (cost !== undefined && cost >= 0) turn.costUsd = cost;
      const model = str(logged.model);
      if (model && !turn.model) turn.model = model;
    }
  }

  private interrupted(at: number | undefined) {
    this.betweenCalls = false;
    const last = this.list.at(-1);
    if (!last) return;
    this.stamp(last, at);
    if (last.end === "running" || last.end === "done") this.finish(last, "interrupted");
  }

  /** The stream ended: a turn still open ends as `end` says. */
  end(end: Exclude<TurnEnd, "running"> = "done", error?: string): void {
    const last = this.list.at(-1);
    if (!last || last.end !== "running") return;
    if (error) last.error = error;
    this.finish(last, end);
  }

  turns(): DevTurn[] {
    return structuredClone(this.list);
  }
}

const hasRunning = (steps: DevStep[]) => steps.some((s) => s.kind === "tool" && s.state === "running");

function questionOf(raw: unknown): Question | null {
  const q = rec(raw);
  if (!q || typeof q.question !== "string") return null;
  const options = list(q.options).map(rec).filter((o): o is Rec => !!o).map((o) => ({ label: str(o.label) ?? "", description: str(o.description) ?? "" }));
  return { id: str(q.id) ?? q.question, header: str(q.header) ?? "", question: q.question, options, multiSelect: q.multiSelect === true };
}

/**
 * A session's history as turns. `lastEnd` is how the session's newest turn ended when the transcript
 * cannot say (a turn that failed leaves no line saying so).
 */
export function buildTurns(events: unknown[], lastEnd?: "failed"): DevTurn[] {
  const b = new TurnBuilder();
  for (const ev of events) b.apply(ev);
  b.end(lastEnd === "failed" ? "failed" : "done");
  return b.turns();
}

/** A running turn, built as its stream comes: `apply` takes one event with the time the page saw it, `turn()` is a snapshot. */
export class LiveTurn {
  private readonly b = new TurnBuilder();

  /** `count`: the number of steps to count its own on from (a turn whose beginning is put in counts it below 1). */
  constructor(message: string | null, startedAt?: number, count = 0) {
    // `/compact` is nothing the person said: the turn is its mark.
    this.b.start(message?.trim() && !commandOf(message) ? message : null, startedAt, "turn:live");
    this.b.serial = count;
  }

  /** The number of the newest step that has no id of its own. */
  get count(): number {
    return this.b.serial;
  }

  apply(ev: unknown, at: number): void {
    this.b.apply(ev, at);
  }

  end(end: Exclude<TurnEnd, "running">): void {
    this.b.end(end);
  }

  turn(): DevTurn {
    // A live turn is one turn: a second "start" from a replayed line folds back into it.
    const all = this.b.turns();
    const first = all[0]!;
    for (const t of all.slice(1)) first.steps.push(...t.steps);
    const last = all.at(-1)!;
    const cards = all.flatMap((t) => t.cards ?? []);
    return { ...first, end: last.end, ...(cards.length ? { cards } : {}), ...(last.durationMs !== undefined ? { durationMs: last.durationMs } : {}), ...(last.usage ? { usage: last.usage } : {}), ...(last.costUsd !== undefined ? { costUsd: last.costUsd } : {}), ...(last.error ? { error: last.error } : {}), ...(last.model ?? first.model ? { model: last.model ?? first.model } : {}), ...(last.endedAt ?? first.endedAt ? { endedAt: last.endedAt ?? first.endedAt } : {}) };
  }
}

/** A running turn from its message and its whole stream. */
export function buildLiveTurn(message: string | null, startedAt: number | undefined, events: { ev: unknown; at: number }[], ended?: Exclude<TurnEnd, "running">): DevTurn {
  const live = new LiveTurn(message, startedAt);
  for (const { ev, at } of events) live.apply(ev, at);
  if (ended) live.end(ended);
  return live.turn();
}

/**
 * The history up to a turn that still runs on it: the transcript is written as the turn goes, so
 * it may already hold the turn from its own message on (as `historyBeforeRun` does for messages).
 */
export function turnsBeforeRun(turns: DevTurn[], message: string | null | undefined): DevTurn[] {
  const own = (message ?? "").trim();
  if (!own) return turns;
  // A compaction has no message to find: a transcript read while it runs may end with its mark.
  if (commandOf(own)) return turns.at(-1)?.person === null && turns.at(-1)!.steps.every((s) => s.kind === "compact") ? turns.slice(0, -1) : turns;
  const at = turns.findLastIndex((t) => t.person?.includes(own));
  return at >= 0 ? turns.slice(0, at) : turns;
}

/**
 * The agent's transcript route (`GET …/sessions/:sid`, any runtime) as events, for a session whose
 * runtime keeps no Claude Code transcript: the steps keep their order, a tool's input is the one line
 * the route kept (a command, a path, a query), its output as recorded.
 */
export type HistoryMessageLike = { role: "user"; text: string; turnId?: string; added?: true; images?: ChatImage[] } | { role: "ai"; text: string; cards?: Card[]; steps?: ({ kind: "text"; text: string } | { kind: "tool"; name: string; input: string; output: string; failed: boolean } | { kind: "notice"; text: string; detail: string } | { kind: "compact" })[] };
/**
 * Codex's messages name their turn (`turnId`): a turn's first message carries the id as the turn's
 * `uuid` (what a rewind names) with the marks the develop transcript route gave for it (`marks`, its
 * snapshot, its run's start as the turn's time, and its figures); a second message of the same turn was added while it ran, as was one marked `added` (Claude Code). With
 * `cutAfter` (a pending conversation rewind) the history stops after that turn. `from`: the messages are a
 * part, whose first is this one of the whole; each event then says which it came from (`seq`), so a turn
 * keeps its name when an older part comes before it.
 */
export function messagesToEvents(messages: HistoryMessageLike[], marks?: Record<string, unknown>, cutAfter?: string, from?: number): unknown[] {
  const out: unknown[] = [];
  const at = from === undefined ? () => ({}) : (i: number) => ({ seq: from + i });
  let n = 0;
  let turnId: string | undefined;
  let passed = false;
  for (const [i, m] of messages.entries()) {
    const seq = at(i);
    if (from !== undefined) n = 0;
    if (m.role === "user") {
      if (cutAfter && passed && m.turnId !== cutAfter) break;
      if (cutAfter && m.turnId === cutAfter) passed = true;
      if (m.added || (m.turnId && m.turnId === turnId)) {
        out.push({ ...seq, type: "steer", text: m.text });
        continue;
      }
      turnId = m.turnId;
      const mark = m.turnId ? rec(marks?.[m.turnId]) : undefined;
      const began = mark ? num(mark.at) : undefined;
      out.push({ ...seq, type: "user", message: { content: m.text }, ...(m.images?.length ? { images: m.images } : {}), ...(m.turnId ? { uuid: m.turnId } : {}), ...(began !== undefined ? { timestamp: new Date(began).toISOString() } : {}), ...(mark && num(mark.snapshot) !== undefined ? { snapshot: mark.snapshot } : {}), ...(mark && rec(mark.turn) ? { turn: mark.turn } : {}) });
      continue;
    }
    const steps = m.steps?.length ? m.steps : [{ kind: "text" as const, text: m.text }];
    for (const s of steps) {
      if (s.kind === "text") out.push({ ...seq, type: "assistant", message: { content: [{ type: "text", text: s.text }] } });
      else if (s.kind === "notice") out.push({ ...seq, type: "notice", text: s.text, detail: s.detail });
      else if (s.kind === "compact") out.push({ ...seq, type: "system", subtype: "compact_boundary" });
      else if (delegationStarted(s) !== undefined) out.push({ ...seq, type: "delegation", id: delegationStarted(s) });
      else {
        const id = from === undefined ? `h${++n}` : `h${from + i}.${++n}`;
        out.push({ ...seq, type: "assistant", message: { content: [{ type: "tool_use", id, name: s.name, input: inputOf(s.name, s.input) }] } });
        out.push({ ...seq, type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: s.output, is_error: s.failed }] } });
      }
    }
    if (m.cards?.length) out.push({ ...seq, type: "cards", cards: m.cards });
  }
  return out;
}

/** A one-line input the transcript route kept, as the object the renderers read. */
function inputOf(name: string, line: string): Rec {
  const kind = toolKind(name);
  if (kind === "bash") return { command: line };
  if (kind === "read" || kind === "write") return { file_path: line };
  if (kind === "edit") return { paths: line };
  if (kind === "search") return { pattern: line };
  if (kind === "web") return /^https?:/.test(line) ? { url: line } : { query: line };
  if (kind === "task") return { description: line };
  try {
    return rec(JSON.parse(line)) ?? { input: line };
  } catch {
    return line ? { input: line } : {};
  }
}

// ------------------------------------------------------------------ what a tool is

export type ToolKind = "edit" | "write" | "bash" | "read" | "search" | "web" | "todo" | "task" | "mcp" | "question" | "other";

/** Which renderer draws a call, by its name (Claude Code's and Codex's names, and MCP's). */
export function toolKind(name: string): ToolKind {
  if (/^mcp__/.test(name)) return "mcp";
  if (/^(askuserquestion|request_user_input)$/i.test(name)) return "question";
  const v = toolVariant(name);
  if (v === "edit" || v === "write" || v === "bash" || v === "read" || v === "search" || v === "web" || v === "task") return v;
  if (v === "monitor") return "bash";
  if (v === "plan") return "todo";
  return "other";
}

/** `mcp__server__tool` as its server and tool. */
export function mcpName(name: string): { server: string; tool: string } {
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  return m ? { server: m[1]!, tool: m[2]! } : { server: "", tool: name };
}

/** The file a call names: Claude Code's `file_path` / `notebook_path`, else `path`. */
export const filePath = (input: Rec): string => str(input.file_path) ?? str(input.notebook_path) ?? str(input.path) ?? "";

/** A path as the person reads it: inside the session's directory, relative to it. */
export function shortPath(path: string, cwd?: string): string {
  if (!cwd || !path) return path;
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const base = norm(cwd);
  const p = norm(path);
  return p.startsWith(`${base}/`) ? p.slice(base.length + 1) : path;
}

// ------------------------------------------------------------------ diffs

export type DiffLine = { t: "+" | "-" | " "; text: string; old?: number; new?: number };
export type FileDiff = { path: string; lines: DiffLine[]; added: number; removed: number; hunks: number };

const MAX_DIFF_LINES = 4000;

function numbered(hunk: { oldStart?: number; newStart?: number; lines: DiffLine[] }): DiffLine[] {
  if (hunk.oldStart === undefined || hunk.newStart === undefined) return hunk.lines;
  let o = hunk.oldStart;
  let n = hunk.newStart;
  return hunk.lines.map((l) => (l.t === "+" ? { ...l, new: n++ } : l.t === "-" ? { ...l, old: o++ } : { ...l, old: o++, new: n++ }));
}

function counted(path: string, lines: DiffLine[], hunks: number): FileDiff {
  return { path, lines: lines.slice(0, MAX_DIFF_LINES), added: lines.filter((l) => l.t === "+").length, removed: lines.filter((l) => l.t === "-").length, hunks };
}

const splitLines = (s: string): string[] => (s === "" ? [] : s.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n"));

/**
 * A line diff of two texts (an edit's `old_string` and `new_string`): the common lines at both ends
 * kept as context, the middle by longest common subsequence when it is small, else all removed and
 * all added. No line numbers: the edit's input does not say where it is.
 */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = splitLines(before);
  const b = splitLines(after);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  const ctx = (lines: string[]): DiffLine[] => lines.map((text) => ({ t: " ", text }));
  let mid: DiffLine[];
  if (midA.length * midB.length > 250_000) mid = [...midA.map((text): DiffLine => ({ t: "-", text })), ...midB.map((text): DiffLine => ({ t: "+", text }))];
  else {
    // LCS table from the end, then walk it.
    const w = midB.length + 1;
    const dp = new Uint32Array((midA.length + 1) * w);
    for (let i = midA.length - 1; i >= 0; i--) for (let j = midB.length - 1; j >= 0; j--) dp[i * w + j] = midA[i] === midB[j] ? dp[(i + 1) * w + j + 1]! + 1 : Math.max(dp[(i + 1) * w + j]!, dp[i * w + j + 1]!);
    mid = [];
    let i = 0;
    let j = 0;
    while (i < midA.length || j < midB.length) {
      if (i < midA.length && j < midB.length && midA[i] === midB[j]) {
        mid.push({ t: " ", text: midA[i]! });
        i++;
        j++;
      } else if (j < midB.length && (i >= midA.length || dp[i * w + j + 1]! > dp[(i + 1) * w + j]!)) mid.push({ t: "+", text: midB[j++]! });
      else mid.push({ t: "-", text: midA[i++]! });
    }
  }
  // Keep at most three lines of shared context on each side.
  return [...ctx(a.slice(Math.max(0, head - 3), head)), ...mid, ...ctx(b.slice(b.length - tail, b.length - tail + 3))];
}

/** A unified diff (Codex's patch, `git diff`) as one file diff per file it names (`fallback` when it names none). */
export function parseUnifiedDiff(text: string, fallback = ""): FileDiff[] {
  type Acc = { path: string; lines: DiffLine[]; hunks: number; open: { oldStart: number; newStart: number; lines: DiffLine[] } | null };
  const files: Acc[] = [];
  const flush = (f: Acc | undefined) => {
    if (f?.open) f.lines.push(...numbered(f.open));
    if (f) f.open = null;
  };
  const open = (path: string): Acc => {
    flush(files.at(-1));
    const f: Acc = { path, lines: [], hunks: 0, open: null };
    files.push(f);
    return f;
  };
  const lines = splitLines(text);
  const hasHunks = lines.some((l) => l.startsWith("@@"));
  for (const line of lines) {
    const git = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (git) {
      open(git[2]!);
      continue;
    }
    if (/^(index |new file mode|deleted file mode|similarity index|rename (from|to) |--- )/.test(line)) continue;
    if (line.startsWith("+++ ")) {
      const named = line.slice(4).replace(/^b\//, "").trim();
      const cur = files.at(-1);
      if (cur && !cur.lines.length && !cur.open) {
        if (named !== "/dev/null") cur.path = named;
      } else open(named === "/dev/null" ? fallback : named);
      continue;
    }
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    const cur = files.at(-1) ?? open(fallback);
    if (h) {
      flush(cur);
      cur.open = { oldStart: Number(h[1]), newStart: Number(h[2]), lines: [] };
      cur.hunks++;
      continue;
    }
    if (!hasHunks) {
      // A new file's whole content (Codex's `add` change): every line added.
      cur.lines.push({ t: "+", text: line, new: cur.lines.length + 1 });
      continue;
    }
    if (!cur.open) continue;
    const t = line[0];
    if (t === "+" || t === "-" || t === " ") cur.open.lines.push({ t, text: line.slice(1) });
    else if (line === "") cur.open.lines.push({ t: " ", text: "" });
  }
  flush(files.at(-1));
  return files.filter((f) => f.lines.length).map((f) => counted(f.path, f.lines, Math.max(1, f.hunks)));
}

/**
 * The diff a change-making call shows, built from its own input: Claude Code's patch in the result
 * when there is one (it has line numbers), else `old_string`/`new_string` (each edit of a
 * MultiEdit), a Write's content as all added, Codex's per-file diffs, else a unified diff in the
 * output. Empty for a call that changed nothing it says.
 */
export function editDiff(step: Pick<ToolStep, "name" | "input" | "output" | "result" | "state">): FileDiff[] {
  const path = filePath(step.input);
  const patch = list(step.result?.structuredPatch).map(rec).filter((h): h is Rec => !!h);
  if (patch.length) {
    const lines = patch.flatMap((h) => numbered({ oldStart: num(h.oldStart), newStart: num(h.newStart), lines: list(h.lines).filter((l): l is string => typeof l === "string").map(prefixed) }));
    return [counted(str(step.result?.filePath) ?? path, lines, patch.length)];
  }
  if (typeof step.input.old_string === "string" && typeof step.input.new_string === "string") return [counted(path, lineDiff(step.input.old_string, step.input.new_string), 1)];
  const edits = list(step.input.edits).map(rec).filter((e): e is Rec => !!e && typeof e.old_string === "string" && typeof e.new_string === "string");
  if (edits.length) return [counted(path, edits.flatMap((e) => lineDiff(String(e.old_string), String(e.new_string))), edits.length)];
  const content = str(step.input.content) ?? str(step.input.new_source);
  if (content !== undefined) return [counted(path, splitLines(content).map((text, i) => ({ t: "+", text, new: i + 1 })), 1)];
  const changes = list(step.input.changes).map(rec).filter((c): c is Rec => !!c && typeof c.path === "string");
  if (changes.length) return changes.flatMap((c) => (typeof c.diff === "string" && c.diff ? parseUnifiedDiff(c.diff, String(c.path)).map((f) => ({ ...f, path: String(c.path) })) : [counted(String(c.path), [], 0)]));
  if (/^(\*\*\* Begin Patch)/.test(str(step.input.input) ?? "")) return parseApplyPatch(String(step.input.input));
  if (step.output && /^(@@ |diff --git |--- |\+\+\+ )/m.test(step.output)) return parseUnifiedDiff(step.output, path || str(step.input.paths) || "");
  return [];
}

const prefixed = (l: string): DiffLine => (l[0] === "+" || l[0] === "-" ? { t: l[0], text: l.slice(1) } : { t: " ", text: l.startsWith(" ") ? l.slice(1) : l });

/** Codex's `apply_patch` envelope (`*** Update File: a`, `*** Add File: b`, hunks after `@@`). */
export function parseApplyPatch(text: string): FileDiff[] {
  const out: FileDiff[] = [];
  let path = "";
  let lines: DiffLine[] = [];
  let hunks = 0;
  const flush = () => {
    if (path) out.push(counted(path, lines, Math.max(1, hunks)));
    lines = [];
    hunks = 0;
  };
  for (const line of splitLines(text)) {
    const head = /^\*\*\* (Update|Add|Delete) File: (.+)$/.exec(line);
    if (head) {
      flush();
      path = head[2]!.trim();
      continue;
    }
    if (line.startsWith("***")) continue;
    if (line.startsWith("@@")) { hunks++; continue; }
    if (path && (line[0] === "+" || line[0] === "-" || line[0] === " ")) lines.push(prefixed(line));
  }
  flush();
  return out;
}

// ------------------------------------------------------------------ counts and the summary line

export type TurnCounts = { read: number; changed: number; commands: number; searches: number; web: number; agents: number; tools: number };

/**
 * What a turn's steps did, by kind: files read and files changed (each file once), commands run,
 * searches, web calls, sub-agents, other tools. To-do updates and questions are not work to count.
 */
export function turnCounts(steps: DevStep[]): TurnCounts {
  const read = new Set<string>();
  const changed = new Set<string>();
  const c: TurnCounts = { read: 0, changed: 0, commands: 0, searches: 0, web: 0, agents: 0, tools: 0 };
  let unnamedRead = 0;
  let unnamedChange = 0;
  for (const s of steps) {
    if (s.kind !== "tool") continue;
    const kind = toolKind(s.name);
    if (kind === "read") {
      const p = filePath(s.input);
      if (p) read.add(p);
      else unnamedRead++;
    } else if (kind === "edit" || kind === "write") {
      if (s.state === "failed") continue;
      const files = editDiff(s).map((f) => f.path).filter(Boolean);
      const named = files.length ? files : [filePath(s.input) || str(s.input.paths) || ""].filter(Boolean);
      if (named.length) for (const p of named) changed.add(p);
      else unnamedChange++;
    } else if (kind === "bash") c.commands++;
    else if (kind === "search") c.searches++;
    else if (kind === "web") c.web++;
    else if (kind === "task") c.agents++;
    else if (kind === "mcp" || kind === "other") c.tools++;
  }
  c.read = read.size + unnamedRead;
  c.changed = changed.size + unnamedChange;
  return c;
}

/** The order the summary names the kinds in ("read 3 files, changed 2, ran 4 commands", docs/develop.md#what-the-other-apps-show). */
export const COUNT_ORDER: (keyof TurnCounts)[] = ["read", "changed", "commands", "searches", "web", "agents", "tools"];

/** How long a turn took: the runtime's own figure, else from its first to its last line. */
export function turnDuration(turn: Pick<DevTurn, "durationMs" | "startedAt" | "endedAt">, now?: number): number | undefined {
  if (turn.durationMs !== undefined) return turn.durationMs;
  if (turn.startedAt === undefined) return undefined;
  const end = now ?? turn.endedAt;
  return end !== undefined && end >= turn.startedAt ? end - turn.startedAt : undefined;
}

// ------------------------------------------------------------------ the fold

/** Steps a running turn shows below its fold. */
export const LIVE_TAIL = 3;

/**
 * How a turn is drawn folded: `work` behind the summary line, `answer` below it. An ended turn's
 * answer is its closing text (what it said after its last call); a running turn's is its last few
 * steps, and an approval still waiting is never folded away. A turn with nothing to fold has an
 * empty `work`.
 */
export function foldTurn(turn: Pick<DevTurn, "steps" | "end">, tail = LIVE_TAIL): { lead: DevStep[]; work: DevStep[]; answer: DevStep[] } {
  // A compaction at the turn's start stands before it, always visible.
  let start = 0;
  while (turn.steps[start]?.kind === "compact") start++;
  const lead = turn.steps.slice(0, start);
  const steps = turn.steps.slice(start);
  if (turn.end === "running") {
    const cut = Math.max(0, steps.length - tail);
    const waiting = steps.slice(0, cut).filter((s) => s.kind === "approval" && s.state === "waiting");
    return { lead, work: steps.slice(0, cut).filter((s) => !waiting.includes(s)), answer: [...waiting, ...steps.slice(cut)] };
  }
  let at = steps.length;
  while (at > 0 && steps[at - 1]!.kind === "text") at--;
  if (at === 0) return { lead, work: [], answer: steps };
  // A turn that did no work but think is not worth a fold of its own.
  const work = steps.slice(0, at);
  if (work.every((s) => s.kind === "text")) return { lead, work: [], answer: steps };
  return { lead, work, answer: steps.slice(at) };
}

// ------------------------------------------------------------------ to-do lists

export type TodoItem = { text: string; status: "pending" | "active" | "done" };

const todoStatus = (v: unknown): TodoItem["status"] => (v === "completed" ? "done" : v === "in_progress" || v === "inProgress" ? "active" : "pending");

/** The whole list a TodoWrite or a Codex plan carries; null for any other call, one of the Task tools' too. */
export function todoItems(step: Pick<ToolStep, "name" | "input">): TodoItem[] | null {
  if (toolKind(step.name) !== "todo") return null;
  const raw = Array.isArray(step.input.todos) ? step.input.todos : Array.isArray(step.input.plan) ? step.input.plan : null;
  return raw && raw.map(rec).filter((t): t is Rec => !!t).map((t) => ({ text: str(t.content) || str(t.step) || "", status: todoStatus(t.status) }));
}

/** The tasks of Claude Code's Task tools by their ids, as the calls read so far left them. */
type Tasks = ReadonlyMap<string, TodoItem>;

/**
 * The tasks after one more call of the Task tools (TaskCreate, TaskUpdate, TaskList), each of which
 * tells one thing: its id stands in the result, structured in the stream and in Claude Code's own
 * lines, as words in every other transcript. `wrote`: the call changed the list, not only read it.
 */
function withTaskCall(tasks: Tasks, step: ToolStep): { tasks: Tasks; wrote: boolean } | null {
  const name = step.name.toLowerCase();
  if (name === "taskcreate") {
    const id = str(rec(step.result?.task)?.id) ?? /^Task #(\S+) created/.exec(step.output)?.[1];
    return id ? { tasks: new Map([...tasks, [id, { text: str(step.input.subject) ?? "", status: "pending" }]]), wrote: true } : null;
  }
  if (name === "taskupdate") {
    const id = String(step.input.taskId);
    const known = tasks.get(id);
    if (!known || !step.output || step.output.startsWith("Task not found")) return null;
    const next = new Map(tasks);
    if (step.input.status === "deleted") next.delete(id);
    else next.set(id, { text: str(step.input.subject) ?? known.text, status: step.input.status === undefined ? known.status : todoStatus(step.input.status) });
    return { tasks: next, wrote: true };
  }
  if (name === "tasklist") {
    const read = [...step.output.matchAll(/^#(\S+) \[(\w+)\] (.*?)(?: \[blocked by [^\]]*\])?$/gm)];
    return read.length ? { tasks: new Map(read.map((m) => [m[1]!, { text: m[3]!, status: todoStatus(m[2]) }])), wrote: false } : null;
  }
  return null;
}

export type TodoLists = {
  /** Each turn that wrote its list, by the turn's id, with the list as that turn left it. */
  lists: ReadonlyMap<string, TodoItem[]>;
  tasks: Tasks;
};

/**
 * The to-do list each turn wrote (docs/develop.md#transcript). Claude Code's tasks outlive a turn, so
 * a later one may only change them: `before` is what the turns in front of these left. Once all of
 * them are done, what the next turn creates is a new list.
 */
export function readTodos(turns: DevTurn[], before: Tasks = new Map()): TodoLists {
  const lists = new Map<string, TodoItem[]>();
  let tasks = before;
  for (const turn of turns) {
    if ([...tasks.values()].every((t) => t.status === "done")) tasks = new Map();
    let own: TodoItem[] = [];
    for (const s of turn.steps) {
      if (s.kind !== "tool" || s.state === "failed") continue;
      const whole = todoItems(s);
      const next = whole ? null : withTaskCall(tasks, s);
      if (next) tasks = next.tasks;
      if (whole || next?.wrote) own = whole ?? [...tasks.values()];
    }
    if (own.length) lists.set(turn.id, own);
  }
  return { lists, tasks };
}

/** The session's newest to-do list. */
export const latestTodos = (turns: DevTurn[]): TodoItem[] | null => [...readTodos(turns).lists.values()].at(-1) ?? null;

/** What the pinned bar shows: done of all, and the item being worked on (else the next one). */
export function todoProgress(items: TodoItem[]): { done: number; total: number; current: TodoItem | null } {
  return { done: items.filter((t) => t.status === "done").length, total: items.length, current: items.find((t) => t.status === "active") ?? items.find((t) => t.status === "pending") ?? null };
}

// ------------------------------------------------------------------ waiting, changes

/** Approvals and questions the running turn waits on, oldest first. */
export function waitingFor(turn: DevTurn | null | undefined): Extract<DevStep, { kind: "approval" }>[] {
  return (turn?.steps ?? []).filter((s): s is Extract<DevStep, { kind: "approval" }> => s.kind === "approval" && s.state === "waiting");
}

/** The files a turn changed, each once with its `+/-` summed, in the order first changed. */
export function turnChanges(turn: Pick<DevTurn, "steps">): { path: string; added: number; removed: number }[] {
  const byPath = new Map<string, { path: string; added: number; removed: number }>();
  for (const s of turn.steps) {
    if (s.kind !== "tool" || s.state === "failed") continue;
    const kind = toolKind(s.name);
    if (kind !== "edit" && kind !== "write") continue;
    for (const f of editDiff(s)) {
      if (!f.path) continue;
      const cur = byPath.get(f.path) ?? { path: f.path, added: 0, removed: 0 };
      cur.added += f.added;
      cur.removed += f.removed;
      byPath.set(f.path, cur);
    }
  }
  return [...byPath.values()];
}

// ------------------------------------------------------------------ command output

/** A command's exit status as the output says it (Claude Code's `Exit code N` first line), else by its state. */
export function exitCode(step: Pick<ToolStep, "output" | "state" | "result">): number | null {
  const code = num(step.result?.exitCode) ?? num(step.result?.exit_code);
  if (code !== undefined) return code;
  const m = /^(?:Error: )?Exit code (\d+)/.exec(step.output);
  if (m) return Number(m[1]);
  return step.state === "completed" ? 0 : null;
}

/** The last `n` lines of an output, and how many came before them. */
export function lastLines(text: string, n: number): { hidden: number; lines: string[] } {
  const all = text.replace(/\n$/, "").split("\n");
  return all.length <= n ? { hidden: 0, lines: all } : { hidden: all.length - n, lines: all.slice(-n) };
}

/** A count a read or search call reports: lines read, files found, matches. */
export function resultCount(step: Pick<ToolStep, "name" | "output" | "result" | "state">): number | null {
  if (step.state !== "completed") return null;
  const r = step.result ?? {};
  const file = rec(r.file);
  const n = num(file?.numLines) ?? num(r.numFiles) ?? num(r.numMatches) ?? num(r.numLines);
  if (n !== undefined) return n;
  const kind = toolKind(step.name);
  if (kind === "search") {
    const found = /^Found (\d+)/.exec(step.output);
    if (found) return Number(found[1]);
  }
  const lines = step.output.split("\n").filter((l) => l.trim()).length;
  return kind === "read" || kind === "search" ? lines : null;
}
