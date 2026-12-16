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
      'Ask the person yes or no before sending, paying, deleting, or anything that leaves this machine or cannot be undone. Say the question aloud as you call it: it is also shown, and they answer aloud or with its keys. No answer in 30 s is a no, and a no cancels the screen actions you queued after it. Example: confirm({"question":"Send this email to Anna now?"})',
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
    return { allowed: await ctx.confirm(question) };
  },
};
