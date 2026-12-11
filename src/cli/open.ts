import { noMore, parseArgs } from "./args.ts";
import type { Ctx, Noun } from "./types.ts";

/** `space open`: the panel of the ai-space this command talks to, in the browser, or its address. */

/** The program that opens an address in the user's browser, when this session has a screen. */
export function opener(env: Record<string, string | undefined>, platform = process.platform, which: (name: string) => string | null = Bun.which): string[] | undefined {
  if (env.SSH_CONNECTION?.trim()) return undefined;
  if (platform === "darwin") return ["open"];
  if ((env.DISPLAY?.trim() || env.WAYLAND_DISPLAY?.trim()) && which("xdg-open")) return ["xdg-open"];
  return undefined;
}

const open = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { print: { kind: "bool" } });
  noMore(positional, 0);
  const c = await ctx.client();
  const url = `${c.url}/`;
  const cmd = flags.print ? undefined : opener(ctx.io.env);
  const opened = cmd ? (await Bun.spawn([...cmd, url], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited) === 0 : false;
  if (ctx.flags.json) ctx.print.data({ ok: true, url, opened });
  else ctx.print.line(url);
  if (!opened && !flags.print && !ctx.flags.json && ctx.io.env.SSH_CONNECTION?.trim()) {
    const port = new URL(url).port || "80";
    ctx.io.err(`over SSH the panel is on this machine's loopback; from your own computer: ssh -L ${port}:127.0.0.1:${port} <this machine>, then open ${url}`);
  }
  return 0;
};

export const openNoun: Noun = {
  name: "open",
  bare: true,
  summary: "open the panel in the browser, or print its address",
  defaultVerb: "run",
  verbs: { run: { usage: "[--print]", summary: "the panel of the ai-space this command talks to; --print only prints the address", run: open } },
};
