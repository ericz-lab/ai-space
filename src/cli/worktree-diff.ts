import type { DiffFile, WorktreeDiff } from "../space/worktrees/diff.ts";
import { need, noMore, parseArgs } from "./args.ts";
import { Client } from "./client.ts";
import { type Ctx, UsageError } from "./types.ts";

/**
 * `space worktree diff ID` (docs/worktrees.md#changes): the worktree's changes against the commit
 * its branch was cut from, committed and not, untracked files included, as a patch a person or a
 * tool reads; `--stat` lists the files only. In an agent's turn it uses the turn's run token, as the
 * other verbs do, and reaches only its topic's worktrees.
 */

const LETTER: Record<DiffFile["status"], string> = { added: "A", modified: "M", deleted: "D", renamed: "R", copied: "C", "type-changed": "T" };
const SIGN = { context: " ", add: "+", del: "-" } as const;

function omittedWords(f: DiffFile, d: WorktreeDiff): string {
  if (f.omitted === "binary") return "binary, not shown";
  if (f.omitted === "large") return f.additions !== null && f.deletions !== null ? `${f.additions + f.deletions} lines changed, more than the ${d.limits.fileLines} shown` : `larger than the ${Math.round(d.limits.fileBytes / 1024)} KiB shown`;
  if (f.omitted === "budget") return `past the ${Math.round(d.limits.totalBytes / 1024 / 1024)} MiB of patch text shown in all`;
  return "";
}

/** The diff as text: a header, one line per file, then (unless `stat`) each file's hunks in patch form. */
export function diffText(d: WorktreeDiff, stat: boolean): string[] {
  const out: string[] = [];
  const t = d.totals;
  out.push(`Worktree #${d.worktree} against ${d.base.ref} at ${d.base.sha.slice(0, 7)}: ${t.files} file${t.files === 1 ? "" : "s"}, +${t.additions} -${t.deletions}${d.more ? ` (and ${d.more} more not listed)` : ""}`);
  if (d.source === "branch") out.push("Its directory is gone: the branch's commits only.");
  for (const f of d.files) {
    const counts = f.additions === null ? "" : ` +${f.additions} -${f.deletions ?? 0}`;
    const notes = [f.untracked ? "untracked" : "", omittedWords(f, d)].filter(Boolean).join("; ");
    out.push(`${LETTER[f.status]} ${f.oldPath ? `${f.oldPath} -> ` : ""}${f.path}${counts}${notes ? ` (${notes})` : ""}`);
  }
  if (stat) return out;
  for (const f of d.files) {
    if (!f.hunks.length) continue;
    const before = f.status === "added" ? "/dev/null" : `a/${f.oldPath ?? f.path}`;
    const after = f.status === "deleted" ? "/dev/null" : `b/${f.path}`;
    out.push("", `diff --git a/${f.oldPath ?? f.path} b/${f.path}`, `--- ${before}`, `+++ ${after}`);
    for (const h of f.hunks) {
      out.push(h.header);
      for (const l of h.lines) {
        out.push(`${SIGN[l.kind]}${l.text}`);
        if (l.noEol) out.push("\\ No newline at end of file");
      }
    }
  }
  return out;
}

export const diffVerb = {
  usage: "ID [--stat] [--path FILE]...",
  summary: "the worktree's changes against its base: committed, uncommitted and untracked, as a patch (--stat: files only)",
  run: async (ctx: Ctx, argv: string[]) => {
    const { flags, positional } = parseArgs(argv, { stat: { kind: "bool" }, path: { kind: "list" } });
    const raw = need(positional, 0, "ID");
    noMore(positional, 1);
    const id = Number(raw.replace(/^#/, ""));
    if (!Number.isInteger(id) || id <= 0) throw new UsageError(`${raw} is not a worktree's number`);
    const q = new URLSearchParams();
    for (const p of flags.path ?? []) q.append("path", p);
    const base = await ctx.client();
    const token = ctx.io.env.SPACE_RUN_TOKEN?.trim();
    const c = token ? new Client({ ...base.target, token }, ctx.io.fetch) : base;
    const r = await c.get<{ diff: WorktreeDiff }>(`/api/worktrees/${id}/diff${q.size ? `?${q}` : ""}`);
    if (ctx.flags.json) return ctx.print.data(r), 0;
    for (const line of diffText(r.diff, flags.stat === true)) ctx.print.line(line);
    return 0;
  },
};
