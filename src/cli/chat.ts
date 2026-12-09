import { ChatStore, importThreads } from "../space/chat/index.ts";
import { need, noMore, parseArgs, parseCount } from "./args.ts";
import { appOf } from "./common.ts";
import { ago } from "./output.ts";
import { type Ctx, type Noun, UsageError } from "./types.ts";

/**
 * `space chat`: an app's threads, the offline import of its own conversations, and a search over the
 * agents' sessions (docs/sessions.md#search).
 */

type Thread = { id: number; scope: string; title: string; createdAt: string; updatedAt: string };

const ls = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { app: { kind: "value" }, scope: { kind: "value" }, limit: { kind: "value", alias: "n" } });
  noMore(positional, 0);
  const c = await ctx.client();
  const asApp = Boolean(c.target.appToken) && !flags.app;
  if (!flags.scope) throw new UsageError("--scope is required (threads live per app and scope, e.g. note:12 or calendar)");
  const q = new URLSearchParams({ limit: String(parseCount(flags.limit, 30, "--limit")), scope: flags.scope });
  if (!asApp) q.set("app", appOf(ctx, flags.app)!);
  const res = await c.get<{ threads: Thread[] }>(`/api/chat/threads?${q}`, { asApp });
  if (ctx.flags.json) return ctx.print.data(res), 0;
  const now = Date.now();
  ctx.print.table(res.threads, [
    { title: "id", get: (t) => t.id, align: "right" },
    { title: "scope", get: (t) => t.scope },
    { title: "title", get: (t) => t.title },
    { title: "updated", get: (t) => ago(t.updatedAt, now) },
  ], "no threads");
  return 0;
};

type Hit = { agent: string; sid: string; title: string; ts: number; runtime: string | null; seq: number; role: "user" | "ai"; snippet: string };

/** `space chat search WORDS...`: messages of every agent's kept sessions that hold every word, best first. */
const search = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { agent: { kind: "value" }, limit: { kind: "value", alias: "n" } });
  const words = positional.join(" ").trim();
  if (!words) throw new UsageError("name the words to look for: space chat search WORDS...");
  const q = new URLSearchParams({ q: words, limit: String(parseCount(flags.limit, 20, "--limit")) });
  if (flags.agent) q.set("agent", flags.agent);
  const res = await (await ctx.client()).get<{ hits: Hit[] }>(`/api/sessions/search?${q}`);
  if (ctx.flags.json) return ctx.print.data(res), 0;
  const now = Date.now();
  ctx.print.table(res.hits, [
    { title: "agent", get: (h) => h.agent },
    { title: "session", get: (h) => h.sid },
    { title: "msg", get: (h) => h.seq, align: "right" },
    { title: "when", get: (h) => ago(new Date(h.ts).toISOString(), now) },
    { title: "text", get: (h) => `${h.role === "user" ? "you: " : ""}${h.snippet}` },
  ], "nothing found");
  return 0;
};

const importCmd = async (ctx: Ctx, argv: string[]) => {
  const { positional } = parseArgs(argv, {});
  const app = need(positional, 0, "APP");
  const file = need(positional, 1, "FILE");
  noMore(positional, 2);
  const { config } = await ctx.workspace();
  const store = new ChatStore(config.dbPath);
  try {
    const r = importThreads(store, app, await Bun.file(file).text());
    if (ctx.flags.json) ctx.print.data({ ok: true, app, ...r });
    else ctx.print.line(`${app}: read ${r.read}, imported ${r.imported} threads (${r.messages} messages), skipped ${r.skipped} already present`);
    return 0;
  } finally {
    store.close();
  }
};

export const chatNoun: Noun = {
  name: "chat",
  summary: "chat threads of an app, the import of its own conversations, and search over the agents' sessions",
  verbs: {
    search: { usage: "WORDS... [--agent APP/AGENT] [-n 20]", summary: "messages of every agent's sessions that hold every word (docs/sessions.md#search)", run: search },
    ls: { usage: "--app APP --scope S [-n 30]", summary: "threads of one scope, newest first", run: ls },
    import: { usage: "APP FILE.jsonl", summary: "add an app's own conversations (offline, on this machine)", run: importCmd },
  },
};
