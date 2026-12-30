import { answers, before, goldenFile } from "./testing-golden.ts";

// `space task`: transcripts in __golden__/task.txt.
const g = goldenFile(import.meta.path);

const ID = "11111111-2222-3333-4444-555555555555";
const task = (over: Record<string, unknown> = {}, state: Record<string, unknown> = {}) => ({
  id: ID,
  app: "notes",
  name: "digest",
  description: "the morning digest",
  source: "manifest",
  orphaned: false,
  enabled: true,
  schedule: { kind: "cron", expr: "0 7 * * *", tz: "Asia/Shanghai" },
  target: { kind: "http", method: "POST", url: "/digest" },
  timeoutMs: 600_000,
  triggers: [],
  state: { consecutiveErrors: 0, lastRunAt: before(5 * 3_600_000), lastStatus: "ok", lastDurationMs: 4200, nextRunAt: before(-19 * 3_600_000), ...state },
  ...over,
});
const tasks = [
  task(),
  task({ id: "22222222-2222-3333-4444-555555555555", name: "sync", schedule: { kind: "every", everyMs: 15 * 60_000 }, target: { kind: "command", command: "bun sync.ts" }, triggers: [{ event: "notes/saved" }, { event: "notes/deleted" }] }, { consecutiveErrors: 3, lastStatus: "error", lastError: "exit code 1", nextRunAt: before(2 * 60_000) }),
  task({ id: "33333333-2222-3333-4444-555555555555", app: "board", name: "digest", source: "api", enabled: false, schedule: { kind: "manual" }, target: { kind: "agent", runtime: "claude" }, triggers: [{ event: "board/posted" }] }, { lastRunAt: undefined, lastStatus: undefined, nextRunAt: undefined, runningAt: before(30_000) }),
  task({ id: "44444444-2222-3333-4444-555555555555", app: "gone", name: "old", orphaned: true, schedule: { kind: "at", at: "2026-04-01T00:00:00.000Z" } }, { consecutiveErrors: 1, lastStatus: "error" }),
];
const list = { status: 200, body: { tasks } };
const run = (over: Record<string, unknown> = {}) => ({ id: 7, taskId: ID, startedAt: before(60_000), endedAt: before(55_800), status: "ok", trigger: "schedule", output: "sent 3 mails\n\n", ...over });

g.case("ls: every task but the orphaned", ["task", "ls"], (t) => t.scripted.reply(list));
g.case("ls --all --app", ["task", "ls", "--all", "--app", "gone"], (t) => t.scripted.reply(list));
g.case("ls --failing", ["task", "ls", "--failing", "--all"], (t) => t.scripted.reply(list));
g.case("ls --json", ["task", "ls", "--app", "board", "--json"], (t) => t.scripted.reply(list));
g.case("ls takes no argument", ["task", "ls", "notes"]);

g.case("show: by app/name, with its runs", ["task", "show", "notes/digest"], (t) =>
  t.scripted.reply(list, { status: 200, body: { runs: [run(), run({ id: 6, status: "error", trigger: "manual", error: "HTTP 502", startedAt: Date.parse(before(26 * 3_600_000)), endedAt: before(26 * 3_600_000 - 95_000) })] } }),
);
g.case("show: by id, running, failing, no runs", ["task", "show", "22222222-2222-3333-4444-555555555555"], (t) =>
  t.scripted.reply({ status: 200, body: { task: { ...tasks[1], timeoutMs: undefined, description: undefined, state: { ...tasks[1]!.state, runningAt: before(10_000) } } } }, { status: 200, body: { runs: [] } }),
);
g.case("show: an orphaned task", ["task", "show", "gone/old"], (t) => t.scripted.reply(list, { status: 200, body: { runs: [] } }));
g.case("show: an API task whose app was uninstalled", ["task", "show", "gone/old"], (t) =>
  t.scripted.reply({ status: 200, body: { tasks: [{ ...tasks[3], source: "api" }] } }, { status: 200, body: { runs: [] } }));
g.case("show --json", ["task", "show", "sync", "--json"], (t) => t.scripted.reply(list, { status: 200, body: { runs: [] } }));
g.case("show: a bare name two apps have", ["task", "show", "digest"], (t) => t.scripted.reply(list));
g.case("show: an unknown task", ["task", "show", "notes/nope"], (t) => t.scripted.reply(list));
g.case("show: TASK is required", ["task", "show"]);
g.case("show: one TASK only", ["task", "show", "notes/digest", "notes/sync"]);
g.case("show: a last run without a status", ["task", "show", "gone/old"], (t) =>
  t.scripted.reply({ status: 200, body: { tasks: [{ ...tasks[3], state: { ...tasks[3]!.state, lastStatus: undefined } }] } }, { status: 200, body: { runs: [] } }),
);

g.case("runs: the history", ["task", "runs", "notes/digest", "-n", "2"], (t) => t.scripted.reply(list, { status: 200, body: { runs: [run(), run({ id: 6, status: "error", error: "x".repeat(120) })] } }));
g.case("runs --output: each run's output", ["task", "runs", "notes/digest", "--output"], (t) => t.scripted.reply(list, { status: 200, body: { runs: [run(), run({ id: 6, status: "error", error: "HTTP 502", output: "" })] } }));
g.case("runs: just now, a few seconds ago, a clock ahead", ["task", "runs", "notes/digest"], (t) =>
  t.scripted.reply(list, { status: 200, body: { runs: [run({ startedAt: before(0), endedAt: before(-290) }), run({ startedAt: before(3000), endedAt: before(1000) }), run({ startedAt: before(-5000), endedAt: before(-6000) })] } }),
);
g.case("runs: none yet", ["task", "runs", "board/digest"], (t) => t.scripted.reply(list, { status: 200, body: { runs: [] } }));
g.case("runs --json", ["task", "runs", "board/digest", "--json"], (t) => t.scripted.reply(list, { status: 200, body: { runs: [] } }));
g.case("runs: one TASK only", ["task", "runs", "a", "b"]);
g.case("runs -n must be a count", ["task", "runs", "board/digest", "-n", "0"], (t) => t.scripted.reply(list));

g.case("run: started", ["task", "run", "notes/digest"], (t) => t.scripted.reply(list, { status: 202, body: { started: true, task: tasks[0] } }));
g.case("run --json: started", ["task", "run", "notes/digest", "--json"], (t) => t.scripted.reply(list, { status: 202, body: { started: true } }));
g.case("run: not started", ["task", "run", "notes/digest"], (t) => t.scripted.reply(list, { status: 409, body: { started: false } }));
g.case("run --json: not started", ["task", "run", "notes/digest", "--json"], (t) => t.scripted.reply(list, { status: 409, body: { started: false } }));
g.case("run --wait: follows the run to ok", ["task", "run", "notes/digest", "--wait"], (t) =>
  t.scripted.reply(list, { status: 202, body: { started: true } }, { status: 200, body: { runs: [run({ startedAt: before(0), endedAt: before(-4200) })] } }),
);
g.case("run --wait: a failed run exits 1", ["task", "run", "notes/digest", "-w", "--timeout", "5m"], (t) =>
  t.scripted.reply(list, { status: 202, body: { started: true } }, { status: 200, body: { runs: [run({ startedAt: before(500), endedAt: before(-1000), status: "error", error: "HTTP 502", output: "" })] } }),
);
g.case("run --wait --json", ["task", "run", "notes/digest", "-w", "--json"], (t) =>
  t.scripted.reply(list, { status: 202, body: { started: true } }, { status: 200, body: { runs: [run({ startedAt: before(0), endedAt: before(0), output: undefined })] } }),
);
g.case("run --wait --json: a failed run exits 1", ["task", "run", "notes/digest", "-w", "--json"], (t) =>
  t.scripted.reply(list, { status: 202, body: { started: true } }, { status: 200, body: { runs: [run({ startedAt: before(0), endedAt: before(0), status: "error", output: undefined })] } }),
);

g.case("enable", ["task", "enable", "board/digest"], (t) => t.scripted.reply(list, { status: 200, body: { task: { ...tasks[2], enabled: true } } }));
g.case("disable", ["task", "disable", "notes/digest"], (t) => t.scripted.reply(list, { status: 200, body: { task: { ...tasks[0], enabled: false } } }));
g.case("enable --reset clears the override", ["task", "enable", "notes/digest", "--reset"], (t) => t.scripted.reply(list, { status: 200, body: { task: tasks[0] } }));
g.case("enable: one TASK only", ["task", "enable", "a", "b"]);
g.case("disable --json", ["task", "disable", "notes/digest", "--json"], (t) => t.scripted.reply(list, { status: 200, body: { task: { id: ID } } }));

const created = (over: Record<string, unknown>) => ({ status: 201, body: { task: task({ source: "api", ...over }) } });
g.case("create: a cron command task", ["task", "create", "--app", "notes", "--name", "nightly", "--cron", "0 3 * * *", "--tz", "UTC", "--command", "bun nightly.ts", "--cwd", "scripts", "--timeout", "20m", "--description", "the nightly job"], (t) => t.scripted.reply(created({ name: "nightly" })));
g.case("create: an every http task", ["task", "create", "--app", "notes", "--name", "ping", "--every", "15m", "--http", "/ping"], (t) => t.scripted.reply(created({ name: "ping", schedule: { kind: "every", everyMs: 900_000 } })));
g.case("create: at a time, GET", ["task", "create", "--app", "notes", "--name", "once", "--at", "2026-04-01T08:00:00Z", "--http", "/once", "--method", "GET"], (t) => t.scripted.reply(created({ name: "once", schedule: { kind: "at", at: "2026-04-01T08:00:00Z" }, state: { consecutiveErrors: 0 } })));
g.case("create: manual, from a JSON body on stdin", ["task", "create", "-", "--json"], (t) => {
  t.io.stdin = async () => '{"app":"notes","name":"by-hand","schedule":{"kind":"manual"},"target":{"kind":"command","command":"true"}}';
  t.scripted.reply(created({ name: "by-hand", schedule: { kind: "manual" } }));
});
g.case("create: manual by flags", ["task", "create", "--app", "notes", "--name", "by-hand", "--command", "true"], (t) => t.scripted.reply(created({ name: "by-hand", schedule: { kind: "manual" }, state: { consecutiveErrors: 0 } })));
g.case("create: --app and --name are required", ["task", "create", "--app", "notes", "--command", "true"]);
g.case("create: a target is required", ["task", "create", "--app", "notes", "--name", "x", "--every", "1h"]);
g.case("create: --every must be a duration", ["task", "create", "--app", "notes", "--name", "x", "--every", "often", "--command", "true"]);
g.case("create: --timeout must be a duration", ["task", "create", "--app", "notes", "--name", "x", "--command", "true", "--timeout", "long"]);
g.case("create: the body must be JSON", ["task", "create", "{not json"]);

g.case("rm: an API task, confirmed on the terminal", ["task", "rm", "board/digest"], (t) => {
  answers(t, "y");
  t.scripted.reply(list, { status: 200, body: { ok: true } });
});
g.case("rm: refused on the terminal", ["task", "rm", "board/digest"], (t) => {
  answers(t, "no");
  t.scripted.reply(list);
});
g.case("rm: an orphaned task, confirmed on the terminal", ["task", "rm", "gone/old"], (t) => {
  answers(t, "y");
  t.scripted.reply(list, { status: 200, body: { ok: true } });
});
g.case("help: the verbs", ["task", "help"]);
g.case("rm --yes: an orphaned manifest task", ["task", "rm", "gone/old", "--yes"], (t) => t.scripted.reply(list, { status: 200, body: { ok: true } }));
g.case("rm --json", ["task", "rm", "gone/old", "-y", "--json"], (t) => t.scripted.reply(list, { status: 200, body: { ok: true } }));
g.case("rm: without a terminal, --yes is needed", ["task", "rm", "board/digest"], (t) => t.scripted.reply(list));
g.case("rm: a manifest task stays", ["task", "rm", "notes/digest", "--yes"], (t) => t.scripted.reply(list));
