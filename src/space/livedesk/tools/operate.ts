/**
 * `operate(task, app?, window?, replace?, add?)` and `stop_operating()` (docs/livedesk.md#the-operator): the voice model's
 * way to have the screen worked. Both in the background lane, so the voice stays free to talk and be spoken
 * over while the Operator acts step by step through the serial lane; `operate`'s result is the Operator's
 * report, when it ends, `when_idle` so the voice says it.
 */
import type { OperateKept, OperatorReport, Tool } from "../types.ts";
import { argResult, optStr, str } from "./args.ts";

export function operateTool(): Tool {
  return {
    decl: {
      name: "operate",
      description:
        'Have the Operator do a task on the screen (click, scroll, type, fill in, find something in an app), step by step in the background, while you keep talking. Give the whole task in one sentence, naming the app and exactly what to act on. It returns its report later: done, failed, needs_person or stopped, with a sentence to say; say that to the person. One task at a time: while one runs, the same task again starts nothing; more or corrected words from the person for it go in add (the running task takes them at its next step, nothing restarts); replace: true only when the person wants a different task instead. When the person names a window ("the Chrome window titled Inbox"), give its title in window: the Operator works in it where it is, without bringing it forward. Example: operate({"task":"In Chrome\'s test page click LD-BRAVO twice","app":"Google Chrome"})',
      parameters: {
        type: "object",
        properties: {
          task: { type: "string", description: "The whole task in one clear sentence, as the person asked it." },
          app: { type: "string", description: "The app the task is in (its name as the Finder shows it)." },
          window: { type: "string", description: "Part of the title of the app's window the task is in, when the person named one: the Operator works in it where it is (covered, behind, on another desktop), without bringing it forward." },
          replace: { type: "boolean", description: "Rare: stop the task running now and start this different one instead (the person changed their mind). Not for more words about the same task: use add." },
          add: { type: "string", description: "The person's new words for the task running now (an addition or a correction, as they said it): handed to it for its next step; nothing restarts." },
        },
        required: ["task"],
      },
    },
    scheduling: "when_idle",
    lane: "background",
    // What the Operator changed on the screen; the report says, and the run sets it (ctx.effect).
    effect: "screen",
    async run(args, ctx) {
      let task: string;
      let app: string | undefined;
      let window: string | undefined;
      let add: string | undefined;
      try {
        add = optStr(args, "add", 2000)?.trim() || undefined;
        task = (add ? (optStr(args, "task", 2000) ?? "") : str(args, "task", 2000)).trim() || (add ?? "");
        app = optStr(args, "app", 200)?.trim() || undefined;
        window = optStr(args, "window", 200)?.trim() || undefined;
      } catch (e) {
        return argResult(e);
      }
      if (!task) return { ok: false, error: "task is empty: say what the Operator should do" };
      if (!ctx.operate) return { ok: false, error: "there is no Operator in this session" };
      if (window && !app) return { ok: false, error: "window needs app: which app's window?" };
      const report = await ctx.operate({ task, ...(app ? { app } : {}), ...(window ? { window } : {}), ...(args.replace === true ? { replace: true } : {}), ...(add ? { add } : {}) });
      if ("kept" in report) {
        // Nothing new started: the voice has nothing to say about this call (docs/livedesk.md#one-run-per-intent).
        ctx.effect?.("none");
        ctx.scheduling?.("silent");
        return keptResult(report);
      }
      if (!report.changed.length) ctx.effect?.("none");
      if (report.quiet) ctx.scheduling?.("silent");
      return reportResult(report);
    },
  };
}

/** An operate that started nothing new, as its result: what goes on instead, and to say nothing about it. */
export function keptResult(k: OperateKept): Record<string, unknown> {
  const run = `"${k.task.slice(0, 200)}" (step ${k.steps}${k.doing ? `: ${k.doing}` : ""})`;
  const what =
    k.kept === "same"
      ? `not started again: the Operator is already on this task, ${run}`
      : k.kept === "added"
        ? `handed to the running task ${run} as the person's added words, for its next step; nothing restarted`
        : "not started: a newer operate call, made while the person was still speaking, took its place";
  return { ok: true, kept: k.kept, note: `${what}. Say nothing about this call: its report comes back later.` };
}

/** The report as `operate`'s result: `ok` only when it is done, so the claim check reads anything else as not done. */
export function reportResult(r: OperatorReport): Record<string, unknown> {
  if (r.quiet) return { ok: false, outcome: r.outcome, summary: r.summary, note: "this task was taken over by the newer one you started: say nothing about it", changed: r.changed.length ? r.changed : "nothing on the screen changed" };
  // The sentence to say leads (docs/livedesk.md#the-report-said-at-once): the voice says it without looking again.
  return {
    say: r.summary,
    sayHow: r.spoken
      ? "Say exactly this sentence to the person, once, and nothing else. Do not call screenshot or look at the screen first: the Operator already checked it."
      : "Say this to the person in their language, in one sentence, once, and nothing else. Do not call screenshot or look at the screen first.",
    ok: r.outcome === "done",
    outcome: r.outcome,
    summary: r.summary,
    changed: r.changed.length ? r.changed : "nothing on the screen changed",
    steps: r.steps,
    seconds: Math.round(r.ms / 100) / 10,
    ...(r.outcome === "done" ? {} : { error: `not done: ${r.outcome}` }),
  };
}

export const stopOperatingTool: Tool = {
  decl: {
    name: "stop_operating",
    description: "Stop the Operator's task now, when the person says stop or wants something else. Its report (what it did until then) comes back as the result of operate. Example: stop_operating({})",
    parameters: { type: "object", properties: {} },
  },
  // Its words come with operate's report, which is when_idle; a call with nothing to stop throws (never silent).
  scheduling: "silent",
  lane: "background",
  effect: "none",
  async run(_args, ctx) {
    const task = ctx.stopOperating?.("the voice assistant stopped it");
    if (!task) throw new Error("no Operator task is running");
    return { ok: true, stopped: task };
  },
};
