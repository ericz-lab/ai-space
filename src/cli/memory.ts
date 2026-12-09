import { noMore, parseArgs } from "./args.ts";
import { confirm } from "./common.ts";
import { type Ctx, type Noun, UsageError } from "./types.ts";

/** `GET /api/memory` and `GET /api/memory/...` (src/space/agents/memory-api.ts), what the verbs show of them. */
type Scope = { scope: "shared" | "app"; app?: string; dir: string; files: number; agents: string[] };
type File = { name: string; size: number; modifiedAt: number; title: string; description: string; indexed: boolean };

const SCOPE_FLAGS = { app: { kind: "value" as const } };

/** The scope's path under /api/memory: an app's with `--app`, else the workspace's. */
const base = (app: string | undefined) => (app ? `/api/memory/apps/${encodeURIComponent(app)}` : "/api/memory/shared");

const one = (argv: string[], extra: Record<string, { kind: "bool" }> = {}) => {
  const p = parseArgs(argv, { ...SCOPE_FLAGS, ...extra });
  const name = p.positional[0];
  if (!name) throw new UsageError("name the memory file, such as MEMORY.md");
  noMore(p.positional, 1);
  return { name, app: p.flags.app, flags: p.flags as Record<string, unknown> };
};

/** `space memory ls [--app A]`: every scope, or one scope's files (docs/app-spec.md#memory). */
const ls = async (ctx: Ctx, argv: string[]) => {
  const p = parseArgs(argv, { ...SCOPE_FLAGS, shared: { kind: "bool" } });
  noMore(p.positional, 0);
  const client = await ctx.client();
  if (!p.flags.app && !p.flags.shared) {
    const res = await client.get<{ scopes: Scope[] }>("/api/memory");
    if (ctx.flags.json) return ctx.print.data(res.scopes), 0;
    ctx.print.table(res.scopes, [
      { title: "scope", get: (s) => (s.scope === "shared" ? "shared" : `app ${s.app}`) },
      { title: "files", get: (s) => String(s.files) },
      { title: "agents", get: (s) => s.agents.join(",") || "-" },
      { title: "directory", get: (s) => s.dir },
    ]);
    return 0;
  }
  const res = await client.get<{ dir: string; files: File[] }>(base(p.flags.app));
  if (ctx.flags.json) return ctx.print.data(res), 0;
  ctx.print.line(res.dir);
  ctx.print.table(res.files, [
    { title: "file", get: (f) => f.name },
    { title: "title", get: (f) => f.title || "-" },
    { title: "indexed", get: (f) => (f.indexed ? "yes" : "no") },
    { title: "size", get: (f) => String(f.size) },
    { title: "modified", get: (f) => new Date(f.modifiedAt).toISOString() },
  ], "no memories yet");
  return 0;
};

/** `space memory show FILE [--app A]`: the file's text as it is. */
const show = async (ctx: Ctx, argv: string[]) => {
  const { name, app } = one(argv);
  const res = await (await ctx.client()).get<{ text: string }>(`${base(app)}/${encodeURIComponent(name)}`);
  if (ctx.flags.json) return ctx.print.data(res), 0;
  ctx.io.write(res.text.endsWith("\n") || !res.text ? res.text : `${res.text}\n`);
  return 0;
};

/** `space memory write FILE [--app A] < text`: write the file whole from stdin. */
const write = async (ctx: Ctx, argv: string[]) => {
  const { name, app } = one(argv);
  if (ctx.io.isTTY) throw new UsageError("pipe the file's text on stdin");
  await (await ctx.client()).json("PUT", `${base(app)}/${encodeURIComponent(name)}`, { text: await ctx.io.stdin() });
  ctx.print.line(`wrote ${name}`);
  return 0;
};

/** `space memory rm FILE [--app A] [--yes]`: delete the file and its index line. */
const rm = async (ctx: Ctx, argv: string[]) => {
  const { name, app, flags } = one(argv, { yes: { kind: "bool" } });
  if (!(await confirm(ctx, flags.yes === true, `delete ${name} from the ${app ? `${app} app's` : "workspace"} memory?`))) return 1;
  await (await ctx.client()).delete(`${base(app)}/${encodeURIComponent(name)}`);
  ctx.print.line(`deleted ${name}`);
  return 0;
};

export const memoryNoun: Noun = { name: "memory", summary: "the agents' long-term memory: the workspace's and each app's", verbs: {
  ls: { usage: "[--shared | --app APP]", summary: "the memory scopes, or one scope's files", run: ls },
  show: { usage: "FILE [--app APP]", summary: "print a memory file", run: show },
  write: { usage: "FILE [--app APP] < TEXT", summary: "write a memory file whole from stdin", run: write },
  rm: { usage: "FILE [--app APP] [--yes]", summary: "delete a memory file and its line in MEMORY.md", run: rm },
}, defaultVerb: "ls", bare: true };
