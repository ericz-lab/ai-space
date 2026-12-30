/** The words and rules of "leave without saving?" (src/main/leave.ts), without Electron. */
import { type Lang, t } from "./i18n.ts";
import type { Platform } from "./platform.ts";

/** Pages a dialog names; the others are counted. */
const NAMED = 5;
const LONG = 60;

export type LeaveWords = { message: string; detail: string; leave: string; stay: string };

export function leaveWords(lang: Lang, names: readonly string[]): LeaveWords {
  const short = names.map((n) => (n.length > LONG ? `${[...n].slice(0, LONG - 1).join("")}…` : n));
  const rest = short.length - NAMED;
  const words = { leave: t(lang, "leaveLeave"), stay: t(lang, "leaveStay") };
  if (short.length === 1) return { ...words, message: t(lang, "leaveOne", { name: short[0]! }), detail: t(lang, "leaveOneBody") };
  const list = [...short.slice(0, NAMED).map((n) => `• ${n}`), ...(rest > 0 ? [t(lang, "leaveMore", { n: rest })] : [])];
  return { ...words, message: t(lang, "leaveMany", { n: short.length }), detail: `${t(lang, "leaveManyBody")}\n\n${list.join("\n")}` };
}

/**
 * What closing the main window does: it hides where something leads back to it (the Dock, the tray),
 * and its pages go on; elsewhere it ends the client, so it asks as a quit does; and it closes once the
 * client is quitting.
 */
export function windowClose(o: { platform: Platform; menuBar: boolean; quitting: boolean }): "close" | "hide" | "quit" {
  if (o.quitting) return "close";
  return o.platform === "darwin" || o.menuBar ? "hide" : "quit";
}
