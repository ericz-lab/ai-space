import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTemp } from "../space/testing.ts";
import { ensureWorkspace } from "../space/workspace.ts";
import { before, goldenFile } from "./testing-golden.ts";

// `space model`: transcripts in __golden__/model.txt.
const g = goldenFile(import.meta.path);

const totals = (calls: number, over: Record<string, number> = {}) => ({ calls, errors: 0, inputTokens: 1000 * calls, cacheWriteTokens: 0, cacheReadTokens: 500 * calls, outputTokens: 200 * calls, tokens: 1700 * calls, costUsd: 0.02 * calls, durationMs: 1500 * calls, ...over });
const usage = (over: Record<string, unknown> = {}) => ({
  window: "24h",
  since: before(24 * 3_600_000),
  backend: "space",
  totals: totals(5, { errors: 1, tokens: 1_234_567, costUsd: 0.005 }),
  byApp: [{ app: "notes", ...totals(3, { errors: 1 }) }, { app: "board", ...totals(2, { costUsd: 0.004, durationMs: 0 }) }, { app: "idle", ...totals(0) }],
  byTag: [{ app: "notes", tag: "summary", model: "haiku", ...totals(3) }],
  byModel: [{ model: "haiku", ...totals(5) }],
  byRuntime: [{ runtime: "claude", model: "haiku", ...totals(5) }],
  history: { firstAt: "2025-11-02T08:00:00.000Z", totals: totals(120) },
  ...over,
});
const reply = (body: unknown) => (t: { scripted: { reply: (r: { status: number; body: unknown }) => void } }) => t.scripted.reply({ status: 200, body });

g.case("usage: the totals line and the table by app", ["model", "usage"], reply(usage()));
g.case("usage --by tag --app --window", ["model", "usage", "--by", "tag", "--app", "notes", "-w", "7d"], reply(usage({ window: "7d", history: { totals: totals(0) } })));
g.case("usage --by model", ["model", "usage", "--by", "model"], reply(usage()));
g.case("usage --by runtime", ["model", "usage", "--by", "runtime"], reply(usage()));
g.case("usage: nothing in the window, by app", ["model", "usage"], reply(usage({ totals: totals(0), byApp: [], history: { totals: totals(0) } })));
g.case("usage: nothing in the window", ["model", "usage", "--by", "model"], reply(usage({ totals: totals(0), byModel: [], history: { totals: totals(0) } })));
g.case("usage --by something else", ["model", "usage", "--by", "day"], reply(usage()));
g.case("usage --json", ["model", "usage", "--json"], reply({ window: "24h", totals: totals(0) }));
g.case("usage takes no argument", ["model", "usage", "notes"]);

const call = (over: Record<string, unknown> = {}) => ({ id: 1, app: "notes", tag: "summary", model: "haiku", runtime: "claude", status: "ok", startedAt: before(4 * 60_000), durationMs: 2300, usage: { inputTokens: 1200, outputTokens: 80 }, costUsd: 0.003, ...over });
g.case("calls: newest first", ["model", "calls"], reply({ calls: [call(), call({ id: 2, status: "error", error: `runtime exited 1: ${"x".repeat(80)}`, usage: undefined, costUsd: undefined, durationMs: 61_000, startedAt: before(3 * 3_600_000) })] }));
g.case("calls --app --tag -n", ["model", "calls", "--app", "notes", "--tag", "summary", "-n", "5"], reply({ calls: [] }));
g.case("calls --json", ["model", "calls", "--json"], reply({ calls: [] }));
g.case("calls takes no argument", ["model", "calls", "notes"]);
g.case("calls -n must be a count", ["model", "calls", "-n", "many"]);

g.case("status: runtimes and the queue", ["model", "status"], reply({
  backend: "space",
  maxConcurrency: 4,
  running: 1,
  waiting: 2,
  runtimes: [
    { name: "claude", kind: "agent-cli", backend: "local", capabilities: { tools: true, images: true, stream: false }, default: true },
    { name: "deepseek", kind: "api", backend: "127.0.0.1:4000", capabilities: { tools: false }, default: false },
  ],
}));
g.case("status: each runtime's rest and last limit", ["model", "status"], reply({
  backend: "space",
  maxConcurrency: 4,
  running: 0,
  waiting: 0,
  runtimes: [{ name: "codex", kind: "codex-cli", backend: "local", capabilities: { complete: true }, default: true }],
  machines: [
    { machine: "", runtime: "codex", limitedUntil: before(-40 * 60_000), restKind: "quota", restSaid: true, lastLimit: { kind: "quota", at: before(5 * 60_000), until: before(-40 * 60_000), said: true } },
    { machine: "box", runtime: "codex", lastLimit: { kind: "rate", at: before(3 * 3_600_000), until: before(3 * 3_600_000 - 60_000) } },
    { machine: "", runtime: "claude" },
  ],
}));
g.case("status --json", ["model", "status", "--json"], reply({ running: 0 }));
g.case("status takes no argument", ["model", "status", "now"]);

const sse = (...events: [string, unknown][]) =>
  new Response(events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
g.case("run: the answer streamed", ["model", "run", "--app", "notes", "--tag", "ask", "-m", "haiku", "say", "hi"], (t) => t.scripted.reply(sse(["delta", { text: "Hel" }], ["delta", { text: "lo." }], ["done", {}])));
g.case("run: an error in the stream exits 1", ["model", "run", "--app", "notes", "hi"], (t) => t.scripted.reply(sse(["delta", { text: "par" }], ["error", { error: "model overloaded" }])));
g.case("run - reads the prompt from stdin", ["model", "run", "--app", "notes", "--system", "Be brief", "--mode", "slim", "--timeout", "90s", "-"], (t) => {
  t.io.stdin = async () => "  from stdin\n";
  t.scripted.reply(sse(["done", {}]));
});
g.case("run inside a task presents the app token", ["model", "run", "hello"], (t) => {
  t.io.env = { ...t.io.env, SPACE_APP_TOKEN: "app-token", SPACE_APP: "notes" };
  t.scripted.reply(sse(["done", {}]));
});
g.case("run outside a task names the app from SPACE_APP", ["model", "run", "hello"], (t) => {
  t.io.env = { ...t.io.env, SPACE_APP: "notes" };
  t.scripted.reply(sse(["done", {}]));
});
g.case("run --json: ok", ["model", "run", "--app", "notes", "--json", "--mode", "full", "hi"], reply({ ok: true, text: "hello" }));
g.case("run --json: a failed call exits 1", ["model", "run", "--app", "notes", "--json", "hi"], (t) => t.scripted.reply({ status: 502, body: { ok: false, error: "runtime exited 1" } }));
const budget = (over: Record<string, unknown> = {}) => ({ timezone: "Asia/Seoul", day: "2026-03-01", since: "2026-02-28T15:00:00.000Z", resetsAt: "2026-03-01T15:00:00.000Z", used: { tokens: 2_100_000, costUsd: 1.2, calls: 40 }, updatedAt: before(86400_000), ...over });
g.case("budget: today's figures", ["model", "budget"], reply({ budgets: [budget({ costUsd: 5, used: { tokens: 3_000_000, costUsd: 1.2, calls: 52 } }), budget({ app: "notes", tokens: 2_000_000, exceeded: "tokens" })] }));
g.case("budget: none", ["model", "budget", "ls"], reply({ budgets: [] }));
g.case("budget set: an app's tokens in its zone", ["model", "budget", "set", "notes", "--tokens", "2M", "--tz", "Asia/Seoul"], reply({ budget: budget({ app: "notes", tokens: 2_000_000, exceeded: "tokens" }) }));
g.case("budget set: the Space's, keeping its zone", ["model", "budget", "set", "--space", "--usd", "$5"], (t) => {
  t.scripted.reply({ status: 200, body: { budgets: [budget({ tokens: 9_000_000 })] } });
  t.scripted.reply({ status: 200, body: { budget: budget({ costUsd: 5, used: { tokens: 3_000_000, costUsd: 1.2, calls: 52 } }) } });
});
g.case("budget set: a new budget needs its zone", ["model", "budget", "set", "notes", "--usd", "1"], reply({ budgets: [] }));
g.case("budget set: an app or --space is required", ["model", "budget", "set", "--tokens", "2M", "--tz", "UTC"]);
g.case("budget clear: an app or --space is required", ["model", "budget", "clear"]);
g.case("budget set: limits are required", ["model", "budget", "set", "notes", "--tz", "UTC"]);
g.case("budget set: --tokens must be a count", ["model", "budget", "set", "notes", "--tokens", "lots", "--tz", "UTC"]);
g.case("budget set: an app or --space, not both", ["model", "budget", "set", "notes", "--space", "--tokens", "1k", "--tz", "UTC"]);
g.case("budget set: refused by the Server", ["model", "budget", "set", "nope", "--tokens", "1k", "--tz", "UTC"], (t) => t.scripted.reply({ status: 404, body: { ok: false, error: "unknown app: nope" } }));
g.case("budget clear", ["model", "budget", "clear", "notes"], reply({ ok: true, removed: true }));
g.case("budget clear: the Space had none", ["model", "budget", "clear", "--space"], reply({ ok: true, removed: false }));
g.case("budget: an unknown action", ["model", "budget", "raise"]);
g.case("run --json: a call past its budget exits 1", ["model", "run", "--app", "notes", "--json", "hi"], (t) => t.scripted.reply({ status: 429, body: { ok: false, error: "budget exceeded: the daily budget of notes is used up for 2026-03-01 (Asia/Seoul): 2100000 of 2000000 tokens; it resets at 2026-03-01T15:00:00.000Z" } }));
g.case("run: a call past its budget is refused before the stream", ["model", "run", "--app", "notes", "hi"], (t) => t.scripted.reply({ status: 429, body: { ok: false, error: "budget exceeded: the daily budget of notes is used up for 2026-03-01 (Asia/Seoul): 2100000 of 2000000 tokens; it resets at 2026-03-01T15:00:00.000Z" } }));
g.case("help: the verbs", ["model", "help"]);
g.case("run: a prompt is required", ["model", "run", "--app", "notes", "  "]);
g.case("run: an app is required outside a task", ["model", "run", "hello"]);
g.case("run --mode must be slim or full", ["model", "run", "--app", "notes", "--mode", "fast", "hi"]);
g.case("run --timeout must be a duration", ["model", "run", "--app", "notes", "--timeout", "soon", "hi"]);

// `import` works on this machine's ledger, without the Server: a workspace of its own.
let home: string;
beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "space-model-golden-"));
  g.mask(home, "<home>");
  // Made here, so the transcripts do not list what a new workspace holds.
  await ensureWorkspace(join(home, "space"), {});
  const line = (o: Record<string, unknown>) => JSON.stringify({ ts: "2026-02-01T10:00:00.000Z", tag: "summary", model: "haiku", backend: "ssh:box", ok: true, durationMs: 1200, inputTokens: 300, outputTokens: 40, ...o });
  await Bun.write(join(home, "calls.jsonl"), [line({}), "", line({ ts: "2026-02-01T10:05:00.000Z", ok: false, error: "timeout" })].join("\n"));
  await Bun.write(join(home, "bad.jsonl"), `${line({})}\n{"ts": 1}\n`);
});
afterAll(async () => {
  await removeTemp(home);
});
const env = () => ({ env: { SPACE_HOME: join(home, "space"), SPACE_API_TOKEN: "op-token" } });

test("import: twice, the second run skips what is there", async () => {
  const first = await g.run("import: a file of calls", ["model", "import", "notes", join(home, "calls.jsonl")], undefined, env());
  expect(first.code).toBe(0);
  await g.run("import: again, nothing new", ["model", "import", "notes", join(home, "calls.jsonl"), "--json"], undefined, env());
});
test("import: errors", async () => {
  await g.run("import: a malformed line imports nothing", ["model", "import", "notes", join(home, "bad.jsonl")], undefined, env());
  await g.run("import: APP and FILE are required", ["model", "import", "notes"], undefined, env());
  await g.run("import: APP is required", ["model", "import"], undefined, env());
  await g.run("import: an invalid app name", ["model", "import", "No Such", join(home, "calls.jsonl")], undefined, env());
});
