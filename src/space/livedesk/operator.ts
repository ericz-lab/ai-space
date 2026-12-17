import { isFields } from "../decode.ts";
import { OPERATOR_SHOT_QUALITY, OPERATOR_SHOT_WIDTH } from "./config.ts";
import type { GatewayLink } from "../gateway/types.ts";
import type { Outcome } from "./queue.ts";
import { redact } from "./trace.ts";
import { Cancelled, type OperatorMessage, type OperatorModel, type OperatorOutcome, type OperatorReply, type OperatorReport, type Tool, type ToolCall, type ToolDecl } from "./types.ts";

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
/** Steps the gate refused (docs/livedesk.md#irreversible-steps) before the run ends as needs_person. */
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
 * Words of an action that cannot be undone or leaves the machine (docs/livedesk.md#irreversible-steps): a
 * click whose declared name holds one of them, Enter in a task whose wording does, or a call flagged
 * `irreversible`, runs only after a `confirm` of the run was answered yes since the text was last typed.
 * English as whole words, Chinese as parts of the name. Small and plain on purpose: it is a best-effort gate.
 */
const IRREVERSIBLE_EN = ["post", "repost", "publish", "send", "submit", "delete", "remove", "discard", "erase", "pay", "purchase", "buy", "checkout", "order", "transfer", "tweet", "reply", "share", "confirm", "unsubscribe", "deactivate"];
const IRREVERSIBLE_ZH = ["发布", "发送", "发帖", "发表", "推文", "删除", "移除", "丢弃", "提交", "支付", "付款", "购买", "下单", "转账", "回复", "分享", "确认"];
const IRREVERSIBLE_RE = new RegExp(`\\b(${IRREVERSIBLE_EN.join("|")})(ed|s|ing)?\\b|${IRREVERSIBLE_ZH.join("|")}`, "i");
/** Whether a name or a task's wording says something irreversible. */
export const irreversibleWords = (text: string): string | undefined => IRREVERSIBLE_RE.exec(text.normalize("NFKC"))?.[0];

/**
 * What a step does that the gate looks at: the irreversible thing it would do (or why it cannot tell), and
 * what it changes before that: `typed`, the texts of its type lines; `content`, any other change of the
 * content (keys, a `setValue`).
 */
type GateLook = { needs?: string; unnamed?: string; content: boolean; typed: string[] };

/**
 * The gate's reading of one Operator call (docs/livedesk.md#irreversible-steps). `computer`: each click
 * line's quoted name, Enter (a key line, or a typed newline) when the task's wording is irreversible, and the
 * call's `irreversible` flag; a click with no name in such a task cannot be judged and is refused until named.
 * Typed text or keys before such a line in the same call are a change after any yes, so that call is refused
 * too. `ui_act` press or confirm in such a task needs the yes as well. Everything else passes.
 */
export function gateLook(call: ToolCall, task: string): GateLook {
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
    const click = /^(click|double|right)\s+\S+\s+\S+(?:\s+(.*))?$/i.exec(line);
    if (click) {
      const name = nameOf(click[2]);
      const word = name ? irreversibleWords(name) : undefined;
      if (word) return { ...out, needs: flagged ?? `a click on ${JSON.stringify(name)}` };
      if (!name && taskWord) return { ...out, unnamed: `a click with no name in a task that says "${taskWord}"` };
      continue;
    }
    const key = /^key\s+(.*)$/i.exec(line);
    if (key) {
      if (taskWord && /(^|[\s+])(enter|return|ret)(\s|$)/i.test(key[1] ?? "")) return { ...out, needs: flagged ?? `Enter in a task that says "${taskWord}"` };
      out.content = true;
      continue;
    }
    const type = /^type\s+(.*)$/i.exec(line);
    if (type) {
      const text = typedOf(type[1]);
      if (taskWord && text.includes("\n")) return { ...out, typed: [...out.typed, text], needs: flagged ?? `a typed newline (Enter) in a task that says "${taskWord}"` };
      out.typed.push(text);
    }
  }
  return flagged ? { ...out, needs: flagged } : out;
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

/** `finish(outcome, summary)`: the Operator's last call, handled by the run itself. */
export const FINISH_DECL: ToolDecl = {
  name: "finish",
  description: 'End the task: outcome done (with one sentence of what you did), failed (what is in the way, as the results said) or needs_person (a step only the person can do). Example: finish({"outcome":"done","summary":"Clicked LD-BRAVO twice."})',
  parameters: {
    type: "object",
    properties: {
      outcome: { type: "string", enum: ["done", "failed", "needs_person"] },
      summary: { type: "string", description: "One sentence for the person." },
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
  readonly startedAt: number;
  /** The step running now, for the voice's claim check. */
  current: string | undefined;

  constructor(
    readonly task: string,
    readonly app: string | undefined,
    private readonly deps: OperatorDeps,
    /** The window the task is in (part of its title, `operate`'s `window`): made the target before the first step. */
    readonly window?: string,
  ) {
    this.startedAt = deps.now();
  }

  get stepsDone(): number {
    return this.steps;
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
    let last = "This is the first step: nothing was done yet.";
    let refusedDone = false;
    // The gate (docs/livedesk.md#irreversible-steps): the step a confirm of this run was answered yes after, and the last step that changed the content.
    let yesAt = -1;
    let yesQuestion = "";
    let contentAt = -1;
    let gated = 0;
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
    const end = (outcome: OperatorOutcome, summary: string): OperatorReport => {
      const report: OperatorReport = { outcome, summary, changed: [...this.changed], steps: this.steps, ms: d.now() - this.startedAt };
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
        const messages = this.messages(history, last, shot, d.system);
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
        d.trace("operator.model", { ms: reply.ms, calls: reply.calls.map((c) => c.name), ...(reply.usage ? { inputTokens: reply.usage.inputTokens, outputTokens: reply.usage.outputTokens } : {}) });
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
        return end(outcome, summary || (outcome === "done" ? "Done." : outcome === "failed" ? "It could not be done." : "The person has to do a step."));
      }
      const tool = tools.get(call.name);
      if (!tool) {
        history.push({ call, assistant, result: JSON.stringify({ ok: false, error: `there is no tool named ${call.name}` }) }, ...extra);
        last = `There is no tool named ${call.name}.`;
        continue;
      }
      const look = gateLook(call, this.task);
      // Text typed in the same call before the irreversible line counts unless the question that got the yes quoted it.
      const changesFirst = look.content || (look.typed.length > 0 && !heard(look.typed, yesQuestion));
      if (look.unnamed || (look.needs && (yesAt < 0 || yesAt <= contentAt || changesFirst))) {
        // Nothing is run: the model is told what the session wants first.
        gated++;
        const why = look.unnamed
          ? `Not run: ${look.unnamed}. Name what you click, as the screen shows it (click x y "name"), so the session can tell whether it posts, sends or deletes.`
          : changesFirst && yesAt > contentAt
            ? `Not run: ${look.needs} would act right after text typed in the same call. Type first, then call confirm quoting the exact text and the target, then do the click (or Enter) alone, only on yes.`
            : `Not run: ${look.needs} cannot be undone or leaves this machine, and ${yesAt < 0 ? "no confirm of this task was answered yes" : "the text changed after the person's yes"}. Call confirm now with one short question that quotes the exact text and names the target (for example "Post "…" on X now?" or "Delete this post on X?"), then do it only on yes.`;
        d.trace("operator.gate", { step: this.steps + 1, ...(look.needs ? { needs: look.needs.slice(0, 120) } : {}), ...(look.unnamed ? { unnamed: true } : {}), yesAt, contentAt });
        history.push({ call, assistant, result: JSON.stringify({ ok: false, code: "NEEDS_YES", error: why }) }, ...extra);
        last = why;
        if (gated >= OPERATOR_GATE_REFUSALS) return end("needs_person", `Stopped: the step "${stepLabel(call)}" needs the person's yes first, and the Operator did not ask for it.`);
        continue;
      }
      this.steps++;
      this.current = stepLabel(call);
      d.status("step", this.current, { step: this.steps });
      const s = await d.act(call, tool, this.ac.signal);
      if (this.stopped) return stoppedReport();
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
      if (s.outcome.kind === "cancelled") {
        // Cut off by an interrupt the run itself was not stopped by (a pause dropped it): told, and planned again.
        history.push({ call, assistant, result: JSON.stringify({ cancelled: true }) }, ...extra);
        last = "Your last action was cut off before it finished: look at the new screenshot and go on.";
        continue;
      }
      const result = s.outcome.kind === "failed" ? { ok: false, error: s.outcome.error } : (s.result ?? { ok: true });
      if (call.name === "confirm") {
        if (s.outcome.kind === "ok" && isFields(result) && result.allowed === true) {
          yesAt = this.steps;
          yesQuestion = typeof call.args.question === "string" ? call.args.question : "";
        }
      } else if (s.outcome.kind === "ok" && !s.notRun && (look.content || (look.typed.length > 0 && !(yesAt > contentAt && heard(look.typed, yesQuestion))))) contentAt = this.steps;
      if (s.changed) {
        this.changed.push(this.current);
        stuck = 0;
      } else if ((tool.effect === "screen" && !(isFields(result) && result.queued === true)) || s.notRun) stuck++;
      const text = cut(JSON.stringify(result) ?? "{}");
      // The next call of the same answer runs now, without a new picture, unless this one ends the batch.
      const next = batch?.calls[batch.next];
      const why: string | undefined = next ? batchStop({ done: call, tool, step: s, next, nextTool: tools.get(next.name), position, task: this.task }) : undefined;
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
      { role: "user", content: `Task: ${this.task}${this.app ? `\nApp: ${this.app}` : ""}` },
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
 * or undefined when it does: at most `OPERATOR_BATCH_MAX` a answer; `done` went through and, acting on the
 * screen, changed it visibly; both are actions (`BATCHED`), not a question, a look or the end; and the next is
 * nothing the gate looks at (docs/livedesk.md#irreversible-steps), which always goes alone on a fresh picture.
 */
export function batchStop(o: { done: ToolCall; tool: Tool; step: OperatorStep; next: ToolCall; nextTool: Tool | undefined; position: number; task: string }): string | undefined {
  if (o.position + 1 >= OPERATOR_BATCH_MAX) return `not run: at most ${OPERATOR_BATCH_MAX} actions in one answer`;
  if (o.step.outcome.kind !== "ok" || o.step.notRun) return `not run: the action before it (${stepLabel(o.done)}) did not go through`;
  if (o.tool.effect === "screen" && !o.step.changed) return `not run: the action before it (${stepLabel(o.done)}) changed nothing visible`;
  if (!BATCHED.has(o.done.name)) return `not run: after ${o.done.name}, read its result first`;
  if (!BATCHED.has(o.next.name) || !o.nextTool) return `not run: ${o.next.name} goes in an answer of its own, after you saw the results`;
  const look = gateLook(o.next, o.task);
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
      const base = o.link.base();
      if (!base) throw new Error("the built-in model gateway is off or does not listen on loopback");
      const body = JSON.stringify({
        model: o.model,
        messages,
        tools: tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } })),
        tool_choice: "required",
        ...(o.effort ? { reasoning_effort: o.effort } : {}),
      });
      promptChars += body.length;
      const t0 = performance.now();
      const res = await doFetch(`${base}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${grant.token}` }, body, signal });
      const text = await res.text();
      const ms = Math.round(performance.now() - t0);
      if (!res.ok) {
        const wait = Number(res.headers.get("retry-after"));
        throw new OperatorModelError(`API ${res.status}: ${errorText(text)}`, Number.isFinite(wait) && wait > 0 ? wait * 1000 : res.status === 429 ? 5000 : res.status === 503 ? 2000 : undefined);
      }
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
  const usage = isFields(v) && isFields(v.usage) ? v.usage : undefined;
  const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : 0);
  return {
    calls,
    ...(words ? { text: words } : {}),
    ...(usage ? { usage: { inputTokens: n(usage.prompt_tokens), outputTokens: n(usage.completion_tokens) } } : {}),
    ms: 0,
    raw: { ...msg, role: "assistant", content: words ?? null, ...(rawCalls.length ? { tool_calls: rawCalls } : {}) },
  };
}
