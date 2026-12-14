import type { PrView } from "../space/worktrees/pr-service.ts";
import { need, noMore, parseArgs } from "./args.ts";
import { Client } from "./client.ts";
import { ago } from "./output.ts";
import { type Ctx, UsageError } from "./types.ts";

/**
 * `space worktree pr ID [--send checks|comments]` (docs/worktrees.md#pull-requests): look the
 * worktree's pull request up now and print it; with `--send`, write its failing checks or its
 * unresolved review comments into the worktree's topic as one message (the person's only).
 */

const LOOKUP_WORDS: Record<PrView["lookup"], string> = {
  found: "",
  none: "no pull request for this branch",
  "gh-missing": "gh is not installed",
  "signed-out": "gh is not signed in",
  "no-github": "the repository has no GitHub remote",
  "rate-limited": "GitHub's rate limit",
  error: "the lookup failed",
};

/** `#12 open · checks 3 passing, 1 failing, 0 pending`, or why there is none. */
export function prLine(pr: PrView): string {
  const parts: string[] = [];
  if (pr.number !== null) {
    parts.push(`#${pr.number} ${pr.state ?? ""}`.trim());
    if (pr.checks && (pr.state === "open" || pr.state === "draft")) parts.push(pr.checks.passing + pr.checks.failing + pr.checks.pending ? `checks ${pr.checks.passing} passing, ${pr.checks.failing} failing, ${pr.checks.pending} pending` : "no checks");
  }
  if (pr.lookup !== "found") parts.push(pr.number !== null ? `not refreshed: ${LOOKUP_WORDS[pr.lookup]}${pr.error ? ` (${pr.error})` : ""}` : `${LOOKUP_WORDS[pr.lookup]}${pr.error && pr.lookup !== "none" ? ` (${pr.error})` : ""}`);
  return parts.join(" · ");
}

/** The turn's run token when there is one (it may refresh its own topic's), else the operator's. */
async function client(ctx: Ctx): Promise<Client> {
  const base = await ctx.client();
  const token = ctx.io.env.SPACE_RUN_TOKEN?.trim();
  return token ? new Client({ ...base.target, token }, ctx.io.fetch) : base;
}

export const pr = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { send: { kind: "value" } });
  const raw = need(positional, 0, "ID");
  const id = Number(raw.replace(/^#/, ""));
  if (!Number.isInteger(id) || id <= 0) throw new UsageError(`${raw} is not a worktree's number`);
  noMore(positional, 1);
  if (flags.send !== undefined && flags.send !== "checks" && flags.send !== "comments") throw new UsageError(`--send takes checks or comments, not ${flags.send}`);
  if (flags.send !== undefined && ctx.io.env.SPACE_RUN_TOKEN?.trim()) throw new UsageError("--send is the person's: a turn does not send its pull request to itself");
  const c = await client(ctx);
  if (flags.send) {
    const r = await c.post<{ order: number; checks?: string[]; comments?: number }>(`/api/worktrees/${id}/pr/send`, { what: flags.send });
    if (ctx.flags.json) return ctx.print.data(r), 0;
    ctx.print.line(flags.send === "checks" ? `Sent ${r.checks?.length ?? 0} failing check${r.checks?.length === 1 ? "" : "s"} (${(r.checks ?? []).join(", ")}) to the topic as order #${r.order}.` : `Sent ${r.comments ?? 0} unresolved review comment${r.comments === 1 ? "" : "s"} to the topic as order #${r.order}.`);
    return 0;
  }
  const r = await c.post<{ pr: PrView }>(`/api/worktrees/${id}/pr/refresh`, {});
  if (ctx.flags.json) return ctx.print.data(r), 0;
  const p = r.pr;
  ctx.print.line(`Worktree #${id}: ${prLine(p)}`);
  if (p.title) ctx.print.line(`  title    ${p.title}`);
  if (p.url) ctx.print.line(`  url      ${p.url}`);
  ctx.print.line(`  checked  ${ago(p.checkedAt)}${p.following ? "; followed on a timer" : "; no longer followed (merged, closed or removed)"}`);
  return 0;
};
