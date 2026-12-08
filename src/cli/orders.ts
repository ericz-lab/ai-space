import { isAbsolute, resolve } from "node:path";
import { need, noMore, parseArgs, parseDuration } from "./args.ts";
import { confirm, scheduleText } from "./common.ts";
import { until, when } from "./output.ts";
import { type Ctx, type Noun, UsageError } from "./types.ts";

/**
 * `space orders import decree|hive` (docs/orders.md#importing-the-old-path): the old path's history
 * into the orders store. The Space reads the source (a path on its machine, or decree's URL); it only
 * adds rows it does not have, and deletes or uninstalls nothing.
 */

type Report = {
  kind: string;
  from: string;
  dryRun: boolean;
  added: { topics: number; orders: number; pictures: number; transcripts: number };
  matched: number;
  unchanged: number;
  skipped: { item: string; reason: string }[];
};

const importCmd = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { from: { kind: "value" }, images: { kind: "value" }, machine: { kind: "value" }, "hive-machine": { kind: "value" }, "dry-run": { kind: "bool" } });
  const kind = need(positional, 0, "decree|hive");
  noMore(positional, 1);
  if (kind !== "decree" && kind !== "hive") throw new UsageError(`import decree or hive, not ${kind}`);
  if (kind === "hive" && !flags.from) throw new UsageError("hive runs on another machine: copy its hive.db and decree-images/ here, then --from <path to the copy of hive.db>");
  // A path is the Space's to read: made absolute here, as this shell means it.
  const path = (p: string | undefined) => (p && !/^https?:\/\//.test(p) && !isAbsolute(p) ? resolve(p) : p);
  const c = await ctx.client();
  const r = await c.post<{ report: Report }>("/api/orders/import", {
    kind,
    ...(flags.from ? { from: path(flags.from) } : {}),
    ...(flags.images ? { images: path(flags.images) } : {}),
    ...(flags.machine ? { machine: flags.machine } : {}),
    ...(flags["hive-machine"] ? { hiveMachine: flags["hive-machine"] } : {}),
    dryRun: !!flags["dry-run"],
  }, { timeoutMs: 30 * 60_000 }); // pictures from decree's URL come one by one
  if (ctx.flags.json) return ctx.print.data(r), 0;
  const x = r.report;
  const verb = x.dryRun ? "would add" : "added";
  ctx.print.line(`${x.dryRun ? "Dry run: nothing written. " : ""}${x.kind} from ${x.from}:`);
  ctx.print.line(`  topics ${verb}:      ${x.added.topics}`);
  ctx.print.line(`  orders ${verb}:      ${x.added.orders}`);
  ctx.print.line(`  pictures ${verb}:    ${x.added.pictures}`);
  ctx.print.line(`  transcripts ${verb}: ${x.added.transcripts}`);
  ctx.print.line(`  matched (${kind === "hive" ? "moved into hive's topic" : "given decree's text and picture"}): ${x.matched}`);
  ctx.print.line(`  already imported:   ${x.unchanged}`);
  ctx.print.line(`  skipped:            ${x.skipped.length}`);
  for (const s of x.skipped) ctx.print.line(`    ${s.item}: ${s.reason}`);
  return 0;
};

type Schedule = { kind: "cron"; expr: string; tz: string } | { kind: "at"; at: string } | { kind: "every"; everyMs: number };
type ScheduleView = { id: number; title: string; text: string; to: string | null; schedule: Schedule; into: string; enabled: boolean; lastAt: string | null; nextAt: string | null; lastOrderId: number | null };

/** `space orders schedule ls|add|rm|run` (docs/orders.md#scheduled-orders): orders the Space gives itself on a schedule. */
const scheduleCmd = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { title: { kind: "value" }, text: { kind: "value" }, to: { kind: "value" }, model: { kind: "value" }, cron: { kind: "value" }, tz: { kind: "value" }, at: { kind: "value" }, every: { kind: "value" }, same: { kind: "bool" }, disabled: { kind: "bool" }, yes: { kind: "bool" } });
  const action = need(positional, 0, "ls|add|rm|run");
  const c = await ctx.client();
  const idOf = () => {
    const id = Number(need(positional, 1, "the schedule's id"));
    noMore(positional, 2);
    if (!Number.isInteger(id) || id <= 0) throw new UsageError("the schedule's id is a positive whole number");
    return id;
  };
  if (action === "ls") {
    noMore(positional, 1);
    const r = await c.get<{ schedules: ScheduleView[] }>("/api/orders/schedules");
    if (ctx.flags.json) return ctx.print.data(r), 0;
    ctx.print.table(r.schedules, [
      { title: "ID", get: (s) => s.id, align: "right" },
      { title: "TITLE", get: (s) => s.title },
      { title: "TO", get: (s) => s.to ?? "director" },
      { title: "WHEN", get: (s) => scheduleText(s.schedule) },
      { title: "INTO", get: (s) => s.into },
      { title: "NEXT", get: (s) => (s.enabled ? until(s.nextAt ?? undefined) : "off") },
      { title: "LAST", get: (s) => when(s.lastAt ?? undefined) },
    ], "no scheduled orders");
    return 0;
  }
  if (action === "add") {
    noMore(positional, 1);
    if (!flags.title || !flags.text) throw new UsageError("--title and --text are required");
    const kinds = [flags.cron, flags.at, flags.every].filter(Boolean).length;
    if (kinds !== 1) throw new UsageError("give one of --cron EXPR --tz ZONE, --at INSTANT or --every DURATION");
    if (flags.cron && !flags.tz) throw new UsageError("a cron needs --tz, an IANA zone such as Asia/Seoul");
    const schedule = flags.cron ? { kind: "cron", expr: flags.cron, tz: flags.tz } : flags.at ? { kind: "at", at: flags.at } : { kind: "every", everyMs: parseDuration(flags.every!, "--every") };
    const r = await c.post<{ schedule: ScheduleView }>("/api/orders/schedules", { title: flags.title, text: flags.text, schedule, ...(flags.to ? { to: flags.to } : {}), ...(flags.model ? { model: flags.model } : {}), into: flags.same ? "same" : "new", enabled: !flags.disabled });
    if (ctx.flags.json) return ctx.print.data(r), 0;
    ctx.print.line(`Schedule #${r.schedule.id} added: ${scheduleText(r.schedule.schedule)}${r.schedule.nextAt ? `, next ${when(r.schedule.nextAt)}` : ""}`);
    return 0;
  }
  if (action === "rm") {
    const id = idOf();
    if (!(await confirm(ctx, flags.yes, `Delete scheduled order #${id}? Orders it gave stay.`))) return 1;
    await c.delete(`/api/orders/schedules/${id}`);
    ctx.print.line(`Schedule #${id} deleted`);
    return 0;
  }
  if (action === "run") {
    const r = await c.post<{ order: { id: number; label: string; topic: number | null } }>(`/api/orders/schedules/${idOf()}/run`, {});
    if (ctx.flags.json) return ctx.print.data(r), 0;
    ctx.print.line(`${r.order.label} given${r.order.topic !== null ? ` in topic ${r.order.topic}` : ""}`);
    return 0;
  }
  throw new UsageError(`schedule ls, add, rm or run, not ${action}`);
};

export const ordersNoun: Noun = {
  name: "orders",
  summary: "the orders store: import the old path's history, scheduled orders (docs/orders.md)",
  verbs: {
    import: { usage: "decree|hive [--from PATH|URL] [--images DIR] [--machine NAME] [--hive-machine NAME] [--dry-run]", summary: "add the decree app's orders or hive's topic rooms; reads only, deletes nothing", run: importCmd },
    schedule: { usage: "ls | add --title T --text T (--cron EXPR --tz ZONE | --at INSTANT | --every DUR) [--to ROLE] [--model M] [--same] [--disabled] | rm ID [--yes] | run ID", summary: "orders the Space gives itself on a schedule: list, add, delete, run one now", run: scheduleCmd },
  },
};
