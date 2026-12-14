import { need, noMore, parseArgs } from "./args.ts";
import { when } from "./output.ts";
import { type Ctx, UsageError } from "./types.ts";

/**
 * `space orders give` and `space orders goal` (docs/orders.md#goals): give an order, with a goal for the
 * topic it lands in, and show, set or clear a topic's goal. A goal is checked when a turn of the topic
 * ends done; not met starts one more round, up to its cap.
 */

type GoalView = { text: string; doneWhen: string; maxRounds: number; rounds: number; status: string; setAt: string; checks: { round: number; at: string; verdict: string; reason: string }[] };
type TopicView = { id: number; title: string; state: string; goal?: GoalView };

const GOAL_FLAGS = { goal: { kind: "value" }, "done-when": { kind: "value" }, rounds: { kind: "value" } } as const;

/** `--goal T --done-when T [--rounds N]` as the route's body, or undefined when none is given. */
function goalOf(flags: { goal?: string; "done-when"?: string; rounds?: string }): { text: string; doneWhen: string; maxRounds?: number } | undefined {
  if (!flags.goal && !flags["done-when"] && !flags.rounds) return undefined;
  if (!flags.goal || !flags["done-when"]) throw new UsageError("a goal needs --goal (one sentence) and --done-when (what counts as done)");
  const rounds = flags.rounds === undefined ? undefined : Number(flags.rounds);
  if (rounds !== undefined && (!Number.isInteger(rounds) || rounds < 1 || rounds > 10)) throw new UsageError("--rounds is a whole number from 1 to 10");
  return { text: flags.goal, doneWhen: flags["done-when"], ...(rounds !== undefined ? { maxRounds: rounds } : {}) };
}

const STATUS_WORDS: Record<string, string> = { active: "active", checking: "checking", met: "met", stalled: "not met, waiting for you", paused: "paused (a turn was stopped)", unchecked: "the check could not run" };

/** `space orders give WORDS... [--to ROLE] [--topic ID] [--goal T --done-when T [--rounds N]] [--queue]`: a typed order. */
export const giveCmd = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { to: { kind: "value" }, topic: { kind: "value" }, queue: { kind: "bool" }, ...GOAL_FLAGS });
  const words = positional.join(" ").trim();
  if (!words) throw new UsageError("give WORDS...: the words of the order");
  const topic = flags.topic === undefined ? undefined : Number(flags.topic);
  if (topic !== undefined && (!Number.isInteger(topic) || topic <= 0)) throw new UsageError("--topic is a topic's id");
  const goal = goalOf(flags);
  const c = await ctx.client();
  const r = await c.post<{ order: { id: number; label: string; topic: number | null } }>("/api/orders", { text: words, id: crypto.randomUUID(), via: "type", ...(flags.to ? { to: flags.to } : {}), ...(topic !== undefined ? { topic } : {}), ...(flags.queue ? { when: "queue" } : {}), ...(goal ? { goal } : {}) });
  if (ctx.flags.json) return ctx.print.data(r), 0;
  ctx.print.line(`${r.order.label} given${r.order.topic !== null ? ` in topic ${r.order.topic}` : "; it is being sorted into a topic"}${goal ? ", with its goal" : ""}`);
  return 0;
};

/** `space orders goal show ID | set ID --goal T --done-when T [--rounds N] | clear ID`. */
export const goalCmd = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, GOAL_FLAGS);
  const action = need(positional, 0, "show|set|clear");
  const id = Number(need(positional, 1, "the topic's id"));
  noMore(positional, 2);
  if (!Number.isInteger(id) || id <= 0) throw new UsageError("the topic's id is a positive whole number");
  const c = await ctx.client();
  const print = (t: TopicView) => {
    const g = t.goal;
    if (!g) return ctx.print.line(`Topic ${t.id} "${t.title}" has no goal`);
    ctx.print.line(`Topic ${t.id} "${t.title}" · ${t.state}`);
    ctx.print.line(`  goal:      ${g.text}`);
    ctx.print.line(`  done when: ${g.doneWhen}`);
    ctx.print.line(`  status:    ${STATUS_WORDS[g.status] ?? g.status} · round ${g.rounds} of ${g.maxRounds}`);
    for (const ch of g.checks) ctx.print.line(`  ${when(ch.at)} after ${ch.round ? `round ${ch.round}` : "your turn"}: ${ch.verdict === "error" ? "could not check" : ch.verdict} · ${ch.reason}`);
  };
  if (action === "show") {
    const r = await c.get<{ topic: TopicView }>(`/api/orders/topics/${id}`);
    if (ctx.flags.json) return ctx.print.data(r.topic.goal ?? null), 0;
    print(r.topic);
    return 0;
  }
  if (action === "set") {
    const goal = goalOf(flags);
    if (!goal) throw new UsageError("set ID --goal T --done-when T [--rounds N]");
    const r = await c.json<{ topic: TopicView }>("PUT", `/api/orders/topics/${id}/goal`, goal);
    if (ctx.flags.json) return ctx.print.data(r), 0;
    print(r.topic);
    return 0;
  }
  if (action === "clear") {
    const r = await c.delete<{ removed: boolean }>(`/api/orders/topics/${id}/goal`);
    if (ctx.flags.json) return ctx.print.data(r), 0;
    ctx.print.line(r.removed ? `Topic ${id}'s goal cleared` : `Topic ${id} had no goal`);
    return 0;
  }
  throw new UsageError(`goal show, set or clear, not ${action}`);
};
