import type { OpsAnswer, Problem } from "../space/ops/types.ts";
import { noMore, parseArgs } from "./args.ts";
import { ago } from "./output.ts";
import { type Ctx, type Noun, UsageError } from "./types.ts";

/** `space ops`: what the Space's watch over itself found, here and on the peers (docs/ops.md). */

const percent = (n: number | undefined) => (n === undefined ? "-" : `${n}%`);

function show(ctx: Ctx, a: OpsAnswer): number {
  if (ctx.flags.json) return ctx.print.data(a), 0;
  const now = Date.now();
  const machines = [{ name: a.name, health: "ok", sleeps: false, ops: a }, ...a.machines];
  const rows = machines.flatMap((m) => (m.ops?.problems ?? []).map((p: Problem) => ({ ...p, id: m.name === a.name ? p.check : `${m.name}/${p.check}` })));
  ctx.print.table(machines, [
    { title: "machine", get: (m) => m.name },
    { title: "state", get: (m) => (m.health === "ok" ? "up" : m.sleeps ? "down (may sleep)" : "down") },
    { title: "problems", get: (m) => (m.ops ? m.ops.problems.filter((p) => !p.ignored).length : "-"), align: "right" },
    { title: "cpu", get: (m) => percent(m.ops?.resources?.cpu?.percent), align: "right" },
    { title: "memory", get: (m) => percent(m.ops?.resources?.memory?.percent), align: "right" },
    { title: "disk", get: (m) => percent(m.ops?.resources?.disk?.percent), align: "right" },
    { title: "looked", get: (m) => (m.ops ? (m.ops.scannedAt ? ago(m.ops.scannedAt, now) : "not yet") : "-") },
  ]);
  ctx.print.line("");
  if (!rows.length) ctx.print.line("no problems");
  else ctx.print.table(rows, [
    { title: "check", get: (p) => p.id },
    { title: "since", get: (p) => ago(p.openedAt, now) },
    { title: "problem", get: (p) => `${p.detail}${p.ignored ? " (ignored)" : ""}` },
    { title: "error", get: (p) => (p.error ?? "").slice(0, 80) },
  ]);
  const late = machines.flatMap((m) => (m.ops?.inspections ?? []).filter((i) => i.state === "late" || i.state === "unknown").map((i) => ({ ...i, machine: m.name })));
  if (late.length) {
    ctx.print.line("");
    ctx.print.table(late, [
      { title: "inspection", get: (i) => i.title },
      { title: "app", get: (i) => i.app },
      { title: "machine", get: (i) => i.machine },
      { title: "state", get: (i) => i.state },
      { title: "detail", get: (i) => i.detail },
    ]);
  }
  return 0;
}

const ls = async (ctx: Ctx, argv: string[]) => {
  noMore(parseArgs(argv, {}).positional, 0);
  return show(ctx, await (await ctx.client()).get<OpsAnswer>("/api/ops"));
};

const scan = async (ctx: Ctx, argv: string[]) => {
  noMore(parseArgs(argv, {}).positional, 0);
  return show(ctx, await (await ctx.client()).post<OpsAnswer>("/api/ops/scan", {}));
};

const ignore = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { off: { kind: "bool" } });
  noMore(positional, 1);
  const check = positional[0];
  if (!check) throw new UsageError("name a check, as `space ops` lists it");
  const a = await (await ctx.client()).patch<OpsAnswer>("/api/ops/checks", { check, ignored: !flags.off });
  if (ctx.flags.json) ctx.print.data(a);
  else ctx.print.line(flags.off ? `${check}: its news is sent again` : `${check}: ignored; it is still watched and listed`);
  return 0;
};

const sleeps = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { off: { kind: "bool" } });
  noMore(positional, 1);
  const peer = positional[0];
  if (!peer) throw new UsageError("name a peer, as `space ops` lists it");
  const a = await (await ctx.client()).patch<OpsAnswer>("/api/ops/checks", { check: `peer:${peer}`, sleeps: !flags.off });
  if (ctx.flags.json) ctx.print.data(a);
  else ctx.print.line(flags.off ? `${peer} is expected to be up` : `${peer} may sleep: a problem only after a day out of reach`);
  return 0;
};

const LIMITS = { disk: "diskPercent", memory: "memoryPercent", cpu: "cpuPercent" } as const;

const set = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { notify: { kind: "value" }, disk: { kind: "value" }, memory: { kind: "value" }, cpu: { kind: "value" } });
  noMore(positional, 0);
  const patch: Record<string, boolean | number> = {};
  if (flags.notify !== undefined) {
    if (flags.notify !== "on" && flags.notify !== "off") throw new UsageError("--notify takes on or off");
    patch.notify = flags.notify === "on";
  }
  for (const key of ["disk", "memory", "cpu"] as const) {
    const v = flags[key];
    if (v === undefined) continue;
    if (!/^\d{2,3}$/.test(v)) throw new UsageError(`--${key} takes a percentage from 50 to 100`);
    patch[LIMITS[key]] = Number(v);
  }
  const c = await ctx.client();
  const a = Object.keys(patch).length ? await c.patch<OpsAnswer>("/api/ops/settings", patch) : await c.get<OpsAnswer>("/api/ops");
  if (ctx.flags.json) ctx.print.data(a);
  else ctx.print.kv([["notify", a.settings.notify ? "on" : "off"], ["disk", `${a.settings.diskPercent}%`], ["memory", `${a.settings.memoryPercent}%`], ["cpu", `${a.settings.cpuPercent}%`]]);
  return 0;
};

export const opsNoun: Noun = { name: "ops", summary: "what the Space's watch over itself found: problems, resources and inspections, here and on the peers", verbs: {
  ls: { usage: "", summary: "each machine's state and resources, then every open problem", run: ls },
  scan: { usage: "", summary: "look now instead of waiting for the next five minutes", run: scan },
  ignore: { usage: "<check> [--off]", summary: "send no more news about a check (a peer's: <peer>/<check>); --off takes it back", run: ignore },
  sleeps: { usage: "<peer> [--off]", summary: "this peer may sleep: a problem only after a day out of reach", run: sleeps },
  set: { usage: "[--notify on|off] [--disk N] [--memory N] [--cpu N]", summary: "notifications, and the percentage from which a figure is a problem", run: set },
}, defaultVerb: "ls" };
