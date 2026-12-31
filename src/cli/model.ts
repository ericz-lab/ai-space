import { ModelStore, importCalls } from "../space/model/index.ts";
import { need, noMore, parseArgs, parseCount, parseDuration } from "./args.ts";
import { appOf } from "./common.ts";
import { ago, duration, tokens, until, usd, when } from "./output.ts";
import { type Ctx, type Noun, UsageError } from "./types.ts";

/** `space model`: the model service's usage ledger, status, one call, and the offline import. */

type Totals = { calls: number; errors: number; inputTokens: number; cacheWriteTokens: number; cacheReadTokens: number; outputTokens: number; tokens: number; costUsd: number; durationMs: number };
type Usage = {
  window: string;
  since: string;
  backend: string;
  totals: Totals;
  byApp: (Totals & { app: string })[];
  byTag: (Totals & { app: string; tag: string; model: string })[];
  byModel: (Totals & { model: string })[];
  byRuntime: (Totals & { runtime: string; model: string })[];
  history: { firstAt?: string; totals: Totals };
};

const totalsColumns = <R extends Totals>() => [
  { title: "calls", get: (r: R) => r.calls, align: "right" as const },
  { title: "errors", get: (r: R) => r.errors || "", align: "right" as const },
  { title: "input", get: (r: R) => tokens(r.inputTokens), align: "right" as const },
  { title: "cache r/w", get: (r: R) => `${tokens(r.cacheReadTokens)}/${tokens(r.cacheWriteTokens)}`, align: "right" as const },
  { title: "output", get: (r: R) => tokens(r.outputTokens), align: "right" as const },
  { title: "cost", get: (r: R) => usd(r.costUsd), align: "right" as const },
  { title: "time", get: (r: R) => duration(Math.round(r.durationMs / Math.max(1, r.calls))) + "/call", align: "right" as const },
];

const usage = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { window: { kind: "value", alias: "w" }, app: { kind: "value" }, by: { kind: "value" } });
  noMore(positional, 0);
  const q = new URLSearchParams();
  if (flags.window) q.set("window", flags.window);
  if (flags.app) q.set("app", flags.app);
  const c = await ctx.client();
  const u = await c.get<Usage>(`/api/model/usage${q.size ? `?${q}` : ""}`);
  if (ctx.flags.json) return ctx.print.data(u), 0;
  const t = u.totals;
  ctx.print.line(`last ${u.window}${flags.app ? ` · ${flags.app}` : ""}: ${t.calls} calls, ${t.errors} errors, ${tokens(t.tokens)} tokens, ${usd(t.costUsd)}` + (u.history.firstAt ? ` · all time since ${when(u.history.firstAt).slice(0, 10)}: ${u.history.totals.calls} calls, ${usd(u.history.totals.costUsd)}` : ""));
  ctx.print.line("");
  const by = flags.by ?? "app";
  if (by === "app") ctx.print.table(u.byApp, [{ title: "app", get: (r) => r.app }, ...totalsColumns()], "no calls in the window");
  else if (by === "tag") ctx.print.table(u.byTag, [{ title: "app", get: (r) => r.app }, { title: "tag", get: (r) => r.tag }, { title: "model", get: (r) => r.model }, ...totalsColumns()], "no calls in the window");
  else if (by === "model") ctx.print.table(u.byModel, [{ title: "model", get: (r) => r.model }, ...totalsColumns()], "no calls in the window");
  else if (by === "runtime") ctx.print.table(u.byRuntime, [{ title: "runtime", get: (r) => r.runtime }, { title: "model", get: (r) => r.model }, ...totalsColumns()], "no calls in the window");
  else throw new UsageError("--by must be app, tag, model or runtime");
  return 0;
};

type Call = { id: number; app: string; tag: string; model: string; runtime: string; status: string; error?: string; startedAt: string; durationMs: number; usage?: { inputTokens?: number; outputTokens?: number }; costUsd?: number };

const calls = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { app: { kind: "value" }, tag: { kind: "value" }, limit: { kind: "value", alias: "n" } });
  noMore(positional, 0);
  const q = new URLSearchParams({ limit: String(parseCount(flags.limit, 30, "--limit")) });
  if (flags.app) q.set("app", flags.app);
  if (flags.tag) q.set("tag", flags.tag);
  const c = await ctx.client();
  const res = await c.get<{ calls: Call[] }>(`/api/model/calls?${q}`);
  if (ctx.flags.json) return ctx.print.data(res), 0;
  const now = Date.now();
  ctx.print.table(res.calls, [
    { title: "when", get: (r) => ago(r.startedAt, now) },
    { title: "app", get: (r) => r.app },
    { title: "tag", get: (r) => r.tag },
    { title: "model", get: (r) => r.model },
    { title: "runtime", get: (r) => r.runtime },
    { title: "status", get: (r) => r.status },
    { title: "in/out", get: (r) => `${tokens(r.usage?.inputTokens ?? 0)}/${tokens(r.usage?.outputTokens ?? 0)}`, align: "right" },
    { title: "cost", get: (r) => usd(r.costUsd), align: "right" },
    { title: "time", get: (r) => duration(r.durationMs), align: "right" },
    { title: "error", get: (r) => (r.error ?? "").slice(0, 60) },
  ]);
  return 0;
};

type Cell = { machine: string; runtime: string; limitedUntil?: string; restKind?: string; restSaid?: boolean; lastLimit?: { kind: string; at: string; until: string; said?: boolean } };

const status = async (ctx: Ctx, argv: string[]) => {
  noMore(parseArgs(argv, {}).positional, 0);
  const c = await ctx.client();
  const s = await c.get<{ backend: string; runtimes: { name: string; kind: string; backend: string; capabilities: Record<string, boolean>; default: boolean }[]; machines?: Cell[]; maxConcurrency: number; running: number; waiting: number }>("/api/model/status");
  if (ctx.flags.json) return ctx.print.data(s), 0;
  ctx.print.line(`${s.running} running, ${s.waiting} waiting, cap ${s.maxConcurrency}`);
  ctx.print.line("");
  ctx.print.table(s.runtimes, [
    { title: "runtime", get: (r) => r.name + (r.default ? " *" : "") },
    { title: "kind", get: (r) => r.kind },
    { title: "backend", get: (r) => r.backend },
    { title: "can", get: (r) => Object.entries(r.capabilities).filter(([, v]) => v).map(([k]) => k).join(", ") },
  ]);
  // Each runtime that met an account or plan limit: whether it rests now, and the last limit it met (docs/model-machines.md#status).
  const limited = (s.machines ?? []).filter((m) => m.limitedUntil || m.lastLimit);
  if (limited.length) {
    const now = Date.now();
    ctx.print.line("");
    ctx.print.table(limited, [
      { title: "runtime", get: (m) => (m.machine ? `${m.machine}:${m.runtime}` : m.runtime) },
      { title: "now", get: (m) => (m.limitedUntil && Date.parse(m.limitedUntil) > now ? `resting ${until(m.limitedUntil, now)}${m.restKind ? ` (${m.restKind}${m.restSaid ? ", as the runtime said" : ""})` : ""}` : "ready") },
      { title: "last limit", get: (m) => (m.lastLimit ? `${m.lastLimit.kind} ${ago(m.lastLimit.at, now)}` : "") },
      { title: "rested until", get: (m) => (m.lastLimit ? when(m.lastLimit.until) + (m.lastLimit.said ? " (as the runtime said)" : "") : "") },
    ]);
  }
  return 0;
};

type Budget = { app?: string; tokens?: number; costUsd?: number; timezone: string; day: string; resetsAt: string; used: { tokens: number; costUsd: number; calls: number }; exceeded?: "tokens" | "cost" };

/** `2M`, `500k`, `1.5m`, `2000000` → a whole number of tokens. */
function parseTokens(raw: string): number {
  const m = /^(\d+(?:\.\d+)?)([kmb])?$/i.exec(raw.trim().replaceAll(",", "").replaceAll("_", ""));
  const unit = { "": 1, k: 1e3, m: 1e6, b: 1e9 }[(m?.[2] ?? "").toLowerCase() as "" | "k" | "m" | "b"];
  const n = m ? Math.round(Number(m[1]) * unit) : Number.NaN;
  if (!Number.isSafeInteger(n) || n < 1) throw new UsageError(`--tokens takes a count such as 500k, 2M or 2000000, not ${raw}`);
  return n;
}

const pct = (used: number, limit: number) => ` (${Math.floor((used / limit) * 100)}%)`;

/** `space model budget [ls] | set APP|--space … | clear APP|--space`: daily budgets (docs/model.md#budgets). */
const budget = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { space: { kind: "bool" }, tokens: { kind: "value" }, usd: { kind: "value" }, tz: { kind: "value" } });
  const action = positional[0] ?? "ls";
  const c = await ctx.client();
  const scopeOf = () => {
    const app = positional[1];
    noMore(positional, 2);
    if (Boolean(flags.space) === Boolean(app)) throw new UsageError("name an APP or --space (the budget over every app)");
    return { app, path: app ? `/api/model/budgets/apps/${encodeURIComponent(app)}` : "/api/model/budgets/space", name: app ?? "the Space" };
  };
  if (action === "ls") {
    noMore(positional, 1);
    const r = await c.get<{ budgets: Budget[] }>("/api/model/budgets");
    if (ctx.flags.json) return ctx.print.data(r), 0;
    const now = Date.now();
    ctx.print.table(r.budgets, [
      { title: "budget", get: (b) => b.app ?? "(space)" },
      { title: "tokens", get: (b) => (b.tokens !== undefined ? `${tokens(b.used.tokens)} of ${tokens(b.tokens)}${pct(b.used.tokens, b.tokens)}` : tokens(b.used.tokens)), align: "right" },
      { title: "cost", get: (b) => (b.costUsd !== undefined ? `${usd(b.used.costUsd)} of ${usd(b.costUsd)}${pct(b.used.costUsd, b.costUsd)}` : usd(b.used.costUsd)), align: "right" },
      { title: "calls", get: (b) => b.used.calls, align: "right" },
      { title: "day", get: (b) => `${b.day} ${b.timezone}` },
      { title: "resets", get: (b) => until(b.resetsAt, now) },
      { title: "state", get: (b) => (b.exceeded ? "used up: calls refused" : "") },
    ], "no budgets: apps' calls are not capped (space model budget set APP --tokens 2M --tz ZONE)");
    return 0;
  }
  if (action === "set") {
    const scope = scopeOf();
    if (!flags.tokens && !flags.usd) throw new UsageError("set takes --tokens, --usd or both");
    const costUsd = flags.usd === undefined ? undefined : Number(flags.usd.replace(/^\$/, ""));
    if (costUsd !== undefined && !(Number.isFinite(costUsd) && costUsd > 0)) throw new UsageError(`--usd takes an amount above 0 such as 5 or 0.5, not ${flags.usd}`);
    let tz = flags.tz;
    if (!tz) {
      // A day is a day in a zone (docs/time.md): an existing budget keeps its own; a new one is told it.
      const existing = (await c.get<{ budgets: Budget[] }>("/api/model/budgets")).budgets.find((b) => (b.app ?? undefined) === scope.app);
      if (!existing) throw new UsageError("--tz ZONE is required for a new budget: its day is a day in that zone (Asia/Seoul, America/New_York, UTC)");
      tz = existing.timezone;
    }
    const r = await c.json<{ budget: Budget }>("PUT", scope.path, { tokens: flags.tokens ? parseTokens(flags.tokens) : null, costUsd: costUsd ?? null, timezone: tz });
    if (ctx.flags.json) return ctx.print.data(r), 0;
    const b = r.budget;
    const limits = [b.tokens !== undefined ? `${tokens(b.tokens)} tokens` : "", b.costUsd !== undefined ? usd(b.costUsd) : ""].filter(Boolean).join(" and ");
    ctx.print.line(`${scope.name}: at most ${limits} a day (${b.timezone}); today ${b.day}: ${tokens(b.used.tokens)} tokens, ${usd(b.used.costUsd)}${b.exceeded ? ", used up: calls are refused until " + when(b.resetsAt) : ""}`);
    return 0;
  }
  if (action === "clear") {
    const scope = scopeOf();
    const r = await c.delete<{ removed: boolean }>(scope.path);
    if (ctx.flags.json) return ctx.print.data(r), 0;
    ctx.print.line(r.removed ? `${scope.name}: budget removed` : `${scope.name} had no budget`);
    return 0;
  }
  throw new UsageError(`budget ls, set or clear, not ${action}`);
};

const run = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { app: { kind: "value" }, model: { kind: "value", alias: "m" }, tag: { kind: "value" }, system: { kind: "value" }, mode: { kind: "value" }, timeout: { kind: "value" } });
  let prompt = positional.join(" ").trim();
  if (prompt === "-") prompt = (await ctx.io.stdin()).trim();
  if (!prompt) throw new UsageError("PROMPT is required (- reads it from stdin)");
  const c = await ctx.client();
  const asApp = Boolean(c.target.appToken) && !flags.app;
  const app = asApp ? undefined : appOf(ctx, flags.app);
  if (flags.mode && flags.mode !== "slim" && flags.mode !== "full") throw new UsageError("--mode must be slim or full");
  const body = { prompt, ...(flags.mode ? { mode: flags.mode } : {}), ...(app ? { app } : {}), ...(flags.model ? { model: flags.model } : {}), ...(flags.tag ? { tag: flags.tag } : {}), ...(flags.system ? { system: flags.system } : {}), ...(flags.timeout ? { timeoutMs: parseDuration(flags.timeout, "--timeout") } : {}) };
  if (ctx.flags.json) {
    const res = await c.json("POST", "/api/model/run", body, { asApp, timeoutMs: 15 * 60_000, accept: [429, 502] });
    ctx.print.data(res);
    return (res as { ok?: boolean }).ok ? 0 : 1;
  }
  let failed: string | undefined;
  for await (const ev of c.events("POST", "/api/model/run", { ...body, stream: true }, { asApp })) {
    if (ev.event === "delta") ctx.io.write((JSON.parse(ev.data) as { text: string }).text);
    else if (ev.event === "error") failed = (JSON.parse(ev.data) as { error: string }).error;
    else if (ev.event === "done") ctx.io.write("\n");
  }
  if (failed) {
    ctx.io.err(`space: model run: ${failed}`);
    return 1;
  }
  return 0;
};

const importCmd = async (ctx: Ctx, argv: string[]) => {
  const { positional } = parseArgs(argv, {});
  const app = need(positional, 0, "APP");
  const file = need(positional, 1, "FILE");
  noMore(positional, 2);
  const { config } = await ctx.workspace();
  const store = new ModelStore(config.dbPath, { retentionDays: config.model.retentionDays });
  try {
    const r = importCalls(store, app, await Bun.file(file).text());
    if (ctx.flags.json) ctx.print.data({ ok: true, app, ...r });
    else ctx.print.line(`${app}: read ${r.read}, imported ${r.imported}, skipped ${r.skipped} already present`);
    return 0;
  } finally {
    store.close();
  }
};

export const modelNoun: Noun = {
  name: "model",
  summary: "model calls: usage by app and model, recent calls, runtimes, budgets, one call, import",
  verbs: {
    usage: { usage: "[--window 5h|24h|7d|30d] [--app APP] [--by app|tag|model|runtime]", summary: "the ledger's sums, the panel's Model usage numbers", run: usage },
    calls: { usage: "[--app APP] [--tag TAG] [-n 30]", summary: "recent calls, newest first", run: calls },
    status: { usage: "", summary: "runtimes, concurrency, calls in flight, each runtime's rest and last limit", run: status },
    budget: { usage: "[ls] | set APP|--space [--tokens N] [--usd X] [--tz ZONE] | clear APP|--space", summary: "daily budgets per app and for the Space: what is used today, set one, remove one", run: budget },
    run: { usage: "[--app APP] [--model M] [--tag T] [--mode slim|full] [--system S] [--timeout 10m] PROMPT…|-", summary: "one call, the answer streamed to stdout (PROMPT - reads stdin)", run: run },
    import: { usage: "APP FILE.jsonl", summary: "add an app's own call history to the ledger (offline, on this machine)", run: importCmd },
  },
};
