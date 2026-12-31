#!/usr/bin/env bun
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import * as d from "../../src/space/decode.ts";
import { ended } from "./checks.ts";
import { drive, execIn } from "./driver.ts";
import { claudeEngine, spaceEngine, writeFiles, type Engine } from "./engines.ts";
import { resolveUpstream } from "./model.ts";
import { startRelay, type Relay } from "./relay.ts";
import { report } from "./report.ts";
import { missingPrograms } from "./sandbox.ts";
import { TASKS } from "./tasks/index.ts";
import type { CheckResult, EngineName, RunResult, Task } from "./types.ts";

/**
 * The eval of ai-space's own agent harness (docs/harness.md#the-eval): the same tasks with the same model
 * through `space harness` and through Claude Code.
 *
 *   bun scripts/harness-eval/run.ts --engine space,claude --tasks 'code-*' --repeat 3 --concurrency 6 --json out.json
 *
 * Results are kept in the JSON after every run: started again with the same file it goes on with what is
 * missing; `--redo <glob>` runs those again. The report is written beside it (`out.md`), and what an engine
 * said in a run that failed in `out-transcripts/`.
 */

const USAGE = `bun scripts/harness-eval/run.ts [--engine space,claude] [--tasks <glob,…>] [--repeat n] [--concurrency k]
  [--json out.json] [--redo <glob,…>] [--model provider/model] [--checkout <dir>] [--keep] [--list] [--report]
--checkout runs \`space\` from another checkout than this one; --keep leaves the work directories of failed runs; --list names the tasks; --report only writes the report again.`;

const results = d.array(d.object({
  task: d.string, feature: d.string, priority: d.string, engine: d.oneOf(["space", "claude"]), repeat: d.number, version: d.string, model: d.string,
  status: d.oneOf(["pass", "fail", "n/a", "error"]), note: d.optional(d.string),
  checks: d.array(d.object({ name: d.string, ok: d.boolean, why: d.optional(d.string) })),
  modelCalls: d.number, toolCalls: d.number, tokens: d.object({ input: d.number, output: d.number, cacheRead: d.number, cacheWrite: d.number }), ms: d.number,
  refused: d.array(d.string), blocked: d.array(d.string), leftovers: d.array(d.string), transcript: d.optional(d.string),
}));

export async function one(engine: Engine, task: Task, repeat: number, relay: Relay, opts: { version: string; model: string; transcripts: string; keep?: boolean }): Promise<RunResult> {
  const base = { task: task.id, feature: task.feature, priority: task.priority, engine: engine.name, repeat, version: opts.version, model: opts.model };
  const nothing = { checks: [], modelCalls: 0, toolCalls: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, ms: 0, refused: [], blocked: [], leftovers: [] };
  const lacks = task.lacks?.[engine.name];
  if (lacks) return { ...base, ...nothing, status: "n/a", note: lacks };
  let driven: Awaited<ReturnType<typeof drive>>;
  try {
    driven = await drive(engine, task, relay);
  } catch (e) {
    return { ...base, ...nothing, status: "error", note: (e as Error).message };
  }
  const { run, place } = driven;
  await writeFiles(place.dir, task.hidden ?? {});
  const checks: CheckResult[] = [];
  for (const c of [ended, ...task.checks]) {
    const outcome = await Promise.try(() => c.test(run)).catch((e: unknown) => `the check itself failed: ${(e as Error).message}`);
    checks.push(outcome === true ? { name: c.name, ok: true } : { name: c.name, ok: false, why: String(outcome) });
  }
  const pass = checks.every((c) => c.ok);
  let transcript: string | undefined;
  if (!pass) {
    transcript = join(opts.transcripts, `${task.id}-${engine.name}-${repeat}.jsonl`);
    await mkdir(opts.transcripts, { recursive: true });
    const files = (await execIn(place, "find . -type f -size -20k -not -path './.git/*' -not -path '*/__pycache__/*' | sort | head -40 | while read -r f; do echo \"=== $f\"; cat \"$f\"; done")).out;
    const lines = run.events.filter((e) => e.raw.type !== "stream_event" && e.raw.subtype !== "thinking_tokens").map((e) => JSON.stringify({ at: e.at, turn: e.turn, ...e.raw }));
    await Bun.write(transcript, `${[JSON.stringify({ checks: checks.filter((c) => !c.ok), asked: run.asked, calls: run.models.map(({ body: _, ...m }) => m) }), ...lines, JSON.stringify({ files })].join("\n")}\n`);
  }
  if (pass || !opts.keep) await driven.remove();
  const total = (of: (m: (typeof run.models)[number]) => number) => run.models.reduce((n, m) => n + of(m), 0);
  return {
    ...base, status: pass ? "pass" : "fail", checks, modelCalls: run.models.length, toolCalls: run.calls.length,
    tokens: { input: total((m) => m.usage.input), output: total((m) => m.usage.output), cacheRead: total((m) => m.usage.cacheRead), cacheWrite: total((m) => m.usage.cacheWrite) },
    ms: Math.round(run.turns.at(-1)?.endedAt ?? driven.ms), refused: run.asked.filter((a) => a.unlisted).map((a) => `${a.tool} ${JSON.stringify(a.input).slice(0, 160)}`),
    blocked: [...new Set(run.blocked)], leftovers: run.leftovers, ...(transcript ? { transcript } : {}),
  };
}

async function main(): Promise<number> {
  const { values: o } = parseArgs({ args: Bun.argv.slice(2), options: {
    engine: { type: "string", default: "space,claude" }, tasks: { type: "string", default: "*" }, repeat: { type: "string", default: "1" }, concurrency: { type: "string", default: "6" },
    json: { type: "string" }, redo: { type: "string" }, checkout: { type: "string" }, model: { type: "string", default: "new-api/deepseek-flash" }, keep: { type: "boolean" }, list: { type: "boolean" }, report: { type: "boolean" }, help: { type: "boolean", short: "h" },
  } });
  if (o.help) return console.log(USAGE), 0;
  const match = (globs: string) => (id: string) => globs.split(",").some((g) => new Bun.Glob(g.trim()).match(id));
  const tasks = TASKS.filter((t) => match(o.tasks)(t.id));
  if (!tasks.length) return console.error(`no task matches ${o.tasks}; --list names them`), 2;
  if (o.list) return tasks.forEach((t) => console.log(`${t.priority} ${t.id.padEnd(22)} ${t.expect}`)), 0;

  const missing = missingPrograms();
  if (missing.length && !o.report) return console.error(`the eval's sandbox needs ${missing.join(" and ")} on this machine`), 2;

  const json = o.json ? resolve(o.json) : undefined;
  const beside = (end: string) => (json ? json.replace(/(\.json)?$/, end) : undefined);
  const all: RunResult[] = json && (await Bun.file(json).exists()) ? d.decode(await Bun.file(json).text(), results, json).filter((r) => r.status !== "error" && !(o.redo && match(o.redo)(r.task) && o.engine.split(",").includes(r.engine))) : [];
  const save = async () => {
    const at = (r: RunResult) => TASKS.findIndex((t) => t.id === r.task);
    all.sort((a, b) => at(a) - at(b) || a.engine.localeCompare(b.engine) || a.repeat - b.repeat);
    if (json) await mkdir(dirname(json), { recursive: true }), await Bun.write(json, `${JSON.stringify(all, null, 1)}\n`), await Bun.write(beside(".md")!, report(all));
  };
  if (o.report) return await save(), console.log(report(all)), 0;

  const upstream = await resolveUpstream(o.model);
  const engines = o.engine.split(",").map((name): Engine => {
    if (name === "claude") return claudeEngine(upstream.model);
    if (name === "space") return spaceEngine(upstream.model, o.checkout ? resolve(o.checkout) : undefined);
    throw new Error(`no engine ${name}: space, claude`);
  });
  const versions = new Map<EngineName, string>(await Promise.all(engines.map(async (e) => [e.name, await e.version()] as const)));
  const todo = Array.from({ length: Number(o.repeat) }, (_, i) => i + 1).flatMap((repeat) => tasks.flatMap((task) => engines.map((engine) => ({ repeat, task, engine }))))
    .filter((j) => !all.some((r) => r.task === j.task.id && r.engine === j.engine.name && r.repeat === j.repeat));
  const relay = startRelay(upstream);
  // Through `exit`, where what was started for the runs is ended.
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => process.exit(130));
  console.log(`${todo.length} runs, ${all.length} already there, model ${o.model}`);
  let n = 0;
  await Promise.all(Array.from({ length: Math.min(Number(o.concurrency), todo.length) }, async () => {
    for (let job = todo.shift(); job; job = todo.shift()) {
      const r = await one(job.engine, job.task, job.repeat, relay, { version: versions.get(job.engine.name)!, model: o.model, transcripts: beside("-transcripts") ?? join("/tmp", "harness-eval-transcripts"), ...(o.keep ? { keep: true } : {}) });
      // Its result says nothing of the engine; started again with the same file the eval goes on here.
      if (relay.closed()) break;
      all.push(r);
      await save();
      console.log(`${String(++n).padStart(3)} ${r.status.padEnd(5)} ${r.engine.padEnd(6)} ${r.task.padEnd(22)} ${(r.ms / 1000).toFixed(0).padStart(4)} s ${String(r.modelCalls).padStart(3)} calls${r.checks.filter((c) => !c.ok).map((c) => `\n      - ${c.name}: ${(c.why ?? "").slice(0, 220)}`).join("")}${r.status === "error" ? `\n      ${r.note}` : ""}`);
    }
  }));
  relay.stop();
  if (relay.closed()) console.error(`Stopped: the model's account is not served any more. ${relay.closed()}`);
  if (!json) console.log(`\n${report(all)}`);
  return 0;
}

if (import.meta.main) process.exit(await main());
