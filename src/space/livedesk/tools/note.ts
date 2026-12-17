/**
 * `note` and `clear_notes` (docs/livedesk.md#tools): writing on the overlay, to point the person at
 * something or leave them a line they can read after it was said.
 */
import type { Tool } from "../types.ts";
import { argResult, optGrid, optStr, str } from "./args.ts";

/** Both tools; ids the model did not give are numbered here. */
export function noteTools(): { note: Tool; clear: Tool } {
  let next = 0;
  const note: Tool = {
    decl: {
      name: "note",
      description:
        'Write a short note on the person\'s screen, at a point on the 0 to 1000 grid of the screen (or in the corner without one). Give an id to replace that note\'s text later. Example: note({"text":"This is the Export button","x":820,"y":64,"id":"export"})',
      parameters: {
        type: "object",
        properties: {
          text: { type: "string", description: "At most 500 characters." },
          x: { type: "number", minimum: 0, maximum: 1000 },
          y: { type: "number", minimum: 0, maximum: 1000 },
          id: { type: "string", description: "An existing note's id replaces its text." },
        },
        required: ["text"],
      },
    },
    scheduling: "silent",
    lane: "serial",
    // The overlay only: no app is changed, so a note alone does not count as a task done.
    effect: "overlay",
    async run(args, ctx) {
      try {
        const text = str(args, "text", 500);
        const x = optGrid(args, "x");
        const y = optGrid(args, "y");
        const id = optStr(args, "id", 64) ?? `n${++next}`;
        ctx.note({ id, text, ...(x !== undefined && y !== undefined ? { x, y } : {}) });
        return { ok: true, id };
      } catch (e) {
        return argResult(e);
      }
    },
  };
  const clear: Tool = {
    decl: {
      name: "clear_notes",
      description: "Remove every note from the person's screen. Example: clear_notes({})",
      parameters: { type: "object", properties: {} },
    },
    scheduling: "silent",
    lane: "serial",
    // The overlay only: no app is changed, so a note alone does not count as a task done.
    effect: "overlay",
    async run(_args, ctx) {
      ctx.clearNotes();
      return { ok: true };
    },
  };
  return { note, clear };
}
