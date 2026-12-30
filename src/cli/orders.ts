import { isAbsolute, resolve } from "node:path";
import { need, noMore, parseArgs, parseDuration } from "./args.ts";
import { confirm } from "./common.ts";
import { scheduleText } from "./task-view.ts";
import { fromIssueCmd, issuesCmd } from "./orders-issues.ts";
import { giveCmd, goalCmd } from "./orders-goal.ts";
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
    const r = await c.delete(`/api/orders/schedules/${id}`);
    if (ctx.flags.json) return ctx.print.data(r), 0;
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

type GroupMemberView = { role: string; title: string; status: string; lead: boolean };
type GroupView = { id: number; title: string; state: string; lead: string; members: GroupMemberView[]; messages: number; lastActiveAt: string; archived: boolean };
type GroupMessage = { id: number; speaker: string; text: string; status: string; createdAt: string; error?: string };

/**
 * `space orders group ls|new|show|say|set|stop` (docs/orders.md#groups): a chat of the person with several
 * team members. `say` writes as the person; the members it names with @ (else the lead) answer in turn.
 */
const groupCmd = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { title: { kind: "value" }, member: { kind: "list" }, lead: { kind: "value" }, add: { kind: "list" }, remove: { kind: "list" }, archive: { kind: "bool" }, unarchive: { kind: "bool" }, archived: { kind: "bool" } });
  const action = need(positional, 0, "ls|new|show|say|set|stop");
  const c = await ctx.client();
  const idAt = (max: number) => {
    const id = Number(need(positional, 1, "the group's id"));
    if (max) noMore(positional, max);
    if (!Number.isInteger(id) || id <= 0) throw new UsageError("the group's id is a positive whole number");
    return id;
  };
  const who = (g: GroupView) => g.members.map((m) => `${m.role}${m.lead ? "*" : ""}${m.status !== "idle" ? ` (${m.status})` : ""}`).join(", ");
  if (action === "ls") {
    noMore(positional, 1);
    const r = await c.get<{ groups: GroupView[] }>(`/api/orders/groups${flags.archived ? "?archived=1" : ""}`);
    if (ctx.flags.json) return ctx.print.data(r), 0;
    ctx.print.table(r.groups, [
      { title: "ID", get: (g) => g.id, align: "right" },
      { title: "TITLE", get: (g) => g.title },
      { title: "STATE", get: (g) => g.state },
      { title: "MEMBERS", get: who },
      { title: "MESSAGES", get: (g) => g.messages, align: "right" },
      { title: "ACTIVE", get: (g) => when(g.lastActiveAt) },
    ], flags.archived ? "no archived groups" : "no groups");
    return 0;
  }
  if (action === "new") {
    noMore(positional, 1);
    if (!flags.title) throw new UsageError("--title is required");
    if ((flags.member ?? []).length < 2) throw new UsageError("give two members or more: --member ROLE --member ROLE");
    const r = await c.post<{ group: GroupView }>("/api/orders/groups", { title: flags.title, members: flags.member, ...(flags.lead ? { lead: flags.lead } : {}) });
    if (ctx.flags.json) return ctx.print.data(r), 0;
    ctx.print.line(`Group #${r.group.id} "${r.group.title}": ${who(r.group)}`);
    return 0;
  }
  if (action === "show") {
    const r = await c.get<{ group: GroupView; messages: GroupMessage[] }>(`/api/orders/groups/${idAt(2)}`);
    if (ctx.flags.json) return ctx.print.data(r), 0;
    ctx.print.line(`Group #${r.group.id} "${r.group.title}" · ${r.group.state} · ${who(r.group)}`);
    for (const m of r.messages) {
      if (m.speaker === "space") ctx.print.line(`-- hand-over to ${m.text} held: write to go on`);
      else if (m.status === "pending" || m.status === "running") ctx.print.line(`${m.speaker}: (${m.status === "running" ? "working" : "next"})`);
      else ctx.print.line(`${m.speaker === "person" ? "you" : m.speaker}${m.status !== "said" && m.status !== "done" ? ` [${m.status}]` : ""}: ${m.text || m.error || ""}`);
    }
    return 0;
  }
  if (action === "say") {
    const id = idAt(0);
    const words = positional.slice(2).join(" ").trim();
    if (!words) throw new UsageError("say ID WORDS: the words to write in the group");
    const r = await c.post<{ message: { id: number }; turns: string[] }>(`/api/orders/groups/${id}/messages`, { text: words, id: crypto.randomUUID() });
    if (ctx.flags.json) return ctx.print.data(r), 0;
    ctx.print.line(r.turns.length ? `Sent; ${r.turns.join(", then ")} will answer` : "Sent; the members it names are already up next");
    return 0;
  }
  if (action === "set") {
    const id = idAt(2);
    if (flags.archive && flags.unarchive) throw new UsageError("--archive or --unarchive, not both");
    const body = { ...(flags.title ? { title: flags.title } : {}), ...(flags.lead ? { lead: flags.lead } : {}), ...(flags.add?.length ? { add: flags.add } : {}), ...(flags.remove?.length ? { remove: flags.remove } : {}), ...(flags.archive ? { archived: true } : flags.unarchive ? { archived: false } : {}) };
    if (!Object.keys(body).length) throw new UsageError("give --title, --lead, --add, --remove, --archive or --unarchive");
    const r = await c.patch<{ group: GroupView }>(`/api/orders/groups/${id}`, body);
    if (ctx.flags.json) return ctx.print.data(r), 0;
    ctx.print.line(`Group #${r.group.id} "${r.group.title}"${r.group.archived ? " (archived)" : ""}: ${who(r.group)}`);
    return 0;
  }
  if (action === "stop") {
    const r = await c.post<{ stopped: boolean; cancelled: number }>(`/api/orders/groups/${idAt(2)}/stop`, {});
    if (ctx.flags.json) return ctx.print.data(r), 0;
    ctx.print.line(`${r.stopped ? "Stopped the running turn" : "No turn was running"}${r.cancelled ? `; ${r.cancelled} queued turn${r.cancelled > 1 ? "s" : ""} dropped` : ""}`);
    return 0;
  }
  throw new UsageError(`group ls, new, show, say, set or stop, not ${action}`);
};

/** `space orders fork TOPIC` (docs/sessions.md#forking-a-topic): a new topic that goes on from a copy of this one's conversation. */
const forkCmd = async (ctx: Ctx, argv: string[]) => {
  const { positional } = parseArgs(argv, {});
  const id = need(positional, 0, "TOPIC");
  noMore(positional, 1);
  if (!/^\d+$/.test(id)) throw new UsageError(`TOPIC is a topic's number, not ${id}`);
  const r = await (await ctx.client()).post<{ topic: { id: number; title: string; forkedFrom: number } }>(`/api/orders/topics/${id}/fork`, {});
  if (ctx.flags.json) return ctx.print.data(r), 0;
  ctx.print.line(`Topic #${r.topic.id} "${r.topic.title}" forked from #${r.topic.forkedFrom}: its next order goes on from a copy of that conversation`);
  return 0;
};

export const ordersNoun: Noun = {
  name: "orders",
  summary: "the orders store: give an order, a topic's goal, import the old path's history, scheduled orders, groups, forking a topic, topics from GitHub issues (docs/orders.md)",
  verbs: {
    fork: { usage: "TOPIC", summary: "a new topic that goes on from a copy of TOPIC's conversation; TOPIC goes on as it was", run: forkCmd },
    give: { usage: "WORDS... [--to ROLE] [--topic ID] [--queue] [--goal T --done-when T [--rounds N]]", summary: "give an order, to the Director (sorted) or a member, or into a topic; with a goal for its topic", run: giveCmd },
    goal: { usage: "show ID | set ID --goal T --done-when T [--rounds N] | clear ID", summary: "a topic's goal: checked when its turn ends done, one more round when not met (3 by default)", run: goalCmd },
    import: { usage: "decree|hive [--from PATH|URL] [--images DIR] [--machine NAME] [--hive-machine NAME] [--dry-run]", summary: "add the decree app's orders or hive's topic rooms; reads only, deletes nothing", run: importCmd },
    group: { usage: "ls [--archived] | new --title T --member ROLE --member ROLE... [--lead ROLE] | show ID | say ID WORDS... | set ID [--title T] [--lead ROLE] [--add ROLE]... [--remove ROLE]... [--archive|--unarchive] | stop ID", summary: "groups: the person and several team members in one chat; write, change members, stop", run: groupCmd },
    "from-issue": { usage: "URL|OWNER/NAME#N [--no-plan] [--to ROLE]", summary: "open a topic from an open GitHub issue (in plan mode unless --no-plan); the same issue again answers its topic", run: fromIssueCmd },
    issues: { usage: "ls | add OWNER/NAME [--label L] [--no-plan] [--to ROLE] [--every MIN] [--disabled] | set ID [--label L] [--plan|--no-plan] [--to ROLE] [--every MIN] [--enable|--disable] | rm ID [--yes] | poll [ID]", summary: "repositories whose open issues with a label (default space) open topics by themselves; poll one now", run: issuesCmd },
    schedule: { usage: "ls | add --title T --text T (--cron EXPR --tz ZONE | --at INSTANT | --every DUR) [--to ROLE] [--model M] [--same] [--disabled] | rm ID [--yes] | run ID", summary: "orders the Space gives itself on a schedule: list, add, delete, run one now", run: scheduleCmd },
  },
};
