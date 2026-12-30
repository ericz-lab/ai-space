import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Level } from "../../../space/permissions/types.ts";
import type { CodeView } from "../types.ts";
import type { Strings } from "./strings.ts";
import { accent, dim, oneLine, warn } from "./theme.ts";
import { dirOf } from "./transcript.ts";

/** The lines around the editor: what the turn does now above it, where and how the next one runs below. */

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
export const FRAME_MS = 120;

export function statusLine(view: CodeView, t: Strings, since: number, now: number, stopping: boolean, width: number): string {
  const doing = stopping ? t.stopping : view.activity === null ? t.working : view.activity.key === "chat.thinking" ? t.thinking : view.activity.key === "chat.running" ? t.running(oneLine(view.activity.name)) : t.retrying[view.activity.key](oneLine(view.activity.detail));
  const tail = ` · ${t.seconds(Math.max(0, Math.floor((now - since) / 1000)))}${stopping ? "" : ` · ${t.escStops}`}`;
  return truncateToWidth(`${accent(FRAMES[Math.floor(now / FRAME_MS) % FRAMES.length]!)} ${truncateToWidth(doing, Math.max(8, width - 2 - visibleWidth(tail)), "…")}${dim(tail)}`, width, "…");
}

/** Words on their way: `mark` says how far they are. */
export const waitingLines = (texts: string[], word: string, t: Strings, width: number): string[] => texts.map((text) => truncateToWidth(dim(t.pair(word, oneLine(text))), width, "…"));

export function footerLines(view: CodeView, permission: Level, t: Strings, leaving: boolean, width: number): string[] {
  if (leaving) return [truncateToWidth(warn(t.againToLeave), width, "…")];
  const full = view.context && view.context.window > 0 ? Math.min(100, Math.round((view.context.used / view.context.window) * 100)) : null;
  const parts = [
    ...(view.connection === "retrying" ? [warn(`! ${t.reconnecting}`)] : []),
    ...(view.place.path ? [dim(dirOf(view.place))] : []),
    ...(view.place.machine ? [dim(t.on(oneLine(view.place.machine)))] : []),
    dim(oneLine(view.modelLabel) || t.defaultModel),
    permission === "full" ? warn(t.perm.full) : dim(t.perm[permission]),
    ...(view.effort ? [dim(t.effortOf(t.effort[view.effort]))] : []),
    ...(full === null ? [] : [(full >= 80 ? warn : dim)(t.context(full))]),
  ];
  // A part stays whole: the next line takes it when this one is full.
  const lines: string[] = [];
  for (const part of parts) {
    const joined = lines.length ? `${lines.at(-1)}${dim(" · ")}${part}` : part;
    if (lines.length && visibleWidth(joined) <= width) lines[lines.length - 1] = joined;
    else lines.push(part);
  }
  return lines.flatMap((line) => wrapTextWithAnsi(line, width));
}
