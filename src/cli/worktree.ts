import { isAbsolute, resolve } from "node:path";
import type { WorktreeView } from "../space/worktrees/service.ts";
import { expandHome } from "../space/host-fs.ts";
import { need, noMore, parseArgs } from "./args.ts";
import { Client } from "./client.ts";
import { ago } from "./output.ts";
import { pr, prLine } from "./worktree-pr.ts";
import { type Ctx, type Noun, UsageError } from "./types.ts";
import { diffVerb } from "./worktree-diff.ts";

/**
 * `space worktree` (docs/worktrees.md#the-command): the worktree of a piece of work, made, listed,
 * read and removed through the Server, which runs git and keeps the record. In an agent's turn the
 * turn's `SPACE_RUN_TOKEN` (and `SPACE_API_URL`) come from its environment and bind what it adds to
 * its topic and delegation; without one the operator's token is used.
 */

/** The client with the turn's run token when there is one, else the operator's. */
async function client(ctx: Ctx): Promise<Client> {
  const base = await ctx.client();
  const token = ctx.io.env.SPACE_RUN_TOKEN?.trim();
  return token ? new Client({ ...base.target, token }, ctx.io.fetch) : base;
}

/** Making or removing a worktree waits for a big checkout, the repository's hook and what is before it in the queue; the Server has git's own limits. */
const LONG_MS = 30 * 60_000;

const idOf = (raw: string): number => {
  const id = Number(raw.replace(/^#/, ""));
  if (!Number.isInteger(id) || id <= 0) throw new UsageError(`${raw} is not a worktree's number`);
  return id;
};

/** An app's name stays a name; a path (with a slash, `.` or `~`) is made absolute here, where it was typed. */
function repoArg(ctx: Ctx, raw: string): string {
  if (!/[/\\]/.test(raw) && raw !== "." && raw !== ".." && !raw.startsWith("~")) return raw;
  const expanded = expandHome(raw, ctx.io.env.HOME ?? "");
  return isAbsolute(expanded) ? expanded : resolve(ctx.io.cwd, expanded);
}

const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 7) : "-");

/** `↑2 ↓1 · 3 dirty · merged`, or what is missing. */
function stateLine(w: WorktreeView): string {
  if (w.removedAt) return "removed";
  const s = w.status;
  if (!s) return "";
  const parts = [s.ahead === null ? "branch gone" : `↑${s.ahead} ↓${s.behind}`];
  if (!s.exists) parts.push("directory gone");
  if (s.dirty) parts.push(`${s.dirty} dirty`);
  if (s.merged) parts.push("merged");
  return parts.join(" · ");
}

const SWEEP_WORDS: Record<string, string> = { "topic-archived": "topic archived", merged: "merged", missing: "directory gone" };

const add = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { name: { kind: "value" }, base: { kind: "value" }, topic: { kind: "value" } });
  const repo = repoArg(ctx, need(positional, 0, "REPO"));
  noMore(positional, 1);
  const topic = flags.topic === undefined ? undefined : Number(flags.topic.replace(/^#/, ""));
  if (topic !== undefined && (!Number.isInteger(topic) || topic <= 0)) throw new UsageError(`--topic takes a topic's number, not ${flags.topic}`);
  if (topic !== undefined && ctx.io.env.SPACE_RUN_TOKEN?.trim()) throw new UsageError("--topic is the person's: a turn's worktree belongs to its own topic");
  const c = await client(ctx);
  const r = await c.post<{ worktree: WorktreeView; fetched: boolean | null; warning?: string }>("/api/worktrees", { repo, ...(flags.name ? { name: flags.name } : {}), ...(flags.base ? { base: flags.base } : {}), ...(topic !== undefined ? { topic } : {}) }, { timeoutMs: LONG_MS });
  if (ctx.flags.json) return ctx.print.data(r), 0;
  const w = r.worktree;
  if (r.warning) ctx.io.err(`space: ${r.warning}`);
  ctx.print.line(w.path);
  const bound = [w.topicId !== null ? `topic #${w.topicId}` : "", w.delegationId !== null ? `delegation #${w.delegationId}` : ""].filter(Boolean).join(", ");
  ctx.print.line(`Worktree #${w.id}: branch ${w.branch} from ${w.baseRef} at ${short(w.baseSha)}${r.fetched ? " (fetched now)" : ""}${bound ? `; ${bound}` : ""}. Work, check and commit there; \`space worktree rm ${w.id}\` when done.`);
  return 0;
};

const ls = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { topic: { kind: "value" }, all: { kind: "bool" } });
  noMore(positional, 0);
  const q = new URLSearchParams();
  if (flags.topic) q.set("topic", flags.topic.replace(/^#/, ""));
  if (flags.all) q.set("all", "1");
  const c = await client(ctx);
  const r = await c.get<{ worktrees: WorktreeView[] }>(`/api/worktrees${q.size ? `?${q}` : ""}`);
  if (ctx.flags.json) return ctx.print.data(r), 0;
  const now = Date.now();
  ctx.print.table(r.worktrees, [
    { title: "id", get: (w) => w.id, align: "right" },
    { title: "repo", get: (w) => w.repoName },
    { title: "branch", get: (w) => w.branch },
    { title: "base", get: (w) => w.baseRef },
    { title: "state", get: stateLine },
    { title: "topic", get: (w) => (w.topicId === null ? "-" : `#${w.topicId}`) },
    { title: "made", get: (w) => ago(w.createdAt, now) },
  ], "no worktrees");
  return 0;
};

const show = async (ctx: Ctx, argv: string[]) => {
  const { positional } = parseArgs(argv, {});
  const id = idOf(need(positional, 0, "ID"));
  noMore(positional, 1);
  const c = await client(ctx);
  const r = await c.get<{ worktree: WorktreeView }>(`/api/worktrees/${id}`);
  if (ctx.flags.json) return ctx.print.data(r), 0;
  const w = r.worktree;
  const now = Date.now();
  ctx.print.line(`Worktree #${w.id}: ${stateLine(w)}`);
  ctx.print.line(`  path        ${w.path}`);
  ctx.print.line(`  repository  ${w.repo}`);
  ctx.print.line(`  branch      ${w.branch}${w.status?.head ? ` at ${short(w.status.head)}` : ""}`);
  ctx.print.line(`  base        ${w.baseRef} at ${short(w.baseSha)}`);
  ctx.print.line(`  topic       ${w.topicId === null ? "-" : `#${w.topicId}`}${w.delegationId !== null ? ` · delegation #${w.delegationId}` : ""}${w.agent ? ` · ${w.agent}` : ""}`);
  ctx.print.line(`  made        ${ago(w.createdAt, now)}${w.removedAt ? ` · removed ${ago(w.removedAt, now)}` : ""}`);
  if (w.pr) ctx.print.line(`  pull req.   ${prLine(w.pr)}${w.pr.url ? ` · ${w.pr.url}` : ""}`);
  return 0;
};

const rm = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { force: { kind: "bool" } });
  const id = idOf(need(positional, 0, "ID"));
  noMore(positional, 1);
  const c = await client(ctx);
  const r = await c.delete<{ worktree: WorktreeView }>(`/api/worktrees/${id}${flags.force ? "?force=1" : ""}`, { timeoutMs: LONG_MS });
  if (ctx.flags.json) return ctx.print.data(r), 0;
  ctx.print.line(`Worktree #${id} removed: ${r.worktree.path}. Its branch ${r.worktree.branch} stays.`);
  return 0;
};

const sweep = async (ctx: Ctx, argv: string[]) => {
  const { positional } = parseArgs(argv, {});
  noMore(positional, 0);
  const c = await ctx.client();
  const r = await c.get<{ worktrees: WorktreeView[] }>("/api/worktrees/sweep");
  if (ctx.flags.json) return ctx.print.data(r), 0;
  ctx.print.table(r.worktrees, [
    { title: "id", get: (w) => w.id, align: "right" },
    { title: "repo", get: (w) => w.repoName },
    { title: "branch", get: (w) => w.branch },
    { title: "why", get: (w) => (w.sweep ?? []).map((s) => SWEEP_WORDS[s] ?? s).join(", ") },
    { title: "dirty", get: (w) => w.status?.dirty ?? 0, align: "right" },
    { title: "path", get: (w) => w.path },
  ], "nothing to sweep");
  if (r.worktrees.length) ctx.print.line("Nothing was removed: `space worktree rm ID` removes one (`--force` loses what it holds).");
  return 0;
};

export const worktreeNoun: Noun = {
  name: "worktree",
  summary: "the git worktree of a piece of work: make, list, read, remove (docs/worktrees.md)",
  verbs: {
    add: { usage: "REPO [--name NAME] [--base REF] [--topic ID]", summary: "fetch, branch NAME from the default branch (or REF), make the worktree beside the checkout; prints its path", run: add },
    ls: { usage: "[--topic ID] [--all]", summary: "worktrees, newest first, with ahead/behind and dirty (a turn: its topic's)", run: ls },
    show: { usage: "ID", summary: "one worktree: path, branch, base, state", run: show },
    rm: { usage: "ID [--force]", summary: "remove the worktree (refused when files or commits would be lost, unless --force); the branch stays", run: rm },
    pr: { usage: "ID [--send checks|comments]", summary: "look the branch's pull request up now: state and checks; --send writes its failing checks or review comments into the topic", run: pr },
    sweep: { usage: "", summary: "worktrees whose topic is archived, whose branch is merged or whose directory is gone; removes nothing", run: sweep },
    diff: diffVerb,
  },
};
