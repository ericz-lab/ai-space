import type { HookDelivery, HookOutcome, HookView } from "../space/hooks/types.ts";
import { need, noMore, parseArgs } from "./args.ts";
import { confirm } from "./common.ts";
import { ago } from "./output.ts";
import { type Ctx, type Noun } from "./types.ts";

/** `space hook`: signed requests from outside that start tasks (docs/hooks.md). */

const WHY: Record<HookOutcome, string> = {
  accepted: "accepted", repeated: "taken before", signature: "refused: signature", time: "refused: its time is off", size: "refused: too large", rate: "refused: too many a minute", body: "refused: not a JSON object",
};
const at = (name: string) => `/api/hooks/${encodeURIComponent(name)}`;

type Client = Awaited<ReturnType<Ctx["client"]>>;
const printSecret = (ctx: Ctx, c: Client, r: { hook: HookView; secret: string }) => {
  ctx.print.line(`address  ${c.target.url}${r.hook.path}`);
  ctx.print.line("secret (shown once; store it now):");
  ctx.print.line(r.secret);
};

const ls = async (ctx: Ctx, argv: string[]) => {
  noMore(parseArgs(argv, {}).positional, 0);
  const c = await ctx.client();
  const res = await c.get<{ hooks: HookView[] }>("/api/hooks");
  if (ctx.flags.json) return ctx.print.data(res), 0;
  const now = Date.now();
  ctx.print.table(res.hooks, [
    { title: "hook", get: (h) => h.name },
    { title: "form", get: (h) => h.form },
    { title: "event", get: (h) => h.event },
    { title: "tasks", get: (h) => String(h.tasks.length) },
    { title: "last", get: (h) => (h.last ? `${ago(h.last.at, now)} ${WHY[h.last.outcome]}` : "never") },
  ], "no webhooks (space hook add)");
  return 0;
};

const deliveryTable = (ctx: Ctx, rows: HookDelivery[]) => {
  const now = Date.now();
  ctx.print.table(rows, [
    { title: "when", get: (d) => ago(d.at, now) },
    { title: "outcome", get: (d) => WHY[d.outcome] },
    { title: "bytes", get: (d) => String(d.bytes) },
    { title: "event", get: (d) => (d.event ? `#${d.event}` : "") },
    { title: "tasks", get: (d) => (d.tasks === undefined ? "" : String(d.tasks)) },
    { title: "delivery", get: (d) => d.delivery ?? "" },
  ], "no deliveries yet");
};

const show = async (ctx: Ctx, argv: string[]) => {
  const { positional } = parseArgs(argv, {});
  const name = need(positional, 0, "NAME");
  noMore(positional, 1);
  const c = await ctx.client();
  const { hook } = await c.get<{ hook: HookView }>(at(name));
  const { deliveries } = await c.get<{ deliveries: HookDelivery[] }>(`${at(name)}/deliveries?limit=10`);
  if (ctx.flags.json) return ctx.print.data({ ok: true, hook, deliveries }), 0;
  const now = Date.now();
  ctx.print.line(`${hook.name}  ${c.target.url}${hook.path}`);
  ctx.print.line(`  form ${hook.form}, event ${hook.event}, created ${ago(hook.createdAt, now)}${hook.rotatedAt ? `, rotated ${ago(hook.rotatedAt, now)}` : ""}`);
  if (!hook.tasks.length) ctx.print.line(`  starts no task yet: give one \`triggers: { event: ${hook.event} }\``);
  for (const t of hook.tasks) ctx.print.line(`  starts ${t.app}/${t.name}${t.enabled ? "" : " (off)"}${t.filtered ? " (filtered)" : ""}${t.acts ? "  ! an agent that acts without asking, on text written outside" : ""}`);
  deliveryTable(ctx, deliveries);
  return 0;
};

const deliveries = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { limit: { kind: "value" } });
  const name = need(positional, 0, "NAME");
  noMore(positional, 1);
  const c = await ctx.client();
  const res = await c.get<{ deliveries: HookDelivery[] }>(`${at(name)}/deliveries?limit=${encodeURIComponent(flags.limit ?? "50")}`);
  if (ctx.flags.json) return ctx.print.data(res), 0;
  deliveryTable(ctx, res.deliveries);
  return 0;
};

const add = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { event: { kind: "value" }, github: { kind: "bool" } });
  const name = need(positional, 0, "NAME");
  noMore(positional, 1);
  const c = await ctx.client();
  const res = await c.post<{ hook: HookView; secret: string }>("/api/hooks", { name, form: flags.github ? "github" : "standard", ...(flags.event ? { event: flags.event } : {}) });
  if (ctx.flags.json) return ctx.print.data(res), 0;
  ctx.print.line(`added ${res.hook.name}: publishes ${res.hook.event}`);
  printSecret(ctx, c, res);
  return 0;
};

const rotate = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { yes: { kind: "bool", alias: "y" } });
  const name = need(positional, 0, "NAME");
  noMore(positional, 1);
  if (!(await confirm(ctx, flags.yes, `Give ${name} a new secret? The current one stops working at once.`))) return 1;
  const c = await ctx.client();
  const res = await c.post<{ hook: HookView; secret: string }>(`${at(name)}/rotate`);
  if (ctx.flags.json) return ctx.print.data(res), 0;
  printSecret(ctx, c, res);
  return 0;
};

const rm = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { yes: { kind: "bool", alias: "y" } });
  const name = need(positional, 0, "NAME");
  noMore(positional, 1);
  if (!(await confirm(ctx, flags.yes, `Remove ${name}? Its address and history end at once.`))) return 1;
  const c = await ctx.client();
  const res = await c.delete(at(name));
  if (ctx.flags.json) return ctx.print.data(res), 0;
  ctx.print.line(`removed ${name}`);
  return 0;
};

export const hookNoun: Noun = {
  name: "hook",
  summary: "webhooks: signed requests from outside that start tasks",
  verbs: {
    ls: { usage: "", summary: "webhooks, their events and last delivery", run: ls },
    show: { usage: "NAME", summary: "one, with the tasks it starts and its last deliveries", run: show },
    add: { usage: "NAME [--event APP/EVENT] [--github]", summary: "create one; prints its address and, once, its secret", run: add },
    deliveries: { usage: "NAME [--limit N]", summary: "what came in, and why something was refused", run: deliveries },
    rotate: { usage: "NAME [--yes]", summary: "a new secret; the old one ends at once", run: rotate },
    rm: { usage: "NAME [--yes]", summary: "remove one; its address ends at once", run: rm },
  },
};
