import { Client, sameSpace } from "./client.ts";
import { type Ctx, UsageError } from "./types.ts";

/** What several nouns share: JSON bodies, questions, progress lines, the app a command acts as (task-view.ts for tasks). */

/** A JSON body from the argument, `--json-file`, or stdin when the argument is `-`. */
export async function readBody(ctx: Ctx, argument: string | undefined, file: string | undefined): Promise<unknown> {
  let text: string | undefined;
  if (file) text = await Bun.file(file).text();
  else if (argument === "-") text = await ctx.io.stdin();
  else if (argument !== undefined) text = argument;
  if (text === undefined || !text.trim()) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new UsageError("the body must be JSON");
  }
}

/**
 * Ask before something that cannot be undone; `--yes` skips it, a pipe cannot answer. `flag` names
 * the flag that answers it for a question another flag skips (`--trust`).
 */
export async function confirm(ctx: Ctx, yes: boolean | undefined, question: string, flag = "--yes"): Promise<boolean> {
  if (yes) return true;
  if (!ctx.io.isTTY) throw new UsageError(`${question} ${flag} to proceed without a terminal`);
  const a = (await ctx.io.prompt(`${question} [y/N] `)).trim().toLowerCase();
  const ok = a === "y" || a === "yes";
  if (!ok) ctx.io.err("nothing done");
  return ok;
}

/**
 * The client for a command an agent's turn may run too. In a turn it goes with the turn's run token
 * (`SPACE_RUN_TOKEN`) to the Space that started it, so the person's switches hold there
 * (docs/permissions.md#switches); for any other Space that one is asked first, by the switch `machines`.
 * Either request may wait a minute for the person's answer.
 */
export async function turnClient(ctx: Ctx): Promise<Client> {
  const base = await ctx.client();
  const token = ctx.io.env.SPACE_RUN_TOKEN?.trim();
  if (!token) return base;
  const own = ctx.io.env.SPACE_API_URL?.trim().replace(/\/+$/, "") || base.url;
  const turn = new Client({ ...base.target, url: own, token }, ctx.io.fetch);
  if (sameSpace(own, base.url)) return turn;
  await turn.post("/api/permissions/elsewhere", { url: base.url }, { timeoutMs: 180_000 });
  return base;
}

/** One line on stderr before a request that takes a while, so the wait is not silent; `-q` drops it. */
export function progress(ctx: Ctx, line: string): void {
  if (!ctx.flags.quiet) ctx.io.err(line);
}

/** The app a command acts as: `--app`, then `SPACE_APP` (set inside a task). */
export function appOf(ctx: Ctx, flag: string | undefined, required = true): string | undefined {
  const app = flag?.trim() || ctx.io.env.SPACE_APP?.trim();
  if (!app && required) throw new UsageError("--app is required (or run inside a task, where SPACE_APP is set)");
  return app || undefined;
}

