import { isFields } from "../decode.ts";
import { OPERATOR_SHOT_QUALITY, OPERATOR_SHOT_WIDTH } from "./config.ts";
import { SCREEN_UNCHANGED } from "./evidence.ts";
import { readUsage } from "../gateway/forward.ts";
import type { GatewayLink } from "../gateway/types.ts";
import type { Usage } from "../runtimes/types.ts";
import type { Outcome } from "./queue.ts";
import { redact } from "./trace.ts";
import { parseCommands } from "./tools/computer.ts";
import { IRREVERSIBLE_RE, publishVerb, yesCovers } from "./tools/guard.ts";
import { Cancelled, type OperatorMessage, type OperatorModel, type OperatorOutcome, type OperatorReply, type OperatorReport, type TokenCounts, type Tool, type ToolCall, type ToolDecl } from "./types.ts";

/**
 * The Operator (docs/livedesk.md#the-operator): a plain request/response vision model that does one task the
 * voice model handed over, one step at a time. Each step: a sharp screenshot, the task and the last result go
 * to the model; its tool call (or up to `OPERATOR_BATCH_MAX` sure ones in a row) runs through the session's serial lane (`OperatorDeps.act`), so the evidence,
 * the settle, the repeat guard, the request's target, the click ladder and the trace all apply as they do to
 * the voice model's own calls; then the next step. It ends with `finish`, which the session checks against the
 * evidence ledger (a `done` with no change is refused once), or at a limit, or when it is stopped.
 *
 * Nothing here awaits on the session's event loop: the session starts `run` on a detached promise.
 */

/** Steps (tool actions) one run may take. */
export const OPERATOR_MAX_STEPS = 25;
/** No run goes on longer, a confirm's wait included. */
export const OPERATOR_WALL_MS = 5 * 60_000;
/** One model request gives up after this. */
export const OPERATOR_REQUEST_MS = 45_000;
/** Steps the gate refused with no yes between (docs/livedesk.md#irreversible-steps) before the run ends as needs_person. */
export const OPERATOR_GATE_REFUSALS = 3;
/** Actions in a row that changed nothing visible (or were not run) end the run: it is stuck. */
export const OPERATOR_STUCK_STEPS = 4;
/**
 * Calls of one answer run in a row (docs/livedesk.md#several-actions-in-one-step): the sure actions of one
 * picture (click a field, then type; two scrolls), each through the lane and the gate on its own, with one
 * new picture after the last. Measured on 2026-12-16 a step was 4.9 s, 1.1 s of it the action: each call
 * that needs no new look saves a model request.
 */
export const OPERATOR_BATCH_MAX = 4;
/** The tools whose calls may be followed by another of the same answer, and may follow one. */
const BATCHED = new Set(["computer", "ui_act"]);
/** A rate limit that names a wait up to this long is waited out once; a longer one ends the run. */
const RETRY_WAIT_MAX_MS = 20_000;
/** A tool's result as the model reads it is cut to this. */
const RESULT_CHARS = 1500;

/**
 * Words of an action that cannot be undone or leaves the machine (docs/livedesk.md#irreversible-steps). In a
 * task's wording any form counts ("post hello", "reposted"): it makes Enter and unnamed clicks suspect. A
 * click is gated only when the element's name IS such a verb, or starts with one (guard.ts `publishVerb`),
 * and the element is a button, a link or a menu item (the tool checks the role, guard.ts `GATE_ROLES`).
 * Whether a task's wording says something irreversible.
 */
export const irreversibleWords = (text: string): string | undefined => IRREVERSIBLE_RE.exec(text.normalize("NFKC"))?.[0];

/**
 * What a step does that the gate looks at: the irreversible thing it would do (or why it cannot tell), and
 * what it changes before that: `typed`, the texts of its type lines; `content`, any other change of the
 * content (keys, a `setValue`, `clear`). `byRole`: the gate holds only when the clicked element turns out to
 * be a control (`GATE_ROLES`); the tool looks (computer's `__gate`).
 */
type GateLook = { needs?: string; unnamed?: string; content: boolean; typed: string[]; byRole?: true };

/**
 * The gate's reading of one Operator call (docs/livedesk.md#irreversible-steps). `computer`: each click
 * line's quoted name (`publishVerb`), Enter (a key line, or a typed newline) when the task's wording is
 * irreversible, and the call's `irreversible` flag; a click with no name in such a task is refused until named
 * once content was typed in the run (`typedBefore`, or a type line before it in this call). Typed text or keys
 * before such a line in the same call are a change after any yes, so that call is refused too. `ui_act` press
 * or confirm in such a task needs the yes as well. Typing alone is never gated. Everything else passes.
 */
export function gateLook(call: ToolCall, task: string, typedBefore = false): GateLook {
  const taskWord = irreversibleWords(task);
  const out: GateLook = { content: false, typed: [] };
  if (call.name === "ui_act") {
    const action = call.args.action;
    if (action === "setValue") return { ...out, content: true };
    if ((action === "press" || action === "confirm") && taskWord) return { ...out, needs: `${action} in a task that says "${taskWord}"` };
    return out;
  }
  if (call.name !== "computer" || typeof call.args.commands !== "string") return out;
  const flagged = call.args.irreversible === true ? "this input (marked irreversible)" : undefined;
  for (const raw of call.args.commands.split("\n")) {
    const line = raw.trim();
    const click = clickOf(line);
    if (click) {
      const name = click.name;
      const verb = name ? publishVerb(name) : undefined;
      if (flagged) return { ...out, needs: flagged };
      if (verb) return { ...out, needs: `a click on ${JSON.stringify(name)}`, byRole: true };
      if (!name && taskWord && (typedBefore || out.typed.length || out.content)) return { ...out, unnamed: `a click with no name after text was typed in a task that says "${taskWord}"` };
      continue;
    }
    if (/^key\s/i.test(line)) {
      if (taskWord && ENTER_KEY.test(line)) return { ...out, needs: flagged ?? `Enter in a task that says "${taskWord}"` };
      out.content = true;
      continue;
    }
    if (/^clear\b/i.test(line)) {
      out.content = true;
      continue;
    }
    const type = /^(type|replace)\s+(.*)$/i.exec(line);
    if (type) {
      const text = typedOf(type[2]);
      if (type[1]?.toLowerCase() === "replace") out.content = true;
      if (taskWord && text.includes("\n")) return { ...out, typed: [...out.typed, text], needs: flagged ?? `a typed newline (Enter) in a task that says "${taskWord}"` };
      out.typed.push(text);
    }
  }
  return flagged ? { ...out, needs: flagged } : out;
}

/** A pointer line that clicks, with the name it gives. Read as the tool reads it (`click 470 175"Post"` has a name); a line the tool refuses is read loosely. */
function clickOf(line: string): { name?: string } | undefined {
  const click = /^(click|double|right)\s+\S+\s+\S+(?:\s+(.*))?$/i.exec(line);
  const parsed = parseCommands(line);
  const read = parsed.ok ? parsed.lines[0] : undefined;
  if (!click && read?.op !== "click" && read?.op !== "double" && read?.op !== "right") return undefined;
  const name = read && "name" in read ? read.name : nameOf(click?.[2]);
  return name ? { name } : {};
}

const ENTER_KEY = /^key\s(.*[\s+])?(enter|return|ret)(\s|$)/i;

/** One thing a call does that needs a yes: its line in the call, the name it clicks, and `key`, which only the very same step shares. */
export type GateAct = { line: number; name?: string; key: string };

/** Every such thing a call does, in order (`gateLook` stops at the first): one yes is good for one of them. */
export function gateActs(call: ToolCall, task: string): GateAct[] {
  const whole = JSON.stringify([call.name, call.args]);
  if (call.name !== "computer" || typeof call.args.commands !== "string") return gateLook(call, task).needs ? [{ line: 1, key: whole }] : [];
  const taskWord = irreversibleWords(task);
  const acts: GateAct[] = [];
  for (const [i, raw] of call.args.commands.split("\n").entries()) {
    const line = raw.trim();
    const name = clickOf(line)?.name;
    const type = /^(?:type|replace)\s+(.*)$/i.exec(line);
    const enters = taskWord !== undefined && (ENTER_KEY.test(line) || (type !== null && typedOf(type[1]).includes("\n")));
    if (enters || (name && publishVerb(name))) acts.push({ line: i + 1, ...(name ? { name } : {}), key: JSON.stringify([call.args.app, call.args.window, line]) });
  }
  return acts.length || call.args.irreversible !== true ? acts : [{ line: 1, key: whole }];
}

/**
 * Whether a step that had its yes did not do its act, so the same step again needs no new one: it failed before
 * or at the act's own line, or the screen showed nothing of it. A step cut off half way may have done it.
 */
function actFailed(s: OperatorStep, act: GateAct): boolean {
  if (s.outcome.kind === "failed" || s.notRun) return true;
  if (s.outcome.kind !== "ok" || !isFields(s.result)) return false;
  if (s.result.ok === false) return typeof s.result.line !== "number" || s.result.line <= act.line;
  return screenOf(s.result) === SCREEN_UNCHANGED;
}

/** Text as the gate compares it: compatibility forms, case, quotes and white space aside. */
const gateNorm = (t: string) =>
  t
    .normalize("NFKC")
    .toLowerCase()
    .replace(/["'“”‘’「」『』]/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** Typed text the person already heard: every piece of it is in the question they said yes to. */
const heard = (typed: string[], question: string) => typed.every((t) => !gateNorm(t) || gateNorm(question).includes(gateNorm(t)));

/** A field's text read back after typing (computer's `typed`). */
export type TypedBack = { wanted: string; got?: string; match: boolean };

/** The read-back of the last typing in a result, if it carries one. */
function typedOf_(result: unknown): TypedBack | undefined {
  if (!isFields(result) || !isFields(result.typed)) return undefined;
  const t = result.typed;
  if (typeof t.wanted !== "string" || typeof t.match !== "boolean") return undefined;
  return { wanted: t.wanted, match: t.match, ...(typeof t.got === "string" ? { got: t.got } : {}) };
}

/** The text a question quotes ("Post "…" on X now?"): the longest quoted part. */
function quotedIn(question: string): string | undefined {
  const parts = [...question.matchAll(/["“”「『]([^"“”」』]{2,})["“”」』]/g)].map((m) => m[1] ?? "");
  return parts.sort((a, b) => b.length - a.length)[0];
}

/** The text a task quotes, single quotes too ("type '正在全面评估'"): the longest quoted part. */
export const taskText = (task: string): string | undefined => quotedIn(task.replace(/'([^']{2,})'/g, "“$1”"));

/**
 * Why the field does not hold what the person said yes to, or undefined: the last read-back did not match what
 * was typed, or the text it read is not the text the question quoted. Unknown (no read-back) passes.
 */
export function readBackMismatch(last: TypedBack | undefined, question: string): string | undefined {
  if (!last) return undefined;
  if (!last.match) return `the field read back ${last.got === undefined ? "nothing readable" : JSON.stringify(last.got.slice(0, 200))}, not the text typed`;
  const quoted = quotedIn(question);
  const got = last.got ?? last.wanted;
  // A quote cut short with an ellipsis stands for the text it starts.
  const cutShort = quoted ? /(…|\.\.\.)$/.test(quoted.trim()) : false;
  const q = quoted ? gateNorm(quoted.trim().replace(/(…|\.\.\.)$/, "")) : "";
  if (quoted && (cutShort ? !gateNorm(got).startsWith(q) : q !== gateNorm(got))) return `the field holds ${JSON.stringify(got.slice(0, 200))}, not the text the person said yes to`;
  return undefined;
}

/** A type line's text as it is typed (a trailing newline kept: it is Enter). */
function typedOf(rest: string | undefined): string {
  try {
    const v: unknown = JSON.parse(rest?.trim() ?? "");
    return typeof v === "string" ? v : "";
  } catch {
    return "";
  }
}

/** A click line's name: its JSON string, else the rest of the line, quotes aside. */
function nameOf(rest: string | undefined): string | undefined {
  const t = rest?.trim();
  if (!t) return undefined;
  if (t.startsWith('"')) {
    try {
      const v: unknown = JSON.parse(t);
      if (typeof v === "string") return v.trim() || undefined;
    } catch {
      /* not one JSON string: the rest as it is */
    }
  }
  return t.replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").trim() || undefined;
}

/**
 * How a new `operate` task stands to the one running (docs/livedesk.md#one-run-per-intent): `same` (the same
 * words, or a part of the running task: nothing to do), `similar` (the same intent with more or corrected
 * words: a note for the running run), `different` (another task). The words compared are `taskTokens`: Latin
 * words and digits lowercased (a few filler words left out), each pair of neighbouring CJK characters (one
 * character alone says little; unrelated Chinese sentences share many). `similar` is a Jaccard overlap of the
 * two token sets (shared / all) of at least `SIMILAR_OVERLAP`, or the same quoted text (`taskText`) in other words.
 */
export type TaskRelation = "same" | "similar" | "different";
export const SIMILAR_OVERLAP = 0.5;
const FILLER = new Set(["the", "an", "to", "of", "and", "on", "in", "into", "at", "it", "then", "please", "for", "with", "this", "that"]);
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

export function taskTokens(text: string): string[] {
  const out: string[] = [];
  const flush = (part: string, cjk: boolean) => {
    if (!part) return;
    if (!cjk) {
      if (!FILLER.has(part)) out.push(part);
      return;
    }
    const chars = [...part];
    if (chars.length === 1) out.push(part);
    for (let i = 0; i + 1 < chars.length; i++) out.push(chars[i]! + chars[i + 1]!);
  };
  for (const m of text.normalize("NFKC").toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
    // A run may mix scripts ("skydive的替代品"): Latin parts are words, CJK parts bigrams.
    let part = "";
    let cjk = false;
    for (const ch of m[0]) {
      const c = CJK.test(ch);
      if (part && c !== cjk) {
        flush(part, cjk);
        part = "";
      }
      cjk = c;
      part += ch;
    }
    flush(part, cjk);
  }
  return out;
}

export function taskRelation(running: string, next: string): TaskRelation {
  const a = taskTokens(running);
  const b = taskTokens(next);
  const ja = a.join(" ");
  const jb = b.join(" ");
  if (!jb || ja === jb || ja.includes(jb)) return "same";
  const sa = new Set(a);
  const sb = new Set(b);
  let both = 0;
  for (const t of sb) if (sa.has(t)) both++;
  const union = sa.size + sb.size - both;
  if (union > 0 && both / union >= SIMILAR_OVERLAP) return "similar";
  // Other words around the same quoted text are the same intent (on 2026-12-16 the voice model restarted one
  // typing task five times in 7 s, each time worded a little differently).
  const qa = taskText(running);
  const qb = taskText(next);
  if (qa && qb && taskTokens(qa).join(" ") === taskTokens(qb).join(" ")) return "similar";
  return "different";
}

/** `finish(outcome, summary)`: the Operator's last call, handled by the run itself. */
export const FINISH_DECL: ToolDecl = {
  name: "finish",
  description: 'End the task: outcome done (with one sentence of what you did), failed (what is in the way, as the results said) or needs_person (a step only the person can do). Example: finish({"outcome":"done","summary":"Clicked LD-BRAVO twice."})',
  parameters: {
    type: "object",
    properties: {
      outcome: { type: "string", enum: ["done", "failed", "needs_person"] },
      summary: { type: "string", description: "One sentence for the person, in their language: it is said to them as it is." },
    },
    required: ["outcome", "summary"],
  },
};

/** What one step did, as the session ran it through the serial lane. */
export type OperatorStep = {
  outcome: Outcome;
  /** The answer as the model reads it (`screen` included when the evidence judged it). */
  result?: unknown;
  /** The screen changed after it, or the tool proved its effect (session.ts `isChange`). */
  changed: boolean;
  /** The step was not run (a skipped step, a refused repeat). */
  notRun?: boolean;
  /** From the tool's start to its end, the evidence's before-pictures and settle included. */
  toolMs: number;
  beforeMs?: number;
  settleMs?: number;
  /** The overlay's label of the step ("click LD-BRAVO"). */
  label?: string;
};

export type OperatorDeps = {
  model: OperatorModel;
  /** The Operator's tools (not `finish`), as the voice model's are built (tools/index.ts). */
  tools: Tool[];
  system: string;
  /** A sharp screenshot of the screen now (JPEG), or of the target window alone (`OperatorShot`); undefined when none could be had. */
  screenshot(signal: AbortSignal): Promise<Uint8Array | OperatorShot | undefined>;
  /** Runs one call through the session's serial lane; resolves however it went. */
  act(call: ToolCall, tool: Tool, signal: AbortSignal): Promise<OperatorStep>;
  /** Progress for the overlay. */
  status(phase: "started" | "step" | "done", text: string, extra?: { step?: number; outcome?: OperatorOutcome }): void;
  trace(type: string, fields?: Record<string, unknown>): void;
  now(): number;
  limits?: { steps?: number; wallMs?: number; requestMs?: number };
};

type Done = { call: ToolCall; assistant: OperatorMessage; result: string };

/**
 * The step's picture (docs/livedesk.md#windows-as-targets): `window`, the title of the target window it shows
 * alone (its grid is that window's); `inFront`, that window is in front on the screen.
 */
export type OperatorShot = { jpeg: Uint8Array; window?: string; inFront?: boolean; /** None of it shows on the screen: the app may not redraw it, so the picture may be older than the last steps. */ undrawn?: boolean; /** It was drawn in front by a brief front since the last picture (docs/livedesk.md#brief-front): current, though it is behind again. */ drawn?: boolean };

export class OperatorRun {
  private readonly ac = new AbortController();
  private stopWhy: string | undefined;
  private steps = 0;
  private readonly changed: string[] = [];
  /** The person's words added while it runs (`add`), not yet shown to the model; and all of them, for the gate. */
  private notes: string[] = [];
  private readonly added: string[] = [];
  readonly startedAt: number;
  /** The step running now, for the voice's claim check. */
  current: string | undefined;

  constructor(
    readonly task: string,
    readonly app: string | undefined,
    private readonly deps: OperatorDeps,
    /** The window the task is in (part of its title, `operate`'s `window`): made the target before the first step. */
    readonly window?: string,
    /** The run this one replaced, and what that one changed: the first step is told, so it does not redo them. */
    private readonly after?: { task: string; changed: string[] },
  ) {
    this.startedAt = deps.now();
  }

  get stepsDone(): number {
    return this.steps;
  }

  /** The steps after which the screen changed, so far (a replacing run is told them). */
  get changedSoFar(): string[] {
    return [...this.changed];
  }

  /** The person's added words (docs/livedesk.md#one-run-per-intent): shown to the model with its next step. */
  add(text: string): void {
    const t = text.trim().slice(0, 2000);
    if (!t || this.stopped) return;
    this.notes.push(t);
    this.added.push(t);
  }

  /** The task's wording as the gate reads it: the task and the person's added words. */
  private get gateTask(): string {
    return this.added.length ? `${this.task}\n${this.added.join("\n")}` : this.task;
  }

  /** The notes not shown yet, as words for the next step, and taken. */
  private takeNotes(): string {
    if (!this.notes.length) return "";
    const words = this.notes.map((n) => `The person added: ${JSON.stringify(n)}.`).join(" ");
    this.notes = [];
    return `${words} From this step on it is part of the task, and where it differs from the task it wins: do what it says now (the run goes on: do not start over or redo what already holds for the new words). `;
  }

  /** Stops the run now: the model request in flight and the step running are aborted. */
  stop(why: string): void {
    if (this.ac.signal.aborted) return;
    this.stopWhy = why;
    this.ac.abort(new Cancelled());
  }

  get stopped(): boolean {
    return this.ac.signal.aborted;
  }

  async run(): Promise<OperatorReport> {
    const d = this.deps;
    const maxSteps = d.limits?.steps ?? OPERATOR_MAX_STEPS;
    const wallMs = d.limits?.wallMs ?? OPERATOR_WALL_MS;
    const tools = new Map(d.tools.map((t) => [t.decl.name, t]));
    const decls = [...d.tools.map((t) => t.decl), FINISH_DECL];
    const history: Done[] = [];
    let last = this.after
      ? `This is the first step of this task. It replaced a stopped task ${JSON.stringify(this.after.task.slice(0, 300))}, which already did: ${this.after.changed.length ? this.after.changed.join("; ") : "nothing that changed the screen"}. Do not redo those steps: look at the screenshot, and do only what is still missing.`
      : "This is the first step: nothing was done yet.";
    let refusedDone = false;
    // The gate (docs/livedesk.md#irreversible-steps): the step a confirm of this run was answered yes after, and the last step that changed the content.
    let yesAt = -1;
    let yesQuestion = "";
    // A yes is good for one act: the step that used it up (`GateAct.key`), and whether that one failed, so that it alone may run again.
    let yesUsed: { key: string; failed: boolean } | undefined;
    let contentAt = -1;
    let gated = 0;
    // Content was typed in this run; the field's text as read back after the last typing.
    let typedAny = false;
    let lastTyped: TypedBack | undefined;
    let silent = 0;
    let stuck = 0;
    let error: string | undefined;
    // The answer whose calls are running, and whether the next of them runs without a new look (`batchStop`).
    let batch: { calls: ToolCall[]; next: number; reply: OperatorReply; assistant: OperatorMessage; lines: string[] } | undefined;
    let chain = false;
    d.trace("operator.start", { task: this.task.slice(0, 200), ...(this.app ? { app: this.app } : {}), ...(this.window ? { window: this.window.slice(0, 80) } : {}) });
    d.status("started", this.task);
    // A window named: the session makes it the target first (open_app with window), so the first picture is of it.
    const opener = this.window && this.app ? tools.get("open_app") : undefined;
    if (opener && this.app && this.window) {
      const s = await d.act({ id: "open", name: "open_app", args: { name: this.app, window: this.window } }, opener, this.ac.signal);
      const result = s.outcome.kind === "failed" ? { ok: false, error: s.outcome.error } : (s.result ?? { ok: true });
      d.trace("operator.open", { outcome: s.outcome.kind, toolMs: s.toolMs });
      last = `This is the first step. The session opened the task's window for you first (open_app ${JSON.stringify({ name: this.app, window: this.window })}): ${cut(JSON.stringify(result) ?? "{}")}`;
    }
    const end = (outcome: OperatorOutcome, summary: string, spoken = false): OperatorReport => {
      const report: OperatorReport = { outcome, summary, changed: [...this.changed], steps: this.steps, ms: d.now() - this.startedAt, ...(spoken ? { spoken: true } : {}) };
      this.current = undefined;
      d.trace("operator.end", { outcome, steps: this.steps, ms: report.ms, changed: this.changed.length, ...(error ? { error } : {}) });
      d.status("done", summary, { outcome });
      try {
        d.model.finish?.({ ok: outcome === "done", ...(outcome === "done" ? {} : { error: error ?? `${outcome}: ${summary}` }), startedAt: this.startedAt, durationMs: report.ms, steps: this.steps });
      } catch {
        /* the ledger row is the model's business; the report still goes */
      }
      return report;
    };
    const stoppedReport = () => end("stopped", `Stopped (${this.stopWhy ?? "stopped"}) after ${this.steps} step${this.steps === 1 ? "" : "s"}.`);
    for (;;) {
      if (this.stopped) return stoppedReport();
      if (this.steps >= maxSteps) return end("failed", `Stopped at the limit of ${maxSteps} steps without finishing.`);
      if (d.now() - this.startedAt >= wallMs) return end("failed", `Stopped after ${Math.round(wallMs / 1000)} s without finishing.`);
      // The rest of the last answer (docs/livedesk.md#several-actions-in-one-step): no new picture, no new request.
      const queued: typeof batch = chain && batch && batch.next < batch.calls.length ? batch : undefined;
      chain = false;
      let reply: OperatorReply;
      let assistant: OperatorMessage;
      let call: ToolCall | undefined;
      if (queued) {
        ({ reply, assistant } = queued);
        call = queued.calls[queued.next++];
      } else {
        const shot = await smallerShot(await d.screenshot(this.ac.signal).catch(() => undefined), d.trace);
        if (this.stopped) return stoppedReport();
        const noted = this.takeNotes();
        if (noted) d.trace("operator.note", { step: this.steps + 1 });
        const messages = this.messages(history, noted + last, shot, d.system);
        const t0 = d.now();
        try {
          reply = await this.ask(messages, decls);
        } catch (e) {
          if (this.stopped) return stoppedReport();
          error = e instanceof Error ? e.message : String(e);
          d.trace("operator.model.error", { error: error.slice(0, 300), ms: d.now() - t0 });
          return end("failed", `The Operator's model failed: ${error.slice(0, 200)}`);
        }
        if (this.stopped) return stoppedReport();
        d.trace("operator.model", { ms: reply.ms, calls: reply.calls.map((c) => c.name), ...(reply.usage ? { inputTokens: reply.usage.inputTokens, outputTokens: reply.usage.outputTokens, ...(reply.usage.cacheReadTokens ? { cacheReadTokens: reply.usage.cacheReadTokens } : {}) } : {}) });
        assistant = assistantMessage(reply);
        call = reply.calls[0];
        batch = { calls: reply.calls, next: 1, reply, assistant, lines: [] };
      }
      if (!call) {
        if (++silent > 2) return end("failed", "The Operator's model answered without an action three times.");
        history.push({ call: { id: "none", name: "", args: {} }, assistant, result: "" });
        last = "Your last answer called no tool. Call exactly one tool now.";
        continue;
      }
      silent = 0;
      const position = (batch?.next ?? 1) - 1;
      // The calls of the answer after this one, answered not run when this one ends the batch (`batchStop`).
      const rest = (why: string) => (batch?.calls.slice(batch.next) ?? []).map((c) => ({ call: c, assistant, result: JSON.stringify({ ok: false, error: why }) }));
      const extra = rest("not run: an earlier call of this answer was not run, did not take or ends the step; plan again on the new screenshot");
      // What the earlier calls of this answer did, ahead of what is said about this one.
      const earlier = (t: string) => (position && batch?.lines.length ? `Results of your earlier actions of this answer, in order:\n${batch.lines.join("\n")}\n${t}` : t);
      if (call.name === "finish" && this.notes.length) {
        // The person added words while this answer was being made: they are read before the run may end.
        history.push({ call, assistant, result: JSON.stringify({ ok: false, error: "not finished: the person added something meanwhile" }) }, ...extra);
        last = "finish was not taken: the person added something while you answered. Read it and go on, or finish again if it is already done.";
        continue;
      }
      if (call.name === "finish") {
        const outcome = call.args.outcome;
        const summary = typeof call.args.summary === "string" && call.args.summary.trim() ? call.args.summary.trim().slice(0, 400) : "";
        if (outcome !== "done" && outcome !== "failed" && outcome !== "needs_person") {
          history.push({ call, assistant, result: JSON.stringify({ ok: false, error: "outcome must be done, failed or needs_person" }) }, ...extra);
          last = "finish was not accepted: give outcome done, failed or needs_person.";
          continue;
        }
        if (outcome === "done" && !this.changed.length && !refusedDone) {
          refusedDone = true;
          const facts = `Refused by the session: no step of this run changed anything on the screen (${this.steps} step${this.steps === 1 ? "" : "s"} run, none with a visible change). Do the task now with the tools, or finish with failed or needs_person saying what is in the way. Content that was already there is not your work.`;
          d.trace("operator.finish.refused", { steps: this.steps });
          history.push({ call, assistant, result: JSON.stringify({ ok: false, error: facts }) }, ...extra);
          last = facts;
          continue;
        }
        return end(outcome, summary || (outcome === "done" ? "Done." : outcome === "failed" ? "It could not be done." : "The person has to do a step."), summary !== "");
      }
      const tool = tools.get(call.name);
      if (!tool) {
        history.push({ call, assistant, result: JSON.stringify({ ok: false, error: `there is no tool named ${call.name}` }) }, ...extra);
        last = `There is no tool named ${call.name}.`;
        continue;
      }
      // The model's own __gate is never taken: only the run sets it.
      if (call.name === "computer" && "__gate" in call.args) delete call.args.__gate;
      const look = gateLook(call, this.gateTask, typedAny);
      // Text typed in the same call before the irreversible line counts unless the question that got the yes quoted it.
      const changesFirst = look.content || (look.typed.length > 0 && !heard(look.typed, yesQuestion));
      // The field read back after the last typing: what it holds must be what the person said yes to.
      const misread = look.needs ? readBackMismatch(lastTyped, yesQuestion) : undefined;
      const acts = look.needs ? gateActs(call, this.gateTask) : [];
      const act = acts[0];
      const spent = yesUsed !== undefined && !(yesUsed.failed && yesUsed.key === act?.key);
      const uncovered = act !== undefined && !yesCovers(yesQuestion, act.name);
      const noYes = !!look.needs && (yesAt < 0 || yesAt <= contentAt || changesFirst || spent || uncovered);
      // Two such acts in one call: the yes there is covers one of them.
      const several = !!look.needs && !noYes && acts.length > 1;
      const refuse = (why: string) => {
        gated++;
        d.trace("operator.gate", { step: this.steps + 1, ...(look.needs ? { needs: look.needs.slice(0, 120) } : {}), ...(look.unnamed ? { unnamed: true } : {}), ...(misread ? { misread: true } : {}), ...(spent ? { spent: true } : {}), ...(uncovered ? { uncovered: true } : {}), ...(several ? { several: acts.length } : {}), yesAt, contentAt });
        history.push({ call, assistant, result: JSON.stringify({ ok: false, code: "NEEDS_YES", error: why }) }, ...extra);
        last = earlier(why);
        return gated >= OPERATOR_GATE_REFUSALS ? end("needs_person", `Stopped: the step "${stepLabel(call)}" needs the person's yes first, and the Operator did not ask for it.`) : undefined;
      };
      const needYesWhy =
        changesFirst && yesAt > contentAt
          ? `Not run: ${look.needs} would act right after text typed in the same call. Type first, then call confirm quoting the exact text and the target, then do the click (or Enter) alone, only on yes.`
          : `Not run: ${look.needs} cannot be undone or leaves this machine, and ${yesAt < 0 ? "no confirm of this task was answered yes" : yesAt <= contentAt ? "the text changed after the person's yes" : spent ? "the person's yes was for one step and is used up" : `the person's yes was to another question (${JSON.stringify(yesQuestion.slice(0, 120))})`}. Call confirm now with one short question that quotes the exact text and names the target${uncovered && act?.name ? ` and the button ${JSON.stringify(act.name)}` : ""} (for example "Post "…" on X now?" or "Delete this post on X?"), then do it only on yes.`;
      if (look.unnamed || misread || several || (noYes && !look.byRole)) {
        // Nothing is run: the model is told what the session wants first.
        const r = refuse(
          look.unnamed ? `Not run: ${look.unnamed}. Name what you click, as the screen shows it (click x y "name"), so the session can tell whether it posts, sends or deletes.` : misread ? `Not run: ${look.needs}, but ${misread}. Fix the text first (replace "the exact text"), check that the result's typed.match is true, ask confirm again quoting it, and only then do it.` : several ? `Not run: this call does ${acts.length} things that need the person's yes, and one yes is for one of them. Do the one they said yes to alone, then ask confirm for the next.` : needYesWhy,
        );
        if (r) return r;
        continue;
      }
      // A click named like the act: the tool looks at what it lands on, and holds it only when that is a control.
      const sent: ToolCall = noYes && look.byRole ? { ...call, args: { ...call.args, __gate: needYesWhy } } : call;
      this.steps++;
      this.current = stepLabel(call);
      d.status("step", this.current, { step: this.steps });
      const s = await d.act(sent, tool, this.ac.signal);
      if (this.stopped) return stoppedReport();
      if (isFields(s.result) && s.result.code === "NEEDS_YES") {
        this.steps--;
        const r = refuse(typeof s.result.error === "string" ? s.result.error : needYesWhy);
        if (r) return r;
        continue;
      }
      d.trace("operator.step", {
        n: this.steps,
        name: call.name,
        modelMs: reply.ms,
        ...(position ? { batched: position + 1 } : {}),
        toolMs: s.toolMs,
        ...(s.beforeMs !== undefined ? { beforeMs: s.beforeMs } : {}),
        ...(s.settleMs !== undefined ? { settleMs: s.settleMs } : {}),
        outcome: s.outcome.kind,
        ...(screenOf(s.result) ? { screen: screenOf(s.result) } : {}),
        ...(s.changed ? { changed: true } : {}),
      });
      if (act && !noYes) yesUsed = { key: act.key, failed: actFailed(s, act) };
      if (s.outcome.kind === "cancelled") {
        // Cut off by an interrupt the run itself was not stopped by (a pause dropped it): told, and planned again.
        history.push({ call, assistant, result: JSON.stringify({ cancelled: true }) }, ...extra);
        last = earlier("Your last action was cut off before it finished: look at the new screenshot and go on.");
        continue;
      }
      const result = s.outcome.kind === "failed" ? { ok: false, error: s.outcome.error } : (s.result ?? { ok: true });
      // No input on this machine (the helper's Accessibility grant is missing): no step can do anything, so the
      // report names the cause and where to grant it (2026-12-17: the run went on and ended "changed nothing").
      if (isFields(result) && result.code === "NO_PERMISSION" && call.name === "computer" && typeof result.error === "string") return end("failed", `Could not act: ${result.error.replace(/^nothing was sent: /, "").replace(/\. Tell the person exactly this.*$/, "")}.`);
      if (call.name === "confirm" && s.outcome.kind === "ok" && isFields(result) && result.timedOut === true) {
        // Nobody answered: nothing more is done on a guess.
        const q = typeof call.args.question === "string" ? call.args.question : "the question";
        return end("needs_person", `No answer to "${q.slice(0, 160)}", so it was not done.`);
      }
      if (call.name === "confirm") {
        if (s.outcome.kind === "ok" && isFields(result) && result.allowed === true) {
          yesAt = this.steps;
          yesQuestion = typeof call.args.question === "string" ? call.args.question : "";
          yesUsed = undefined;
          gated = 0;
        }
      } else if (s.outcome.kind === "ok" && !s.notRun && (look.content || (look.typed.length > 0 && !(yesAt > contentAt && heard(look.typed, yesQuestion))))) contentAt = this.steps;
      if (look.typed.length || look.content) typedAny = true;
      const tb = typedOf_(result);
      if (tb) lastTyped = tb;
      if (s.changed) {
        this.changed.push(this.current);
        stuck = 0;
      } else if ((tool.effect === "screen" && !(isFields(result) && result.queued === true)) || s.notRun) stuck++;
      const text = cut(JSON.stringify(result) ?? "{}");
      // The next call of the same answer runs now, without a new picture, unless this one ends the batch.
      const next = batch?.calls[batch.next];
      const why: string | undefined = next ? batchStop({ done: call, tool, step: s, next, nextTool: tools.get(next.name), position, task: this.gateTask, typedBefore: typedAny, result, noted: this.notes.length > 0 }) : undefined;
      chain = next !== undefined && why === undefined;
      history.push({ call, assistant, result: text }, ...(why ? rest(why) : []));
      const lines = batch?.lines ?? [];
      lines.push(`Result of ${this.current}: ${text}`);
      last = lines.length > 1 ? `Results of your ${lines.length} actions, in order:\n${lines.join("\n")}` : lines[0]!;
      if (why) last += `\nThe rest of your answer was not run (${why.replace(/^not run: /, "")}).`;
      if (stuck >= OPERATOR_STUCK_STEPS) return end("failed", `Stopped: ${OPERATOR_STUCK_STEPS} actions in a row changed nothing visible on the screen (the last: ${this.current}).`);
    }
  }

  /** One model request, with the run's signal and a timeout; a rate limit that names a short wait is waited out once. */
  private async ask(messages: OperatorMessage[], tools: ToolDecl[]): Promise<OperatorReply> {
    const requestMs = this.deps.limits?.requestMs ?? OPERATOR_REQUEST_MS;
    for (let attempt = 0; ; attempt++) {
      const signal = AbortSignal.any([this.ac.signal, AbortSignal.timeout(requestMs)]);
      try {
        return await this.deps.model.step({ messages, tools, signal });
      } catch (e) {
        if (this.stopped) throw new Cancelled();
        const wait = e instanceof OperatorModelError ? e.retryAfterMs : undefined;
        if (attempt === 0 && wait !== undefined && wait <= RETRY_WAIT_MAX_MS) {
          this.deps.trace("operator.model.wait", { ms: wait });
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, wait);
            this.ac.signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
          });
          if (this.stopped) throw new Cancelled();
          continue;
        }
        if (signal.aborted && !this.stopped) throw new Error(`no answer within ${Math.round(requestMs / 1000)} s`);
        throw e;
      }
    }
  }

  /**
   * The conversation for one request: the task, every earlier step as the model's call and its result, then a
   * user turn with the last result and the screenshot now. Only the newest screenshot is sent: earlier ones are
   * the past, and each costs a thousand tokens or more.
   */
  private messages(history: Done[], last: string, picture: Uint8Array | OperatorShot | undefined, system: string): OperatorMessage[] {
    const shot = picture instanceof Uint8Array ? picture : picture?.jpeg;
    const window = picture instanceof Uint8Array ? undefined : picture?.window;
    const out: OperatorMessage[] = [
      { role: "system", content: system },
      { role: "user", content: `Task: ${this.task}${this.app ? `\nApp: ${this.app}` : ""}${this.added.length ? `\nThe person's later words for this task, in order (where they differ from the task, they win: do what they say now, not what the task first said): ${this.added.map((a) => JSON.stringify(a)).join("; ")}` : ""}` },
    ];
    const answered = new Set<OperatorMessage>();
    for (const h of history) {
      if (!answered.has(h.assistant)) {
        answered.add(h.assistant);
        out.push(h.assistant);
      }
      if (h.call.name) out.push({ role: "tool", tool_call_id: h.call.id, content: h.result });
      else out.push({ role: "user", content: "Call exactly one tool." });
    }
    const seen = window
      ? `The window now: ${JSON.stringify(window.slice(0, 80))}${picture instanceof Uint8Array || picture?.inFront ? "" : " (not in front)"}, a picture of that window alone; its 0 to 1000 grid is the window's.${picture instanceof Uint8Array || !picture?.undrawn ? "" : " None of it shows on the screen, and a browser does not draw such a window: this picture may be older than your last steps, so trust what the results say changed (the window's tree), not the picture."}${picture instanceof Uint8Array || !picture?.drawn ? "" : " It was brought forward briefly in the last step, so this picture shows it as it is now."}`
      : "The screen now (sharp screenshot, 0 to 1000 grid):";
    const words = `Step ${this.steps + 1}. ${last}\n${shot ? seen : "No screenshot could be taken this step."}`;
    out.push({ role: "user", content: shot ? [{ type: "text", text: words }, { type: "image_url", image_url: { url: `data:image/jpeg;base64,${Buffer.from(shot).toString("base64")}` } }] : words });
    return out;
  }
}

/**
 * The step's picture as it goes to the model (docs/livedesk.md#the-operators-budget): re-encoded at
 * `OPERATOR_SHOT_QUALITY` and at most `OPERATOR_SHOT_WIDTH` wide, off the JavaScript thread. The model bills
 * every picture the same, so this only cuts the upload. Bytes that are no picture, or come out no smaller, go
 * as they are.
 */
export async function smallerShot<S extends Uint8Array | OperatorShot | undefined>(shot: S, trace?: OperatorDeps["trace"]): Promise<S> {
  const jpeg = shot instanceof Uint8Array ? shot : shot?.jpeg;
  if (!jpeg) return shot;
  const t0 = performance.now();
  try {
    let img = new Bun.Image(jpeg.slice());
    const m = await img.metadata();
    if (m.width > OPERATOR_SHOT_WIDTH) img = img.resize(OPERATOR_SHOT_WIDTH, Math.max(1, Math.round((m.height * OPERATOR_SHOT_WIDTH) / m.width)), { fit: "fill" });
    const out = await img.jpeg({ quality: OPERATOR_SHOT_QUALITY }).bytes();
    if (out.byteLength >= jpeg.byteLength) return shot;
    trace?.("operator.picture", { from: jpeg.byteLength, bytes: out.byteLength, ms: Math.round(performance.now() - t0) });
    return (shot instanceof Uint8Array ? out : { ...shot, jpeg: out }) as S;
  } catch {
    return shot;
  }
}

/**
 * Why the next call of an answer does not run right after `done` (docs/livedesk.md#several-actions-in-one-step),
 * or undefined when it does: at most `OPERATOR_BATCH_MAX` an answer; `done` went through and, acting on the
 * screen, changed it visibly; a field `done` typed into reads back what was typed (docs/livedesk.md#typing-text);
 * no words of the person's wait unread; both are actions (`BATCHED`), not a question, a look or the end; and the
 * next is nothing the gate looks at (docs/livedesk.md#irreversible-steps), which always goes alone on a fresh
 * picture. A next call that does run still meets the gate on its own, as any step.
 */
export function batchStop(o: {
  done: ToolCall;
  tool: Tool;
  step: OperatorStep;
  next: ToolCall;
  nextTool: Tool | undefined;
  position: number;
  task: string;
  /** Content was typed in the run before (the gate's `typedBefore`). */
  typedBefore?: boolean;
  /** `done`'s result as the model reads it: a read-back that did not match stops the rest. */
  result?: unknown;
  /** The person added words meanwhile (`OperatorRun.add`): the next call is planned again with them. */
  noted?: boolean;
}): string | undefined {
  if (o.position + 1 >= OPERATOR_BATCH_MAX) return `not run: at most ${OPERATOR_BATCH_MAX} actions in one answer`;
  if (o.step.outcome.kind !== "ok" || o.step.notRun) return `not run: the action before it (${stepLabel(o.done)}) did not go through`;
  const typed = typedOf_(o.result);
  if (typed && !typed.match) return `not run: the field does not hold the text typed by ${stepLabel(o.done)} (typed.match is false): fix it with replace first`;
  if (o.noted) return "not run: the person added something meanwhile; plan again with it";
  if (o.tool.effect === "screen" && !o.step.changed) return `not run: the action before it (${stepLabel(o.done)}) changed nothing visible`;
  if (!BATCHED.has(o.done.name)) return `not run: after ${o.done.name}, read its result first`;
  if (!BATCHED.has(o.next.name) || !o.nextTool) return `not run: ${o.next.name} goes in an answer of its own, after you saw the results`;
  const look = gateLook(o.next, o.task, o.typedBefore);
  if (look.needs || look.unnamed) return "not run: a step that posts, sends or deletes, or a click with no name in such a task, goes alone, on a fresh screenshot";
  return undefined;
}

/** The model's answer as it goes back into the conversation: its words and its calls, ids and all (Gemini's thought signatures ride along in `raw`). */
function assistantMessage(reply: OperatorReply & { raw?: OperatorMessage }): OperatorMessage {
  if (reply.raw) return reply.raw;
  return {
    role: "assistant",
    content: reply.text ?? null,
    ...(reply.calls.length ? { tool_calls: reply.calls.map((c) => ({ id: c.id, type: "function" as const, function: { name: c.name, arguments: JSON.stringify(c.args) } })) } : {}),
  };
}

/** A step in a few words, typed text as its length (trace.ts `redact`). */
export function stepLabel(call: ToolCall): string {
  const a = redact(call.args);
  if (call.name === "computer" && isFields(a) && typeof a.commands === "string") return `computer ${a.commands.replace(/\s*\n\s*/g, "; ").slice(0, 120)}`;
  const args = JSON.stringify(a) ?? "";
  return `${call.name}${args && args !== "{}" ? ` ${args.slice(0, 120)}` : ""}`;
}

function screenOf(result: unknown): string | undefined {
  return isFields(result) && typeof result.screen === "string" ? result.screen : undefined;
}

const cut = (s: string) => (s.length > RESULT_CHARS ? `${s.slice(0, RESULT_CHARS)}…` : s);

/** A model request that failed, with the wait a rate limit named (`retry-after`). */
export class OperatorModelError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs?: number,
    /** The answer's HTTP status, when there was an answer. */
    readonly status?: number,
  ) {
    super(message);
  }
}

// ───────────── the model through the built-in gateway ─────────────

/**
 * An Operator model of the built-in model gateway (docs/model-gateway.md#routes): OpenAI Chat Completions on
 * the provider's `openai` base, forwarded as it is, with a token issued for the run, so the gateway's trace of
 * that token holds what answered, the tokens and the cost of all the run's requests. Any gateway model with
 * vision and function calling on an OpenAI-style base works: nothing here is one vendor's.
 */
export function gatewayOperatorModel(o: {
  link: Pick<GatewayLink, "base" | "issue" | "trace">;
  model: string;
  fetch?: typeof fetch;
  /** OpenAI's `reasoning_effort` (Gemini maps it to its thinking levels); absent = the model's default. */
  effort?: string;
  /** The run's ledger row (api.ts `operatorLedgerRow`), with the gateway's figures. */
  record?: (row: OperatorRow) => void;
}): OperatorModel {
  const doFetch = o.fetch ?? fetch;
  const grant = o.link.issue();
  let promptChars = 0;
  let outputChars = 0;
  return {
    model: o.model,
    async step({ messages, tools, signal }) {
      const body = JSON.stringify({
        model: o.model,
        messages,
        tools: tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } })),
        tool_choice: "required",
        ...(o.effort ? { reasoning_effort: o.effort } : {}),
      });
      promptChars += body.length;
      const t0 = performance.now();
      const res = await postGatewayChat({ link: o.link, token: grant.token, fetch: doFetch }, body, signal);
      const text = await res.text();
      const ms = Math.round(performance.now() - t0);
      if (!res.ok) throw chatFailure(res, text);
      outputChars += text.length;
      return { ...parseChat(text), ms };
    },
    finish(run) {
      const t = o.link.trace(grant.run);
      o.record?.({
        model: t?.served ?? o.model,
        ok: run.ok,
        ...(run.error ? { error: run.error } : {}),
        startedAt: run.startedAt,
        durationMs: run.durationMs,
        promptChars,
        outputChars,
        ...(t?.usage ? { usage: t.usage } : {}),
        ...(t?.costUsd !== undefined ? { costUsd: t.costUsd } : {}),
        ...(t?.priceBasis ? { priceBasis: t.priceBasis } : {}),
      });
    },
  };
}

/**
 * One chat/completions request through the built-in model gateway (the Operator's, and the cascade's in
 * cascade.ts): the provider's `openai` base behind the gateway, with a token the gateway issued.
 */
export async function postGatewayChat(o: { link: Pick<GatewayLink, "base">; token: string; fetch?: typeof fetch }, body: string, signal: AbortSignal): Promise<Response> {
  const base = o.link.base();
  if (!base) throw new Error("the built-in model gateway is off or does not listen on loopback");
  return (o.fetch ?? fetch)(`${base}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${o.token}` }, body, signal });
}

/** A chat request's failed answer as an error, with the wait a rate limit named (`retry-after`, else 5 s for 429 and 2 s for 503). */
export function chatFailure(res: Response, text: string): OperatorModelError {
  const wait = Number(res.headers.get("retry-after"));
  return new OperatorModelError(`API ${res.status}: ${errorText(text)}`, Number.isFinite(wait) && wait > 0 ? wait * 1000 : res.status === 429 ? 5000 : res.status === 503 ? 2000 : undefined, res.status);
}

/** One Operator run's ledger row: the gateway's figures for all its requests. */
export type OperatorRow = {
  model: string;
  ok: boolean;
  error?: string;
  startedAt: number;
  durationMs: number;
  promptChars: number;
  outputChars: number;
  usage?: NonNullable<ReturnType<GatewayLink["trace"]>>["usage"];
  costUsd?: number;
  priceBasis?: NonNullable<ReturnType<GatewayLink["trace"]>>["priceBasis"];
};

function errorText(text: string): string {
  try {
    const v: unknown = JSON.parse(text);
    const first = Array.isArray(v) ? v[0] : v;
    if (isFields(first) && isFields(first.error) && typeof first.error.message === "string") return first.error.message.slice(0, 300);
  } catch {
    /* not JSON */
  }
  return text.slice(0, 300);
}

/** A chat answer's counts, the cache's only when it was used. */
export const tokensOf = (u: Usage): TokenCounts => ({ inputTokens: u.inputTokens, outputTokens: u.outputTokens, ...(u.cacheReadTokens ? { cacheReadTokens: u.cacheReadTokens } : {}) });

/**
 * An OpenAI Chat Completions answer: the first choice's words and tool calls. The assistant message is kept as
 * it came (`raw`) to go back into the conversation: Gemini puts each call's thought signature in fields of its
 * own (`extra_content`), and refuses a later request whose function calls lack them.
 */
export function parseChat(text: string): OperatorReply & { raw: OperatorMessage } {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new Error(`the model's answer is not JSON: ${text.slice(0, 200)}`);
  }
  const choice = isFields(v) && Array.isArray(v.choices) ? v.choices[0] : undefined;
  const msg = isFields(choice) ? choice.message : undefined;
  if (!isFields(msg)) throw new Error(`the model's answer has no message: ${text.slice(0, 200)}`);
  const calls: ToolCall[] = [];
  const rawCalls: { id: string; type: "function"; function: { name: string; arguments: string } }[] = [];
  const list = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  for (const [i, c] of list.entries()) {
    if (!isFields(c) || !isFields(c.function) || typeof c.function.name !== "string") continue;
    const id = typeof c.id === "string" && c.id ? c.id : `call${i + 1}`;
    const argText = typeof c.function.arguments === "string" ? c.function.arguments : JSON.stringify(c.function.arguments ?? {});
    let args: Record<string, unknown> = {};
    try {
      const a: unknown = JSON.parse(argText || "{}");
      if (isFields(a)) args = a;
    } catch {
      /* arguments that do not parse: an empty call, which the tool answers with what is missing */
    }
    calls.push({ id, name: c.function.name, args });
    rawCalls.push({ ...c, id, type: "function", function: { ...c.function, name: c.function.name, arguments: argText } });
  }
  const words = typeof msg.content === "string" && msg.content.trim() ? msg.content : undefined;
  const usage = isFields(v) ? readUsage(v.usage) : undefined;
  return {
    calls,
    ...(words ? { text: words } : {}),
    ...(usage ? { usage: tokensOf(usage) } : {}),
    ms: 0,
    raw: { ...msg, role: "assistant", content: words ?? null, ...(rawCalls.length ? { tool_calls: rawCalls } : {}) },
  };
}
