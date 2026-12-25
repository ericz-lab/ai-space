import { resolve } from "node:path";
import { type ComponentView, showLine } from "../space/components/types.ts";
import { need, noMore, parseArgs } from "./args.ts";
import { confirm } from "./common.ts";
import { turnClient } from "./dashboard.ts";
import { ago } from "./output.ts";
import { type Ctx, type Noun, UsageError } from "./types.ts";

/**
 * `space component` (docs/dashboards.md#commands): a small page an agent makes, shown in a
 * conversation or on a dashboard. The HTML comes from a file or stdin; the last line printed is the
 * one that shows the component in the conversation.
 */

async function html(ctx: Ctx, file: string | undefined): Promise<string> {
  if (file === undefined || file === "-") {
    if (ctx.io.isTTY) throw new UsageError("name an HTML file, or pipe the HTML in");
    return ctx.io.stdin();
  }
  const f = Bun.file(resolve(ctx.io.cwd, file));
  if (!(await f.exists())) throw new UsageError(`no such file: ${file}`);
  return f.text();
}

function print(ctx: Ctx, c: ComponentView): number {
  if (ctx.flags.json) return ctx.print.data({ ok: true, component: c }), 0;
  ctx.print.line(`${c.title}  ${c.id}  version ${c.version}`);
  ctx.print.line(showLine("component", c.id));
  return 0;
}

const path = (id: string) => `/api/components/${encodeURIComponent(id)}`;

const create = async (ctx: Ctx, argv: string[]) => {
  const { positional } = parseArgs(argv, {});
  const title = need(positional, 0, "TITLE");
  noMore(positional, 2);
  const body = { title, html: await html(ctx, positional[1]) };
  return print(ctx, (await (await turnClient(ctx)).json<{ component: ComponentView }>("POST", "/api/components", body)).component);
};

const update = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { title: { kind: "value" } });
  const id = need(positional, 0, "ID");
  noMore(positional, 2);
  const only = flags.title !== undefined && positional[1] === undefined;
  const body = { ...(flags.title !== undefined ? { title: flags.title } : {}), ...(only ? {} : { html: await html(ctx, positional[1]) }) };
  return print(ctx, (await (await turnClient(ctx)).json<{ component: ComponentView }>("PATCH", path(id), body)).component);
};

const show = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { html: { kind: "bool" }, version: { kind: "value" } });
  const id = need(positional, 0, "ID");
  noMore(positional, 1);
  const c = await turnClient(ctx);
  if (!flags.html && flags.version === undefined) return print(ctx, (await c.get<{ component: ComponentView }>(path(id))).component);
  const r = await c.get<{ html: string }>(`${path(id)}?html=1${flags.version === undefined ? "" : `&version=${encodeURIComponent(flags.version)}`}`);
  if (ctx.flags.json) return ctx.print.data(r), 0;
  ctx.io.write(r.html.endsWith("\n") ? r.html : `${r.html}\n`);
  return 0;
};

const list = async (ctx: Ctx, argv: string[]) => {
  noMore(parseArgs(argv, {}).positional, 0);
  const r = await (await turnClient(ctx)).get<{ components: ComponentView[] }>("/api/components");
  if (ctx.flags.json) return ctx.print.data(r), 0;
  const now = Date.now();
  ctx.print.table(r.components, [
    { title: "id", get: (c) => c.id },
    { title: "title", get: (c) => c.title },
    { title: "version", get: (c) => c.version, align: "right" },
    { title: "by", get: (c) => c.agent ?? "you" },
    { title: "changed", get: (c) => ago(new Date(c.updatedAt).toISOString(), now) },
  ], "no components yet");
  return 0;
};

const del = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { yes: { kind: "bool" } });
  const id = need(positional, 0, "ID");
  noMore(positional, 1);
  const c = await turnClient(ctx);
  const { component } = await c.get<{ component: ComponentView }>(path(id));
  if (!(await confirm(ctx, flags.yes, `delete the component ${component.title} with its state?`))) return 1;
  await c.delete(path(id));
  if (ctx.flags.json) return ctx.print.data({ ok: true, id }), 0;
  ctx.print.line(`Deleted ${component.title}, also from the dashboards.`);
  return 0;
};

export const componentNoun: Noun = {
  name: "component",
  summary: "small interactive pages made for a conversation or a dashboard (docs/dashboards.md)",
  verbs: {
    create: { usage: "TITLE [FILE|-]", summary: "make one from an HTML file or stdin; prints the line that shows it", example: 'space component create "Trip budget" budget.html', run: create },
    update: { usage: "ID [FILE|-] [--title TITLE]", summary: "a new version of the HTML; its state stays", example: "space component update 3f9a budget.html", run: update },
    show: { usage: "ID [--html] [--version N]", summary: "one component, or its HTML", example: "space component show 3f9a --html", run: show },
    list: { usage: "", summary: "every component, newest change first", example: "space component list", run: list },
    delete: { usage: "ID [--yes]", summary: "delete it, also from the dashboards", example: "space component delete 3f9a --yes", run: del },
  },
};
