import { ServiceError, planUninstall, runUninstall } from "../space/services/server.ts";
import { noMore, parseArgs } from "./args.ts";
import { deps } from "./service.ts";
import { type Ctx, type Noun, UsageError } from "./types.ts";

/**
 * `space uninstall` (docs/release.md): removes ai-space's services and program from this machine,
 * the workspace only with `--workspace`. It touches the disk and the service manager directly, so it
 * works with ai-space down.
 */

const uninstall = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { workspace: { kind: "bool" }, yes: { kind: "bool", alias: "y" }, "dry-run": { kind: "bool" } });
  noMore(positional, 0);
  const d = deps(ctx);
  let plan;
  try {
    plan = await planUninstall(d, { workspace: Boolean(flags.workspace) });
  } catch (e) {
    if (!(e instanceof ServiceError)) throw e;
    if (ctx.flags.json) ctx.print.data({ ok: false, code: e.code, error: e.message });
    else ctx.io.err(`error: ${e.message}`);
    return 1;
  }
  if (flags["dry-run"]) {
    if (ctx.flags.json) ctx.print.data({ ok: true, dryRun: true, ...plan });
    else {
      ctx.print.lines(plan.steps.length ? ["would:", ...plan.steps.map((s) => `  ${s.detail}`)] : ["nothing to remove"]);
      if (plan.kept.length) ctx.print.lines(["keeps:", ...plan.kept.map((k) => `  ${k}`)]);
    }
    return 0;
  }
  if (!plan.steps.length) {
    if (ctx.flags.json) ctx.print.data({ ok: true, ...plan });
    else ctx.print.line("nothing to remove");
    return 0;
  }
  if (!flags.yes) {
    if (!ctx.io.isTTY) throw new UsageError("uninstall asks before it removes anything; pass --yes to go ahead without a terminal (--dry-run shows what it would do)");
    for (const s of plan.steps) ctx.io.err(`  ${s.detail}`);
    for (const k of plan.kept) ctx.io.err(`  keeps ${k}`);
    const answer = (await ctx.io.prompt(flags.workspace ? "Delete ai-space AND all its data? Type yes: " : "Remove ai-space from this machine? [y/N] ")).trim().toLowerCase();
    if (flags.workspace ? answer !== "yes" : !["y", "yes"].includes(answer)) return ctx.io.err("nothing removed"), 1;
  }
  await runUninstall(d, plan);
  if (ctx.flags.json) ctx.print.data({ ok: true, ...plan });
  else {
    ctx.print.line("ai-space removed");
    for (const k of plan.kept) ctx.print.line(`kept ${k}`);
  }
  return 0;
};

export const uninstallNoun: Noun = {
  name: "uninstall",
  bare: true,
  summary: "remove ai-space from this machine: its service, the apps' services, the program; the workspace only with --workspace",
  defaultVerb: "run",
  verbs: { run: { usage: "[--workspace] [--yes] [--dry-run]", summary: "stop and unregister the services and delete the program; --workspace also deletes every app, database and setting", run: uninstall } },
};
