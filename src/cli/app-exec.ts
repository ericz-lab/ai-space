import { need, parseArgs, parseDuration } from "./args.ts";
import { turnClient } from "./common.ts";
import { type Ctx, UsageError } from "./types.ts";

/**
 * `space app exec APP@MACHINE -- COMMAND…`: one command of an app on another machine, for that app's agent running here
 * (docs/model-machines.md#the-app-there-the-conversation-here). It goes with the turn's run token, which is what lets it;
 * the command's output and its exit code are this one's.
 */
export async function execVerb(ctx: Ctx, argv: string[]): Promise<number> {
  const { flags, positional } = parseArgs(argv, { stdin: { kind: "bool" }, timeout: { kind: "value" } });
  const app = need(positional, 0, "APP@MACHINE");
  const command = positional.slice(1);
  if (!command.length) throw new UsageError("a command is required, after --");
  if (!ctx.io.env.SPACE_RUN_TOKEN?.trim()) throw new UsageError("SPACE_RUN_TOKEN is not set: only a running turn of the app's agent runs commands there; on that machine, run the command itself");
  const timeoutMs = flags.timeout === undefined ? undefined : parseDuration(flags.timeout, "--timeout");
  const client = await turnClient(ctx);
  // That machine ends the command at its limit and says so; here nothing is ended before.
  const r = await client.post<{ code: number; stdout: string; stderr: string; cut?: true; timedOut?: true }>(
    "/api/away/exec",
    { app, command, ...(flags.stdin ? { stdin: await ctx.io.stdin() } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}) },
    { timeoutMs: Number.POSITIVE_INFINITY },
  );
  if (ctx.flags.json) return ctx.print.data(r), r.code;
  if (r.stdout) ctx.io.write(r.stdout);
  if (r.stderr) ctx.io.err(r.stderr.replace(/\n$/, ""));
  if (r.cut) ctx.io.err("space: the output was longer than what comes back; ask the command for less");
  if (r.timedOut) ctx.io.err("space: the command was ended at its time limit; --timeout 10m gives it the longest");
  return r.code;
}
