/**
 * The tools Live Desk declares to the model (docs/livedesk.md#tools). View-only sessions get none that
 * change the screen; `delegate` only when an AI runtime is there to take the work.
 *
 * `foreground` (SPACE_LIVEDESK_FOREGROUND, default false): the person allowed the assistant to take
 * their pointer and keyboard when the background cannot do a step (docs/livedesk.md#two-pointers).
 * `open_app`, `desk activate`, `ui_snapshot` and `computer` share the request's target app. `desk` (system-level actions the person asks
 * for: show the desktop, switch to, hide or minimise an app) needs no such leave: it is the request itself.
 * `privateInput` and `borrowPointer` (SPACE_LIVEDESK_PRIVATE_INPUT, SPACE_LIVEDESK_BORROW_POINTER, default
 * on): the click ladder's later rungs. `briefFront` (SPACE_LIVEDESK_BRIEF_FRONT, default on): `computer` brings a target
 * window forward briefly for keys, a page's scroll and drags (docs/livedesk.md#brief-front).
 *
 * `operator` (docs/livedesk.md#the-operator): the voice model hands screen work to the Operator with `operate`
 * and keeps only `answer` (the person's yes or no to the Operator's question), `desk` (instant system actions the
 * person asks for), `screenshot`, notes, `confirm` and `delegate`; the Operator gets the tools that act (`open_app`, `computer`, `ui_snapshot`, `ui_act`, `desk`,
 * `screenshot`, `confirm`), sharing the request's target with the voice's `desk`.
 */
import type { Tool } from "../types.ts";
import { computerTool, HUMAN } from "./computer.ts";
import { answerTool, confirmTool } from "./confirm.ts";
import { delegateTool } from "./delegate.ts";
import { deskTool } from "./desk.ts";
import { noteTools } from "./note.ts";
import { type DeskTarget, openAppTool } from "./open.ts";
import { operateTool, stopOperatingTool } from "./operate.ts";
import { screenshotTool } from "./screenshot.ts";
import { uiTools } from "./ui.ts";

export function buildTools(opts: { viewOnly: boolean; denyApps: string[]; foreground?: boolean; privateInput?: boolean; borrowPointer?: boolean; briefFront?: boolean; operator?: boolean; delegate?: (task: string, signal: AbortSignal) => Promise<string> }): { voice: Tool[]; operator: Tool[] } {
  const ladder = { private: opts.privateInput !== false, borrow: opts.borrowPointer !== false };
  const briefFront = opts.briefFront !== false;
  // The request's target app, shared by the tools that name, open, activate or read an app and those that act on it.
  const target: DeskTarget = {};
  const ui = uiTools(opts.denyApps, { ladder, target });
  const notes = noteTools();
  const desk = deskTool(opts.denyApps, target);
  const delegate = opts.delegate ? [delegateTool(opts.delegate)] : [];
  if (opts.operator && !opts.viewOnly) {
    const operator = [openAppTool(opts.denyApps, target), computerTool(opts.denyApps, HUMAN, { foreground: opts.foreground === true, target, ladder, briefFront }), ui.snapshot, ui.act, desk, screenshotTool, confirmTool];
    return { voice: [operateTool(), stopOperatingTool, answerTool, desk, screenshotTool, notes.note, notes.clear, confirmTool, ...delegate], operator };
  }
  const tools: Tool[] = [];
  if (!opts.viewOnly) tools.push(openAppTool(opts.denyApps, target), computerTool(opts.denyApps, HUMAN, { foreground: opts.foreground === true, target, ladder, briefFront }));
  tools.push(ui.snapshot);
  if (!opts.viewOnly) tools.push(ui.act, desk);
  tools.push(screenshotTool, notes.note, notes.clear, confirmTool, ...delegate);
  return { voice: tools, operator: [] };
}
