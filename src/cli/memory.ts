import { noMore, parseArgs } from "./args.ts";
import { confirm } from "./common.ts";
import { type Ctx, type Noun, UsageError } from "./types.ts";

/** `GET /api/memory` and `GET /api/memory/...` (src/space/agents/memory-api.ts), what the verbs show of them. */
type Scope = { scope: "shared" | "app"; app?: string; dir: string; files: number; agents: string[] };
type File = { name: string; size: number; modifiedAt: number; title: string; description: string; indexed: boolean; machine?: string };
/** `GET /api/memory/sync` (src/space/agents/memory-sync.ts `MemorySyncStatus`), what the verbs show of it. */
type SyncStatus = {
  hub: boolean;
  machine: string;
  dir: string;
  lastRunAt?: number;
  commit?: string;
  peers: { name: string; state: string; error?: string; at: number; pulled: number; pushed: number }[];
  held: { file: string; from: string; sha256: string; reasons: string[] }[];
  conflicts: { file: string; copy: string; machine: string }[];
};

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
    { title: "machine", get: (f) => f.machine || "-" },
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
  const r = await (await ctx.client()).json("PUT", `${base(app)}/${encodeURIComponent(name)}`, { text: await ctx.io.stdin() });
  if (ctx.flags.json) return ctx.print.data(r), 0;
  ctx.print.line(`wrote ${name}`);
  return 0;
};

/** `space memory rm FILE [--app A] [--yes]`: delete the file and its index line. */
const rm = async (ctx: Ctx, argv: string[]) => {
  const { name, app, flags } = one(argv, { yes: { kind: "bool" } });
  if (!(await confirm(ctx, flags.yes === true, `delete ${name} from the ${app ? `${app} app's` : "workspace"} memory?`))) return 1;
  const r = await (await ctx.client()).delete(`${base(app)}/${encodeURIComponent(name)}`);
  if (ctx.flags.json) return ctx.print.data(r), 0;
  ctx.print.line(`deleted ${name}`);
  return 0;
};

/** `space memory sync [--now]`: the workspace memory's sync with the peers, on the hub: peers, held-back files, conflicts. */
const sync = async (ctx: Ctx, argv: string[]) => {
  const p = parseArgs(argv, { now: { kind: "bool" } });
  noMore(p.positional, 0);
  const client = await ctx.client();
  const s = p.flags.now ? await client.post<SyncStatus>("/api/memory/sync", {}, { timeoutMs: 120_000 }) : await client.get<SyncStatus>("/api/memory/sync");
  if (ctx.flags.json) return ctx.print.data(s), 0;
  if (!s.hub) {
    ctx.print.line(`${s.machine || "this machine"} lists no peers: its memory (${s.dir}) is synced by the hub that lists it, if any`);
    return 0;
  }
  ctx.print.line(`${s.dir} on ${s.machine}, last round ${s.lastRunAt ? new Date(s.lastRunAt).toISOString() : "not yet"}${s.commit ? `, history at ${s.commit}` : ""}`);
  ctx.print.table(s.peers, [
    { title: "peer", get: (x) => x.name },
    { title: "state", get: (x) => x.state },
    { title: "in", get: (x) => String(x.pulled) },
    { title: "out", get: (x) => String(x.pushed) },
    { title: "error", get: (x) => x.error || "-" },
  ], "no peer synced yet");
  if (s.held.length) {
    ctx.print.line("held back (fix the file, add machine:, or `space memory approve FILE`):");
    ctx.print.table(s.held, [
      { title: "file", get: (h) => h.file },
      { title: "on", get: (h) => h.from },
      { title: "why", get: (h) => h.reasons.join("; ") },
    ]);
  }
  if (s.conflicts.length) {
    ctx.print.line("conflicts (merge the copy into the file, then delete the copy):");
    ctx.print.table(s.conflicts, [
      { title: "file", get: (c) => c.file },
      { title: "copy", get: (c) => c.copy },
      { title: "from", get: (c) => c.machine },
    ]);
  }
  return 0;
};

/** `space memory approve FILE`: let the held-back versions of a file travel as they are. */
const approve = async (ctx: Ctx, argv: string[]) => {
  const p = parseArgs(argv, {});
  const file = p.positional[0];
  if (!file) throw new UsageError("name the held-back file, as `space memory sync` lists it");
  noMore(p.positional, 1);
  const res = await (await ctx.client()).post<{ approved: number }>("/api/memory/sync/approve", { file });
  if (ctx.flags.json) return ctx.print.data(res), 0;
  ctx.print.line(`approved ${res.approved} version${res.approved === 1 ? "" : "s"} of ${file}; the next round syncs ${res.approved === 1 ? "it" : "them"}`);
  return 0;
};

export const memoryNoun: Noun = { name: "memory", summary: "the agents' long-term memory: the workspace's and each app's", verbs: {
  ls: { usage: "[--shared | --app APP]", summary: "the memory scopes, or one scope's files", run: ls },
  show: { usage: "FILE [--app APP]", summary: "print a memory file", run: show },
  write: { usage: "FILE [--app APP] < TEXT", summary: "write a memory file whole from stdin", run: write },
  rm: { usage: "FILE [--app APP] [--yes]", summary: "delete a memory file (MEMORY.md is generated again)", run: rm },
  sync: { usage: "[--now]", summary: "the workspace memory's sync with the peers: held-back files and conflicts", run: sync },
  approve: { usage: "FILE", summary: "let a held-back memory file travel to the other machines as it is", run: approve },
}, defaultVerb: "ls", bare: true };
