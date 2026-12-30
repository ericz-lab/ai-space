import { delegateName } from "../space/agents/delegation-view.ts";
import { need, noMore, parseArgs } from "./args.ts";
import { Client } from "./client.ts";
import { ago } from "./output.ts";
import { type Ctx, type Noun, UsageError } from "./types.ts";

/**
 * `space delegate` (docs/orders.md#routes-and-commands): an agent's turn hands work to a team member
 * or another agent, adds to it, stops it and looks at it. The turn's `SPACE_RUN_TOKEN` (and
 * `SPACE_API_URL`) come from its environment; `start` and `say` need it, `show`, `ls` and `stop`
 * also work with the operator's token.
 */

type Note = { seq: number; at: string; kind: string; text: string; taken?: boolean; readAt?: string | null; reason?: string };
type Delegation = { id: number; label: string; state: string; to: { agent: string; role: string; title: string; session: string | null; machine?: string; runId?: string | null }; unreachableSince?: string | null; permission: string; createdAt: string; endedAt: string | null; notes: Note[]; delivered: string | null; asking: string[]; race?: { id: number; lane: number; of: number; model: string } };
type RaceWorktree = { id: number; repoName: string; path: string; branch: string; baseRef: string; removed: boolean; stat: { files: number; additions: number; deletions: number; paths: { path: string; additions: number | null; deletions: number | null }[] } | null; error?: string };
type Racer = { lane: number; model: string; delegation: { id: number; label: string; state: string; session: string | null; asking: string[] }; report: string; worktreeName: string; worktrees: RaceWorktree[] };
type Race = { id: number; label: string; to: { agent: string; role: string; title: string }; models: string[]; state: string; createdAt: string; stoppedBy: string | null; delivered: string | null; picked: { delegation: number; by: string } | null; racers: Racer[] };

const MAX_BRIEF = 20_000;
/** A start answers after the person did, when the settings say to ask them first. */
const START_TIMEOUT_MS = 10 * 60_000;

/** The client with the turn's run token when there is one, else the operator's. */
async function client(ctx: Ctx, needToken: boolean): Promise<Client> {
  const base = await ctx.client();
  const token = ctx.io.env.SPACE_RUN_TOKEN?.trim();
  if (!token && needToken) throw new UsageError("SPACE_RUN_TOKEN is not set: only an agent's running turn can start a delegation or add to one");
  return token ? new Client({ ...base.target, token }, ctx.io.fetch) : base;
}

const idOf = (raw: string): number => {
  const id = Number(raw.replace(/^#/, ""));
  if (!Number.isInteger(id) || id <= 0) throw new UsageError(`${raw} is not a delegation's number`);
  return id;
};

const start = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { "brief-file": { kind: "value" }, brief: { kind: "value" }, continue: { kind: "value" }, image: { kind: "list" } });
  const to = need(positional, 0, "ROLE|AGENT");
  noMore(positional, 1);
  const brief = await briefOf(ctx, flags);
  const images = (flags.image ?? []).map((x) => {
    const n = Number(x.replace(/^#/, ""));
    if (!Number.isInteger(n) || n <= 0) throw new UsageError(`--image takes an order's number, not ${x}`);
    return n;
  });
  const c = await client(ctx, true);
  const r = await c.post<{ delegation: Delegation }>("/api/delegations", { to, brief, ...(flags.continue ? { continue: idOf(flags.continue) } : {}), ...(images.length ? { images } : {}) }, { timeoutMs: START_TIMEOUT_MS });
  if (ctx.flags.json) return ctx.print.data(r), 0;
  const d = r.delegation;
  if (d.unreachableSince && !d.to.runId) {
    ctx.print.line(`${d.label} started, not confirmed: ${d.to.machine} stopped answering, so it may run there already. Do not start it again: its result, or that it did not start, comes back to this conversation; end your turn now.`);
    return 0;
  }
  ctx.print.line(`${d.label} started: ${d.to.title || d.to.role} (${d.to.agent}), permission ${d.permission}. The result comes back to this conversation when it ends; end your turn now.`);
  return 0;
};

const say = async (ctx: Ctx, argv: string[]) => {
  const { positional } = parseArgs(argv, {});
  const id = idOf(need(positional, 0, "ID"));
  const message = positional.slice(1).join(" ").trim();
  if (!message) throw new UsageError("say what to add: space delegate say <id> \"<message>\"");
  const c = await client(ctx, true);
  const r = await c.post<{ ok: boolean; reason?: string; error?: string }>(`/api/delegations/${id}/steer`, { message });
  if (ctx.flags.json) return ctx.print.data(r), r.ok ? 0 : 1;
  if (r.ok) ctx.print.line(`Delegation #${id}: added to its running turn; it reads it after its current step.`);
  else if (r.reason === "unconfirmed") ctx.io.err(`Delegation #${id}: not confirmed: ${r.error ?? ""}`.trim());
  else ctx.io.err(`Delegation #${id}: not taken (${r.reason}): ${r.error ?? ""}`.trim());
  return r.ok ? 0 : 1;
};

const stop = async (ctx: Ctx, argv: string[]) => {
  const { positional } = parseArgs(argv, {});
  const id = idOf(need(positional, 0, "ID"));
  noMore(positional, 1);
  const c = await client(ctx, false);
  const r = await c.post<{ stopped: boolean; last: string; children?: number }>(`/api/delegations/${id}/stop`);
  if (ctx.flags.json) return ctx.print.data(r), 0;
  ctx.print.line(r.stopped ? `Delegation #${id} stopped. Files it changed stay changed. What it had said:` : `Delegation #${id} had already ended. Its result:`);
  ctx.print.line(r.last || "(nothing)");
  if (r.children) ctx.print.line(`${r.children} it had started still run${r.children === 1 ? "s" : ""}.`);
  return 0;
};

const show = async (ctx: Ctx, argv: string[]) => {
  const { positional } = parseArgs(argv, {});
  const id = idOf(need(positional, 0, "ID"));
  noMore(positional, 1);
  const c = await client(ctx, false);
  const r = await c.get<{ delegation: Delegation; tail: string[] }>(`/api/delegations/${id}`);
  if (ctx.flags.json) return ctx.print.data(r), 0;
  const d = r.delegation;
  const now = Date.now();
  ctx.print.line(`${d.label} → ${d.to.title || d.to.role} (${d.to.agent}): ${d.state}${d.asking.length ? ` — waiting for the person: ${d.asking.join("; ")}` : ""}${d.to.session ? ` · session ${d.to.session}` : ""} · started ${ago(d.createdAt, now)}`);
  for (const n of d.notes) {
    const mark = n.kind === "say" ? (n.reason === "unconfirmed" ? " (not confirmed: the machine's answer was lost)" : n.taken ? (n.readAt ? " (read)" : " (taken, not read yet)") : ` (not taken: ${n.reason})`) : "";
    ctx.print.line(`  ${n.seq}. ${n.kind}${mark}: ${n.text.length > 300 ? `${n.text.slice(0, 299)}…` : n.text}`);
  }
  if (r.tail.length) {
    ctx.print.line("  last steps:");
    for (const l of r.tail) ctx.print.line(`    ${l}`);
  }
  return 0;
};

/** The brief from `--brief-file` (`-`: stdin) or `--brief`, given once. */
async function briefOf(ctx: Ctx, flags: { "brief-file"?: string; brief?: string }): Promise<string> {
  if (!!flags["brief-file"] === !!flags.brief) throw new UsageError("give the brief once: --brief-file <path> (- for stdin) or --brief \"<text>\"");
  const brief = flags.brief ?? (flags["brief-file"] === "-" ? await ctx.io.stdin() : await Bun.file(flags["brief-file"]!).text().catch(() => {
    throw new UsageError(`cannot read the brief file ${flags["brief-file"]}`);
  }));
  if (!brief.trim()) throw new UsageError("the brief is empty");
  if (brief.length > MAX_BRIEF) throw new UsageError(`the brief is ${brief.length} characters; the limit is ${MAX_BRIEF}`);
  return brief;
}

const raceIdOf = (raw: string): number => {
  const id = Number(raw.replace(/^#/, ""));
  if (!Number.isInteger(id) || id <= 0) throw new UsageError(`${raw} is not a race's number`);
  return id;
};

const stat = (w: RaceWorktree) => (w.stat ? `${w.stat.files} file${w.stat.files === 1 ? "" : "s"} +${w.stat.additions} −${w.stat.deletions}` : `diff not read${w.error ? ` (${w.error})` : ""}`);

function printRace(ctx: Ctx, r: Race, full: boolean): void {
  const now = Date.now();
  const picked = r.picked ? ` · winner Delegation #${r.picked.delegation} (picked by the ${r.picked.by})` : "";
  ctx.print.line(`${r.label} → ${r.to.title || r.to.role} (${r.to.agent}) on ${r.models.join(", ")}: ${r.state}${r.stoppedBy ? ` by the ${r.stoppedBy}` : ""}${picked} · started ${ago(r.createdAt, now)}`);
  for (const x of r.racers) {
    const asking = x.delegation.asking.length ? ` — waiting for the person: ${x.delegation.asking.join("; ")}` : "";
    ctx.print.line(`  ${x.lane}. ${x.delegation.label} · ${x.model} · ${x.delegation.state}${asking}`);
    if (!x.worktrees.length) ctx.print.line(`     no worktree yet (to be ${x.worktreeName})`);
    for (const w of x.worktrees) ctx.print.line(`     worktree #${w.id} ${w.branch} at ${w.path}${w.removed ? " (removed)" : ""}: ${stat(w)}`);
    if (full && x.report.trim()) {
      const report = x.report.trim();
      ctx.print.line(`     report: ${(report.length > 600 ? `${report.slice(0, 599)}…` : report).replace(/\n/g, "\n       ")}`);
    }
  }
}

/**
 * `race ROLE --models A,B[,C] --brief-file -`, and `race show|stop|pick ID`: the same brief on two or
 * three models (docs/orders.md#race). A role named show, stop, pick or ls cannot be raced by name;
 * give its agent (`<app>/<agent>`) instead.
 */
const race = async (ctx: Ctx, argv: string[]) => {
  const sub = argv[0];
  if (sub === "show" || sub === "stop" || sub === "pick" || sub === "ls") {
    const { positional, flags } = parseArgs(argv.slice(1), { session: { kind: "value" } });
    const c = await client(ctx, false);
    if (sub === "ls") {
      noMore(positional, 0);
      const r = await c.get<{ races: Race[] }>(`/api/delegations/races${flags.session ? `?session=${encodeURIComponent(flags.session)}` : ""}`);
      if (ctx.flags.json) return ctx.print.data(r), 0;
      if (!r.races.length) ctx.print.line("no races");
      for (const x of r.races) printRace(ctx, x, false);
      return 0;
    }
    const id = raceIdOf(need(positional, 0, "ID"));
    if (sub === "show") {
      noMore(positional, 1);
      const r = await c.get<{ race: Race }>(`/api/delegations/races/${id}`);
      if (ctx.flags.json) return ctx.print.data(r), 0;
      printRace(ctx, r.race, true);
      return 0;
    }
    if (sub === "stop") {
      noMore(positional, 1);
      const r = await c.post<{ stopped: boolean; racers: { id: number; stopped: boolean; last: string }[] }>(`/api/delegations/races/${id}/stop`);
      if (ctx.flags.json) return ctx.print.data(r), 0;
      ctx.print.line(r.stopped ? `Race #${id} stopped. Files the racers changed stay changed; their worktrees stay.` : `Race #${id} had already ended.`);
      for (const x of r.racers) ctx.print.line(`  Delegation #${x.id}${x.stopped ? " stopped" : ""}: ${x.last || "(nothing)"}`);
      return 0;
    }
    const winner = idOf(need(positional, 1, "DELEGATION"));
    noMore(positional, 2);
    const r = await c.post<{ race: Race; winner: Racer; losers: Racer[] }>(`/api/delegations/races/${id}/pick`, { delegation: winner });
    if (ctx.flags.json) return ctx.print.data(r), 0;
    const where = (x: Racer) => (x.worktrees.length ? x.worktrees.map((w) => `#${w.id} ${w.path}`).join(", ") : "no worktree");
    ctx.print.line(`Race #${id}: ${r.winner.delegation.label} (${r.winner.model}) is the winner. Continue it with: space delegate start ${delegateName(r.race.to)} --continue ${r.winner.delegation.id} --brief-file - (open the pull request from ${where(r.winner)}).`);
    if (r.losers.length) ctx.print.line("The other racers' worktrees, for the person to remove (never removed by themselves):");
    for (const x of r.losers) ctx.print.line(`  ${x.delegation.label} (${x.model}): ${where(x)}`);
    return 0;
  }
  const { flags, positional } = parseArgs(argv, { models: { kind: "value" }, "brief-file": { kind: "value" }, brief: { kind: "value" } });
  const to = need(positional, 0, "ROLE|AGENT");
  noMore(positional, 1);
  if (!flags.models) throw new UsageError("name two or three models: --models runtime/tier,runtime/tier[,runtime/tier]");
  const models = flags.models.split(",").map((m) => m.trim()).filter(Boolean);
  if (models.length < 2 || models.length > 3) throw new UsageError(`a race takes two or three models, not ${models.length}`);
  const brief = await briefOf(ctx, flags);
  const c = await client(ctx, true);
  const r = await c.post<{ race: Race }>("/api/delegations/races", { to, models, brief }, { timeoutMs: START_TIMEOUT_MS });
  if (ctx.flags.json) return ctx.print.data(r), 0;
  const x = r.race;
  ctx.print.line(`${x.label} started: ${x.to.title || x.to.role} (${x.to.agent}) on ${x.models.join(", ")}: ${x.racers.map((y) => `${y.delegation.label} ${y.model}${y.delegation.state === "running" ? "" : ` (${y.delegation.state})`}`).join(", ")}. The results come back to this conversation together, as one message, when every racer has ended; end your turn now.`);
  return 0;
};

const ls = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { session: { kind: "value" } });
  noMore(positional, 0);
  const c = await client(ctx, false);
  const r = await c.get<{ delegations: Delegation[] }>(`/api/delegations${flags.session ? `?session=${encodeURIComponent(flags.session)}` : ""}`);
  if (ctx.flags.json) return ctx.print.data(r), 0;
  const now = Date.now();
  ctx.print.table(r.delegations, [
    { title: "id", get: (d) => d.id, align: "right" },
    { title: "to", get: (d) => delegateName(d.to) },
    { title: "state", get: (d) => d.state },
    { title: "race", get: (d) => (d.race ? `#${d.race.id} ${d.race.lane}/${d.race.of} ${d.race.model}` : "") },
    { title: "started", get: (d) => ago(d.createdAt, now) },
    { title: "brief", get: (d) => (d.notes[0]?.text ?? "").split("\n")[0]!.slice(0, 60) },
  ], "no delegations");
  return 0;
};

export const delegateNoun: Noun = {
  name: "delegate",
  summary: "hand work to a team member or another agent from an agent's turn, add to it, stop it (docs/orders.md)",
  verbs: {
    start: { usage: "ROLE|AGENT --brief-file PATH|- [--continue ID] [--image ORDER]...", summary: "start one (also --brief \"<text>\"); AGENT: [<machine>/]<app>/<agent>", run: start },
    say: { usage: "ID MESSAGE", summary: "add a message to the delegate's running turn", run: say },
    stop: { usage: "ID", summary: "stop the delegate's turn; prints what it had said", run: stop },
    show: { usage: "ID", summary: "the delegation's record and the delegate's last steps", run: show },
    ls: { usage: "[--session SID]", summary: "this conversation's delegations (the operator: every recent one)", run: ls },
    race: { usage: "ROLE|AGENT --models A,B[,C] --brief-file PATH|- | show ID | stop ID | pick ID DELEGATION | ls", summary: "the same brief on two or three models, each in its own worktree; the results come back together", run: race },
  },
};
