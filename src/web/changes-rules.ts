import type { CommentView } from "../space/worktrees/comments.ts";
import { AROUND } from "../space/worktrees/seen-lines.ts";
import type { DiffFile, DiffLine, DiffSide } from "../space/worktrees/diff.ts";

/**
 * The Changes view's rules without React (docs/worktrees.md#in-the-panel-1): which lines a
 * selection covers and the range a comment is sent with, where a comment is drawn, and a file's
 * name split for a narrow list.
 */

/** Lines picked in one hunk of one file: where the first tap was, and where the last. */
export type Selection = { path: string; oldPath?: string; hunk: number; anchor: number; end: number };

/** A tap on a line's number: a new selection, or the same hunk's selection stretched (or shrunk) to it. */
export function tap(sel: Selection | null, at: { path: string; oldPath?: string; hunk: number; index: number }): Selection {
  if (sel && sel.path === at.path && sel.hunk === at.hunk) return { ...sel, end: at.index };
  return { path: at.path, ...(at.oldPath ? { oldPath: at.oldPath } : {}), hunk: at.hunk, anchor: at.index, end: at.index };
}

export const lineNo = (l: Pick<DiffLine, "old" | "new">, side: DiffSide) => (side === "old" ? l.old : l.new);

/**
 * The range a selection is sent with: removed lines alone are the old side by their old numbers;
 * anything with an added or unchanged line is the new side, from its first to its last numbered line.
 */
export function rangeOf(file: Pick<DiffFile, "hunks">, sel: Selection): { side: DiffSide; start: number; end: number; from: number; to: number } | undefined {
  const lines = file.hunks[sel.hunk]?.lines;
  if (!lines) return undefined;
  const from = Math.min(sel.anchor, sel.end);
  const to = Math.max(sel.anchor, sel.end);
  const picked = lines.slice(from, to + 1);
  if (!picked.length) return undefined;
  const side: DiffSide = picked.every((l) => l.kind === "del") ? "old" : "new";
  const nums = picked.map((l) => lineNo(l, side)).filter((n): n is number => n !== null);
  if (!nums.length) return undefined;
  return { side, start: nums[0]!, end: nums[nums.length - 1]!, from, to };
}

/**
 * The selection made on `before`, on the same lines of the file as it is `now`: where the picked lines
 * with those around them are found once. Null when they are gone, or are there more than once.
 */
export function follow(before: Pick<DiffFile, "hunks">, now: Pick<DiffFile, "hunks">, sel: Selection): Selection | null {
  const was = before.hunks[sel.hunk]?.lines;
  if (!was) return null;
  const same = now.hunks[sel.hunk]?.lines;
  if (same && JSON.stringify(same) === JSON.stringify(was)) return sel;
  const text = (lines: DiffLine[]) => lines.map((l) => `${l.kind} ${l.text}`).join("\n");
  const start = Math.max(0, Math.min(sel.anchor, sel.end) - AROUND);
  const picked = was.slice(start, Math.max(sel.anchor, sel.end) + AROUND + 1);
  const wanted = text(picked);
  const found = now.hunks.flatMap((h, hunk) => h.lines.flatMap((_, at) => (at + picked.length <= h.lines.length && text(h.lines.slice(at, at + picked.length)) === wanted ? [{ hunk, by: at - start }] : [])));
  const [only] = found;
  if (!only || found.length > 1) return null;
  return { ...sel, hunk: only.hunk, anchor: sel.anchor + only.by, end: sel.end + only.by };
}

/** Whether a line (by its index in a hunk) is in the selection. */
export const selected = (sel: Selection | null, path: string, hunk: number, index: number) => !!sel && sel.path === path && sel.hunk === hunk && index >= Math.min(sel.anchor, sel.end) && index <= Math.max(sel.anchor, sel.end);

/**
 * Where each comment of a file is drawn: under the hunk line its range ends on (`hunk:index`), or
 * among the file's comments whose lines are no longer in the diff (the agent changed them since).
 */
export function placeComments<C extends Pick<CommentView, "path" | "side" | "startLine" | "endLine">>(file: Pick<DiffFile, "path" | "hunks">, comments: C[]): { at: Map<string, C[]>; elsewhere: C[] } {
  const at = new Map<string, C[]>();
  const elsewhere: C[] = [];
  for (const c of comments) {
    if (c.path !== file.path) continue;
    let key = "";
    file.hunks.forEach((h, hi) => {
      if (key) return;
      const start = h.lines.findIndex((l) => lineNo(l, c.side) === c.startLine);
      const end = h.lines.findIndex((l) => lineNo(l, c.side) === c.endLine);
      if (start >= 0 && end >= start) key = `${hi}:${end}`;
    });
    if (key) at.set(key, [...(at.get(key) ?? []), c]);
    else elsewhere.push(c);
  }
  return { at, elsewhere };
}

/** `src/web/` and `Orders.tsx` of a path, so a narrow list keeps the name and cuts the folder. */
export function splitPath(path: string): { dir: string; name: string } {
  const i = path.lastIndexOf("/");
  return i < 0 ? { dir: "", name: path } : { dir: path.slice(0, i + 1), name: path.slice(i + 1) };
}

/** The status as one letter, as git writes it. */
export const STATUS_LETTER: Record<DiffFile["status"], string> = { added: "A", modified: "M", deleted: "D", renamed: "R", copied: "C", "type-changed": "T" };

/** An id for a file's section, safe in a URL fragment and an element id. */
export const fileAnchor = (worktree: number, path: string) => `chg-${worktree}-${Array.from(new TextEncoder().encode(path), (b) => b.toString(16).padStart(2, "0")).join("")}`;

/**
 * A hunk's lines side by side (the Develop page's split view, as Orca's diff viewer has one): an
 * unchanged line on both sides; a run of removed lines beside the run of added lines that follows
 * it, paired in order, the longer run's rest alone on its side. Each side is the line's index in the
 * hunk, so a tap and a comment still name the same line as in the unified view.
 */
export type SplitRow = { left: number | null; right: number | null };
export function splitRows(lines: Pick<DiffLine, "kind">[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i]!.kind === "context") {
      rows.push({ left: i, right: i });
      i++;
      continue;
    }
    const dels: number[] = [];
    const adds: number[] = [];
    while (i < lines.length && lines[i]!.kind === "del") dels.push(i++);
    while (i < lines.length && lines[i]!.kind === "add") adds.push(i++);
    for (let k = 0; k < Math.max(dels.length, adds.length); k++) rows.push({ left: dels[k] ?? null, right: adds[k] ?? null });
  }
  return rows;
}
