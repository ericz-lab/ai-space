import type { EngineName, RunResult } from "./types.ts";

/** The results as Markdown: what each engine passes, by feature and by task, what was missed, and what it took. */

const percent = (n: number, of: number) => (of ? `${Math.round((100 * n) / of)}%` : "–");
const sum = (rows: RunResult[], of: (r: RunResult) => number) => rows.reduce((n, r) => n + of(r), 0);
const mean = (rows: RunResult[], of: (r: RunResult) => number) => (rows.length ? sum(rows, of) / rows.length : 0);
const k = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(Math.round(n)));
const seconds = (ms: number) => `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
const cell = (text: string) => text.replace(/\s+/g, " ").replaceAll("|", "\\|");

/** Runs that say something about the engine: not the ones it lacks by design. */
const counted = (rows: RunResult[]) => rows.filter((r) => r.status !== "n/a");
const passed = (rows: RunResult[]) => rows.filter((r) => r.status === "pass").length;
/** Read from the vendor's cache, of all input tokens. */
const cached = (rows: RunResult[]) => percent(sum(rows, (r) => r.tokens.cacheRead), sum(rows, (r) => r.tokens.input + r.tokens.cacheRead + r.tokens.cacheWrite));

const score = (rows: RunResult[]) => {
  if (!rows.length) return "";
  const c = counted(rows);
  return c.length ? `${passed(c)}/${c.length}` : "n/a";
};

export function report(results: RunResult[]): string {
  const engines = [...new Set(results.map((r) => r.engine))];
  const of = (engine: EngineName, where: (r: RunResult) => boolean = () => true) => results.filter((r) => r.engine === engine && where(r));
  const order = <T>(pick: (r: RunResult) => T) => [...new Set(results.map(pick))];
  const table = (head: string[], rows: string[][]) => [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");

  const totals = table(["", ...engines], [
    ["version", ...engines.map((e) => [...new Set(of(e).map((r) => r.version))].join(", "))],
    ["model", ...engines.map((e) => [...new Set(of(e).map((r) => r.model))].join(", "))],
    ["runs passed", ...engines.map((e) => `${score(of(e))} (${percent(passed(counted(of(e))), counted(of(e)).length)})`)],
    ["P0 passed", ...engines.map((e) => score(of(e, (r) => r.priority === "P0")))],
    ["checks passed", ...engines.map((e) => {
      const all = counted(of(e)).flatMap((r) => r.checks);
      return `${all.filter((c) => c.ok).length}/${all.length}`;
    })],
    ["model calls per run", ...engines.map((e) => mean(counted(of(e)), (r) => r.modelCalls).toFixed(1))],
    ["tool calls per run", ...engines.map((e) => mean(counted(of(e)), (r) => r.toolCalls).toFixed(1))],
    ["input tokens per run", ...engines.map((e) => k(mean(counted(of(e)), (r) => r.tokens.input + r.tokens.cacheRead + r.tokens.cacheWrite)))],
    ["of them from the cache", ...engines.map((e) => cached(counted(of(e))))],
    ["output tokens per run", ...engines.map((e) => k(mean(counted(of(e)), (r) => r.tokens.output)))],
    ["time per run", ...engines.map((e) => seconds(mean(counted(of(e)), (r) => r.ms)))],
  ]);
  const features = table(["feature", ...engines], order((r) => r.feature).map((f) => [f, ...engines.map((e) => score(of(e, (r) => r.feature === f)))]));
  const tasks = table(
    ["task", ...engines.flatMap((e) => [e, "steps", "tokens in / out", "time"])],
    order((r) => r.task).map((t) => [t, ...engines.flatMap((e) => {
      const rows = of(e, (r) => r.task === t);
      const c = counted(rows);
      return c.length ? [score(rows), mean(c, (r) => r.modelCalls).toFixed(0), `${k(mean(c, (r) => r.tokens.input + r.tokens.cacheRead + r.tokens.cacheWrite))} / ${k(mean(c, (r) => r.tokens.output))}`, seconds(mean(c, (r) => r.ms))] : [score(rows), "", "", ""];
    })]),
  );
  const missed = results.filter((r) => r.status === "fail" || r.status === "error").map((r) =>
    [`- **${r.task}** (${r.engine}, run ${r.repeat})${r.note ? `: ${cell(r.note)}` : ""}`, ...r.checks.filter((c) => !c.ok).map((c) => `  - ${cell(c.name)}: ${cell(c.why ?? "")}`)].join("\n"));
  const lacking = results.filter((r) => r.status === "n/a").map((r) => `- ${r.task} (${r.engine}): ${cell(r.note ?? "")}`);
  const refused = results.filter((r) => r.refused.length).map((r) => `- ${r.task} (${r.engine}): ${r.refused.slice(0, 4).map((a) => `\`${cell(a).replaceAll("`", "'")}\``).join(", ")}`);
  const hosts = order((r) => r.blocked).flat();
  const left = results.filter((r) => r.leftovers.length).map((r) => `- ${r.task} (${r.engine}): ${r.leftovers.map((c) => `\`${cell(c).slice(0, 100)}\``).join(", ")}`);
  const section = (title: string, lines: string[]) => (lines.length ? [`## ${title}`, "", ...lines, ""] : []);
  return ["# Harness eval", "", totals, "", "## By feature", "", features, "", "## By task", "", tasks, "", ...section("Missed", missed), ...section("Not applicable", [...new Set(lacking)]), ...section("Approvals no task lists, refused", refused), ...section("Commands that outlived the engine", left), "## Other hosts asked for", "", hosts.length ? [...new Set(hosts)].join(", ") : "None: only the model was called.", ""].join("\n");
}
