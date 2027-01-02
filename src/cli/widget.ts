import { resolve } from "node:path";
import { showLine } from "../space/components/types.ts";
import type { MadeWidget, MadeWidgetView } from "../space/made-widgets/types.ts";
import { madeIdOf, madeWidgetId } from "../space/made-widgets/types.ts";
import type { BlockText } from "../space/panel/blocks.ts";
import { need, noMore, parseArgs } from "./args.ts";
import { confirm, turnClient } from "./common.ts";
import { ago } from "./output.ts";
import { type Ctx, type Noun, UsageError } from "./types.ts";

/**
 * `space widget` (docs/dashboards.md#made-widgets): a card of plain data an agent makes, for a conversation, a
 * dashboard and the phone's Home Screen. The content is JSON from a file or stdin.
 */

async function content(ctx: Ctx, file: string | undefined): Promise<unknown> {
  const piped = file === undefined || file === "-";
  if (piped && ctx.io.isTTY) throw new UsageError("name a JSON file, or pipe the JSON in");
  const f = Bun.file(resolve(ctx.io.cwd, file ?? ""));
  if (!piped && !(await f.exists())) throw new UsageError(`no such file: ${file}`);
  const text = piped ? await ctx.io.stdin() : await f.text();
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new UsageError(`the content is not JSON: ${(e as Error).message}`);
  }
}

/** The id as it is stored, from any of its names: `3f9a…`, `made-3f9a…`, `space/made-3f9a…`. */
const idOf = (given: string): string => {
  const name = given.replace(/^widget:/, "").replace(/^space\//, "");
  return madeIdOf(name) ?? name;
};
const path = (id: string) => `/api/made-widgets/${encodeURIComponent(id)}`;
const word = (t: BlockText) => (typeof t === "string" ? t : (t.en ?? Object.values(t)[0] ?? ""));

function print(ctx: Ctx, w: MadeWidgetView): number {
  if (ctx.flags.json) return ctx.print.data({ ok: true, widget: w }), 0;
  ctx.print.line(`${w.icon} ${w.title}  ${w.id}  ${w.size}`);
  const { blocks = [], views = [], items = [] } = w.payload;
  const lines = (list: typeof blocks) => {
    for (const b of list) ctx.print.line(`  ${b.action ? (b.action.done ? "[x] " : "[ ] ") : ""}${word(b.label)}${b.action ? `  (${b.action.id})` : ""}`);
  };
  if (views.length) {
    for (const v of views) {
      ctx.print.line(`  ${word(v.label)}:`);
      lines(v.blocks);
    }
  } else if (blocks.length) lines(blocks);
  else for (const i of items) ctx.print.line(`  ${i.text}`);
  ctx.print.line(showLine("widget", madeWidgetId(w.id)));
  return 0;
}

const LOOK = { size: { kind: "value" }, icon: { kind: "value" } } as const;
const look = (flags: { size?: string | undefined; icon?: string | undefined }) => ({ ...(flags.size !== undefined ? { size: flags.size } : {}), ...(flags.icon !== undefined ? { icon: flags.icon } : {}) });

const create = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, LOOK);
  const title = need(positional, 0, "TITLE");
  noMore(positional, 2);
  const body = { title, ...look(flags), payload: await content(ctx, positional[1]) };
  return print(ctx, (await (await turnClient(ctx)).json<{ widget: MadeWidgetView }>("POST", "/api/made-widgets", body)).widget);
};

const update = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { ...LOOK, title: { kind: "value" } });
  const id = idOf(need(positional, 0, "ID"));
  noMore(positional, 2);
  const given = { ...(flags.title !== undefined ? { title: flags.title } : {}), ...look(flags) };
  const only = Object.keys(given).length > 0 && positional[1] === undefined;
  const body = { ...given, ...(only ? {} : { payload: await content(ctx, positional[1]) }) };
  return print(ctx, (await (await turnClient(ctx)).json<{ widget: MadeWidgetView }>("PATCH", path(id), body)).widget);
};

const show = async (ctx: Ctx, argv: string[]) => {
  const { positional } = parseArgs(argv, {});
  const id = idOf(need(positional, 0, "ID"));
  noMore(positional, 1);
  return print(ctx, (await (await turnClient(ctx)).get<{ widget: MadeWidgetView }>(path(id))).widget);
};

const list = async (ctx: Ctx, argv: string[]) => {
  noMore(parseArgs(argv, {}).positional, 0);
  const r = await (await turnClient(ctx)).get<{ widgets: MadeWidget[] }>("/api/made-widgets");
  if (ctx.flags.json) return ctx.print.data(r), 0;
  const now = Date.now();
  ctx.print.table(r.widgets, [
    { title: "id", get: (w) => w.id },
    { title: "title", get: (w) => w.title },
    { title: "size", get: (w) => w.size },
    { title: "by", get: (w) => w.agent ?? "you" },
    { title: "changed", get: (w) => ago(new Date(w.updatedAt).toISOString(), now) },
  ], "no widgets made yet");
  return 0;
};

const del = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { yes: { kind: "bool" } });
  const id = idOf(need(positional, 0, "ID"));
  noMore(positional, 1);
  const c = await turnClient(ctx);
  const { widget } = await c.get<{ widget: MadeWidgetView }>(path(id));
  if (!(await confirm(ctx, flags.yes, `delete the widget ${widget.title}?`))) return 1;
  await c.delete(path(id));
  if (ctx.flags.json) return ctx.print.data({ ok: true, id }), 0;
  ctx.print.line(`Deleted ${widget.title}, also from the dashboards.`);
  return 0;
};

/** What the help shows to copy; a test sends it through the payload's own checks. */
export const EXAMPLE = {
  blocks: [
    { type: "metric", label: "To buy", value: 2, caption: "before Saturday" },
    { type: "status", label: "Milk", value: "2 bottles", action: { id: "milk", kind: "check", label: "Bought" } },
    { type: "status", label: "Bread", value: "1", action: { id: "bread", kind: "check", label: "Bought" }, url: "https://example.com/bread" },
  ],
  asOf: "2026-12-08T09:00:00+09:00",
  staleAfter: 86400,
};

export const widgetNoun: Noun = {
  name: "widget",
  summary: "widgets made from data, for a conversation, a dashboard and the phone's Home Screen (docs/dashboards.md)",
  verbs: {
    create: { usage: "TITLE [FILE|-] [--size 1x1|2x1|1x2|2x2] [--icon EMOJI]", summary: "make one from a JSON file or stdin; prints the line that shows it", example: 'space widget create "Shopping" shopping.json --size 2x1 --icon 🛒', run: create },
    update: { usage: "ID [FILE|-] [--title TITLE] [--size SIZE] [--icon EMOJI]", summary: "new content, whole; a tick stays on a check whose id is still there", example: "space widget update made-3f9a shopping.json", run: update },
    show: { usage: "ID", summary: "one widget and what is ticked; --json has its content", example: "space widget show made-3f9a --json", run: show },
    list: { usage: "", summary: "every widget made here, newest change first", example: "space widget list", run: list },
    delete: { usage: "ID [--yes]", summary: "delete it, also from the dashboards", example: "space widget delete made-3f9a --yes", run: del },
  },
  notes: [
    "The content, ready to copy (the first block is drawn large, the rest as lines):",
    `  {"blocks": [`,
    ...EXAMPLE.blocks.map((b, i) => `    ${JSON.stringify(b)}${i < EXAMPLE.blocks.length - 1 ? "," : ""}`),
    `  ], "asOf": ${JSON.stringify(EXAMPLE.asOf)}, "staleAfter": ${EXAMPLE.staleAfter}}`,
    "",
    "Blocks: metric {value, format?, unit?, delta?}, trend {points: [{t, v}]}, progress {value, max}, gauge {value, min?, max, zones?},",
    "status {value, tone?, time?}, tanks {tanks: [{label, value, max}]}; each has a label, and may have caption, url, tone, copy and a check.",
    "A value that is not known is null, never a guess; asOf is when the data was read. Instead of blocks: 2 to 4 views",
    "[{id, label, blocks}] the reader switches between, or plain items [{text, url?, time?}].",
    "A url is http(s), or a place here such as /#/talk/ID or /#/app/NAME. The only control is a check, which the person ticks.",
    "",
    "It shows what was last written; a phone reads it about every 30 minutes. To keep it current, a scheduled order names it and the command:",
    `  space orders schedule add --title "Shopping" --cron "0 8 * * *" --tz Asia/Shanghai --text "Read the list in … and run: space widget update made-3f9a -"`,
  ],
};
