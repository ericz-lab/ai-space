/**
 * `delegate(task)` (docs/livedesk.md#tools): slow work for an AI runtime, beside the conversation. In
 * the background lane, so the screen tools go on; the result comes back when the model is idle. No
 * note on the overlay: the model says aloud that it started and what came back.
 */
import { Cancelled, type Tool } from "../types.ts";
import { argResult, str } from "./args.ts";

export const MAX_RESULT = 4000;

export function delegateTool(delegate: (task: string, signal: AbortSignal) => Promise<string>): Tool {
  return {
    decl: {
      name: "delegate",
      description:
        'Hand slow work that needs no screen (research, writing, code, files) to an agent; keep talking while it runs, its answer comes back later. Give the whole task in one text. Example: delegate({"task":"Summarise the PDFs in ~/Downloads/q3 in five bullets"})',
      parameters: {
        type: "object",
        properties: { task: { type: "string", description: "What to do and what to answer with." } },
        required: ["task"],
      },
    },
    scheduling: "when_idle",
    lane: "background",
    effect: "work",
    async run(args, ctx) {
      let task: string;
      try {
        task = str(args, "task", 20_000);
      } catch (e) {
        return argResult(e);
      }
      if (ctx.signal.aborted) throw new Cancelled();
      try {
        const out = await delegate(task, ctx.signal);
        if (ctx.signal.aborted) throw new Cancelled();
        const cut = out.length > MAX_RESULT;
        return { ok: true, result: cut ? out.slice(0, MAX_RESULT) : out, ...(cut ? { cut: true } : {}) };
      } catch (e) {
        if (e instanceof Cancelled || ctx.signal.aborted) throw new Cancelled();
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
  };
}
