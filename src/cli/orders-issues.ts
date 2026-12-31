import { need, noMore, parseArgs } from "./args.ts";
import { confirm } from "./common.ts";
import { until, when } from "./output.ts";
import { type Ctx, UsageError } from "./types.ts";

/**
 * `space orders from-issue` and `space orders issues` (docs/orders.md#issues): a topic from a GitHub
 * issue, and the repositories whose labelled issues open topics by themselves. The Space runs `gh` on its
 * machine (read only); nothing is written to GitHub.
 */

type TopicIssue = { url: string; repo: string; number: number; title?: string };
type FromIssue = { created: boolean; topic: { id: number; title: string; mode: string | null; issue?: TopicIssue }; order: { id: number; label: string } | null; issue: TopicIssue };

/** `space orders from-issue <url|owner/name#n> [--no-plan] [--to ROLE]`. */
export const fromIssueCmd = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { "no-plan": { kind: "bool" }, to: { kind: "value" } });
  const issue = need(positional, 0, "the issue: its link or owner/name#number");
  noMore(positional, 1);
  const c = await ctx.client();
  const r = await c.post<FromIssue>("/api/orders/from-issue", { issue, ...(flags["no-plan"] ? { plan: false } : {}), ...(flags.to ? { to: flags.to } : {}) }, { timeoutMs: 120_000 });
  if (ctx.flags.json) return ctx.print.data(r), 0;
  const label = `${r.issue.repo}#${r.issue.number}`;
  if (r.created) ctx.print.line(`Topic ${r.topic.id} "${r.topic.title}" opened from ${label}${r.topic.mode === "plan" ? " (plan mode)" : ""}${r.order ? `, ${r.order.label}` : ""}`);
  else ctx.print.line(`${label} already has topic ${r.topic.id} "${r.topic.title}"; nothing new opened`);
  return 0;
};

type Watch = { id: number; repo: string; label: string; plan: boolean; to: string | null; every: number; enabled: boolean; lastAt: string | null; nextAt: string | null; state: string | null; error: string; opened: number; seen: number };
type PollResult = { id: number; repo: string; state: string; error?: string; opened: { number: number; topic: number }[]; skipped: { number: number; reason: string }[]; waiting: number };

/** `space orders issues ls | add <owner/name> [--label L] [--no-plan] [--to ROLE] [--every MIN] [--disabled] | set ID ... | rm ID [--yes] | poll [ID]`. */
export const issuesCmd = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { label: { kind: "value" }, "no-plan": { kind: "bool" }, plan: { kind: "bool" }, to: { kind: "value" }, every: { kind: "value" }, disabled: { kind: "bool" }, enable: { kind: "bool" }, disable: { kind: "bool" }, yes: { kind: "bool" } });
  const action = need(positional, 0, "ls|add|set|rm|poll");
  const c = await ctx.client();
  const idAt = () => {
    const id = Number(need(positional, 1, "the watch's id"));
    noMore(positional, 2);
    if (!Number.isInteger(id) || id <= 0) throw new UsageError("the watch's id is a positive whole number");
    return id;
  };
  const every = () => {
    if (flags.every === undefined) return {};
    const n = Number(flags.every);
    if (!Number.isInteger(n)) throw new UsageError("--every is whole minutes");
    return { every: n };
  };
  const to = () => (flags.to === undefined ? {} : { to: flags.to === "director" ? null : flags.to });
  const line = (w: Watch) => `#${w.id} ${w.repo} · label ${w.label} · ${w.plan ? "plan mode" : "no plan mode"} · to ${w.to ?? "director"} · every ${w.every} min${w.enabled ? "" : " · off"}`;
  if (action === "ls") {
    noMore(positional, 1);
    const r = await c.get<{ watches: Watch[]; gh: { state: string; detail: string } }>("/api/orders/issues");
    if (ctx.flags.json) return ctx.print.data(r), 0;
    if (r.gh.state !== "ok") ctx.print.line(`gh: ${r.gh.detail || r.gh.state}`);
    ctx.print.table(r.watches, [
      { title: "ID", get: (w) => w.id, align: "right" },
      { title: "REPOSITORY", get: (w) => w.repo },
      { title: "LABEL", get: (w) => w.label },
      { title: "PLAN", get: (w) => (w.plan ? "yes" : "no") },
      { title: "TO", get: (w) => w.to ?? "director" },
      { title: "EVERY", get: (w) => `${w.every}m` },
      { title: "STATE", get: (w) => (!w.enabled ? "off" : (w.state ?? "not polled")) },
      { title: "OPENED", get: (w) => w.opened, align: "right" },
      { title: "LAST", get: (w) => when(w.lastAt ?? undefined) },
      { title: "NEXT", get: (w) => (w.enabled ? until(w.nextAt ?? undefined) : "off") },
    ], "no repositories watched: space orders issues add owner/name");
    for (const w of r.watches) if (w.error) ctx.print.line(`#${w.id} ${w.repo}: ${w.error}`);
    return 0;
  }
  if (action === "add") {
    const repo = need(positional, 1, "the repository, owner/name");
    noMore(positional, 2);
    const r = await c.post<{ watch: Watch }>("/api/orders/issues", { repo, ...(flags.label ? { label: flags.label } : {}), ...(flags["no-plan"] ? { plan: false } : {}), ...to(), ...every(), ...(flags.disabled ? { enabled: false } : {}) });
    if (ctx.flags.json) return ctx.print.data(r), 0;
    ctx.print.line(`Watching ${line(r.watch)}`);
    return 0;
  }
  if (action === "set") {
    const id = idAt();
    if (flags.plan && flags["no-plan"]) throw new UsageError("--plan or --no-plan, not both");
    if (flags.enable && flags.disable) throw new UsageError("--enable or --disable, not both");
    const body = { ...(flags.label ? { label: flags.label } : {}), ...(flags.plan ? { plan: true } : flags["no-plan"] ? { plan: false } : {}), ...to(), ...every(), ...(flags.enable ? { enabled: true } : flags.disable ? { enabled: false } : {}) };
    if (!Object.keys(body).length) throw new UsageError("give --label, --plan, --no-plan, --to, --every, --enable or --disable");
    const r = await c.patch<{ watch: Watch }>(`/api/orders/issues/${id}`, body);
    if (ctx.flags.json) return ctx.print.data(r), 0;
    ctx.print.line(line(r.watch));
    return 0;
  }
  if (action === "rm") {
    const id = idAt();
    if (!(await confirm(ctx, flags.yes, `Stop watching #${id}? The topics it opened stay.`))) return 1;
    const r = await c.delete(`/api/orders/issues/${id}`);
    if (ctx.flags.json) return ctx.print.data(r), 0;
    ctx.print.line(`Watch #${id} removed`);
    return 0;
  }
  if (action === "poll") {
    const id = positional[1] === undefined ? undefined : idAt();
    if (id === undefined) noMore(positional, 1);
    const r = await c.post<{ results: PollResult[] }>("/api/orders/issues/poll", id === undefined ? {} : { id }, { timeoutMs: 10 * 60_000 });
    if (ctx.flags.json) return ctx.print.data(r), 0;
    if (!r.results.length) ctx.print.line("no repository to poll");
    for (const p of r.results) {
      ctx.print.line(`${p.repo}: ${p.state}${p.error ? ` (${p.error})` : ""}; ${p.opened.length} opened${p.waiting ? `, ${p.waiting} wait for the next poll` : ""}`);
      for (const o of p.opened) ctx.print.line(`  #${o.number} → topic ${o.topic}`);
      for (const s of p.skipped) ctx.print.line(`  #${s.number} set aside: ${s.reason}`);
    }
    return r.results.some((p) => p.state !== "ok") ? 1 : 0;
  }
  throw new UsageError(`issues ls, add, set, rm or poll, not ${action}`);
};
