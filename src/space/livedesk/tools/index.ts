/**
 * The tools Live Desk declares to the model (docs/livedesk.md#tools). View-only sessions get none that
 * change the screen; `delegate` only when an AI runtime is there to take the work.
 */
import type { Tool } from "../types.ts";
import { computerTool } from "./computer.ts";
import { confirmTool } from "./confirm.ts";
import { delegateTool } from "./delegate.ts";
import { noteTools } from "./note.ts";
import { screenshotTool } from "./screenshot.ts";
import { uiTools } from "./ui.ts";

export function buildTools(opts: { viewOnly: boolean; denyApps: string[]; delegate?: (task: string, signal: AbortSignal) => Promise<string> }): Tool[] {
  const ui = uiTools(opts.denyApps);
  const notes = noteTools();
  const tools: Tool[] = [];
  if (!opts.viewOnly) tools.push(computerTool(opts.denyApps));
  tools.push(ui.snapshot);
  if (!opts.viewOnly) tools.push(ui.act);
  tools.push(screenshotTool, notes.note, notes.clear, confirmTool);
  if (opts.delegate) tools.push(delegateTool(opts.delegate));
  return tools;
}
