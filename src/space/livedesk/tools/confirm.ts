/**
 * `confirm(question)` (docs/livedesk.md#interrupts-and-safety): the person's yes before something that
 * cannot be undone. In the serial lane, so nothing queued after it runs before the answer (and a no
 * drops it, session.ts); the answer cuts in (`interrupt`) because the model waits on it. Answered with
 * the overlay's keys or aloud (session.ts `spokenAnswer`).
 */
import type { Tool } from "../types.ts";
import { argResult, str } from "./args.ts";

export const confirmTool: Tool = {
  decl: {
    name: "confirm",
    description:
      'Ask the person yes or no before sending, paying, deleting, or anything that leaves this machine or cannot be undone. Say the question aloud as you call it: it is also shown, and they answer aloud or with its keys. No answer in 60 s of silence is a no, and a no cancels the screen actions you queued after it. Example: confirm({"question":"Send this email to Anna now?"})',
    parameters: {
      type: "object",
      properties: { question: { type: "string", description: "One short yes/no question." } },
      required: ["question"],
    },
  },
  scheduling: "interrupt",
  lane: "serial",
  // A question changes nothing.
  effect: "none",
  async run(args, ctx) {
    let question: string;
    try {
      question = str(args, "question", 300);
    } catch (e) {
      return argResult(e);
    }
    const allowed = await ctx.confirm(question);
    return { allowed, ...(!allowed && ctx.confirmEnd?.() === "timeout" ? { timedOut: true } : {}) };
  },
};

/**
 * `answer(yes)`: the person's yes or no to the question open now (the Operator's, which the voice model was
 * asked to put to them), as the voice model heard it. In the background lane: the question holds the serial
 * lane, so a serial call would wait behind the very question it answers. A plain yes or no in the transcript
 * settles the question by itself (session.ts `spokenAnswer`), and the voice model is told so.
 */
export const answerTool: Tool = {
  decl: {
    name: "answer",
    description:
      'Give the person\'s answer to the question the Operator asked them (the session told you its words), when they answered it in their own words: answer({"yes":true}) when they agreed, answer({"yes":false}) when they did not. The Operator goes on with the same task, or does not do the step. Never call operate for an answer. Example: answer({"yes":true})',
    parameters: {
      type: "object",
      properties: { yes: { type: "boolean", description: "true: the person said yes; false: they said no." } },
      required: ["yes"],
    },
  },
  scheduling: "silent",
  lane: "background",
  effect: "none",
  async run(args, ctx) {
    if (typeof args.yes !== "boolean") return { ok: false, error: "yes must be true or false" };
    const q = ctx.answerQuestion?.(args.yes);
    // Never silent when nothing was open: the voice model must hear that its answer went nowhere.
    if (!q) throw new Error("no question is open: the answer went nowhere (it may have been settled from the person's words already, or timed out)");
    if (typeof q !== "string") throw new Error(q.refused);
    return { ok: true, answered: q, yes: args.yes };
  },
};
