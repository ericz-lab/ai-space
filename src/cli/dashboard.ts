import { type DashboardItem, type DashboardList, type DashboardView, boardTitle, parseRef } from "../space/dashboards/types.ts";
import { showLine } from "../space/components/types.ts";
import { need, noMore, parseArgs } from "./args.ts";
import { Client } from "./client.ts";
import { confirm } from "./common.ts";
import { ago } from "./output.ts";
import { ApiError, type Ctx, type Noun, UsageError } from "./types.ts";

/**
 * `space dashboard` (docs/dashboards.md#commands): the dashboards of the shell, read and changed
 * through the Server. In an agent's turn its `SPACE_RUN_TOKEN` is used, else the operator's token.
 */

/** The client with the turn's run token when there is one. */
export async function turnClient(ctx: Ctx): Promise<Client> {
  const base = await ctx.client();
  const token = ctx.io.env.SPACE_RUN_TOKEN?.trim();
  return token ? new Client({ ...base.target, token }, ctx.io.fetch) : base;
}

/** A dashboard by its id, or by its title when only one has it. */
async function find(c: Client, name: string): Promise<DashboardView> {
  const { dashboards } = await c.get<DashboardList>("/api/dashboards");
  const byId = dashboards.find((d) => d.id === name);
  if (byId) return byId;
  const byTitle = dashboards.filter((d) => [d.title, boardTitle(d, true), boardTitle(d, false)].some((title) => title.toLowerCase() === name.trim().toLowerCase()));
  if (byTitle.length > 1) throw new UsageError(`${byTitle.length} dashboards are called ${name}; use an id: ${byTitle.map((d) => d.id).join(", ")}`);
  if (!byTitle[0]) throw new UsageError(`no dashboard ${name}; space dashboard list shows them`);
  return byTitle[0];
}

type NewItem = Pick<DashboardItem, "ref"> & Partial<DashboardItem>;

/** Changes a dashboard's cards; when someone else changed it meanwhile, the change is made again on the newer one. */
async function edit(c: Client, d: DashboardView, fn: (items: DashboardItem[]) => NewItem[]): Promise<DashboardView> {
  let cur = d;
  for (let tries = 0; ; tries++) {
    try {
      return (await c.json<{ dashboard: DashboardView }>("PATCH", `/api/dashboards/${encodeURIComponent(cur.id)}`, { items: fn(cur.items), base: cur.updatedAt })).dashboard;
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 409 || tries >= 4) throw e;
      cur = await find(c, d.id);
    }
  }
}

function refs(raw: string[]): string[] {
  for (const r of raw) if (!parseRef(r)) throw new UsageError(`${r} is not a card: widget:APP/NAME, app:APP, component:ID, conversation:ID or dashboard:ID`);
  return raw;
}

function size(raw: string | undefined): { w: number; h: number } | undefined {
  if (raw === undefined) return undefined;
  const m = /^(\d{1,2}(?:\.\d+)?)x(\d{1,2}(?:\.\d+)?)$/.exec(raw);
  if (!m) throw new UsageError(`--size is COLUMNSxROWS, like 2x2, not ${raw}`);
  return { w: Number(m[1]), h: Number(m[2]) };
}

function place(raw: string | undefined): { x: number; y: number } | undefined {
  if (raw === undefined) return undefined;
  const m = /^(-?\d{1,4}(?:\.\d+)?),(-?\d{1,4}(?:\.\d+)?)$/.exec(raw);
  if (!m) throw new UsageError(`--at is COLUMN,ROW of the card's top left corner, like 2,0, not ${raw}`);
  return { x: Number(m[1]), y: Number(m[2]) };
}

/** The card a person names: its ref, its id, or its number in `show`. */
function indexOf(items: DashboardItem[], name: string): number {
  const i = /^\d{1,2}$/.test(name) ? Number(name) - 1 : items.findIndex((x) => x.ref === name || x.id === name);
  if (!items[i]) throw new UsageError(`no card ${name} on this dashboard; space dashboard show lists them`);
  return i;
}

function print(ctx: Ctx, d: DashboardView): number {
  if (ctx.flags.json) return ctx.print.data({ ok: true, dashboard: d }), 0;
  ctx.print.line(`${d.title}  ${d.id}`);
  ctx.print.table(d.items.map((i, n) => ({ ...i, n: n + 1 })), [
    { title: "#", get: (i) => i.n, align: "right" },
    { title: "card", get: (i) => i.ref },
    { title: "size", get: (i) => `${i.w}x${i.h}` },
    { title: "at", get: (i) => (i.x === undefined || i.y === undefined ? "" : `${i.x},${i.y}`) },
  ], "no cards yet");
  ctx.print.line(showLine("dashboard", d.id));
  return 0;
}

const list = async (ctx: Ctx, argv: string[]) => {
  noMore(parseArgs(argv, {}).positional, 0);
  const r = await (await turnClient(ctx)).get<DashboardList>("/api/dashboards");
  if (ctx.flags.json) return ctx.print.data(r), 0;
  const now = Date.now();
  ctx.print.table(r.dashboards, [
    { title: "id", get: (d) => d.id },
    { title: "title", get: (d) => d.title },
    { title: "cards", get: (d) => String(d.items.length), align: "right" },
    { title: "changed", get: (d) => ago(new Date(d.updatedAt).toISOString(), now) },
  ]);
  return 0;
};

const cards = async (ctx: Ctx, argv: string[]) => {
  const { positional } = parseArgs(argv, {});
  noMore(positional, 1);
  const c = await turnClient(ctx);
  const [offered, made] = await Promise.all([c.get<{ apps: string[]; widgets: { id: string }[] }>("/api/dashboards/cards"), c.get<{ components: { id: string; title: string }[] }>("/api/components")]);
  const word = positional[0]?.toLowerCase() ?? "";
  const all = [...offered.widgets.map((w) => ({ ref: `widget:${w.id}`, title: "" })), ...offered.apps.map((a) => ({ ref: `app:${a}`, title: "" })), ...made.components.map((x) => ({ ref: `component:${x.id}`, title: x.title }))].filter((x) => `${x.ref} ${x.title}`.toLowerCase().includes(word));
  if (ctx.flags.json) return ctx.print.data({ ok: true, cards: all }), 0;
  for (const x of all) ctx.print.line(x.title ? `${x.ref}  ${x.title}` : x.ref);
  return 0;
};

const show = async (ctx: Ctx, argv: string[]) => {
  const { positional } = parseArgs(argv, {});
  noMore(positional, 1);
  return print(ctx, await find(await turnClient(ctx), need(positional, 0, "DASHBOARD")));
};

const create = async (ctx: Ctx, argv: string[]) => {
  const { positional } = parseArgs(argv, {});
  const title = need(positional, 0, "TITLE");
  const items = refs(positional.slice(1)).map((ref) => ({ ref }));
  return print(ctx, (await (await turnClient(ctx)).json<{ dashboard: DashboardView }>("POST", "/api/dashboards", { title, items })).dashboard);
};

const add = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { size: { kind: "value" } });
  const name = need(positional, 0, "DASHBOARD");
  need(positional, 1, "CARD");
  const wh = size(flags.size);
  const added = refs(positional.slice(1)).map((ref) => ({ ref, ...wh }));
  const c = await turnClient(ctx);
  return print(ctx, await edit(c, await find(c, name), (items) => [...items, ...added]));
};

const remove = async (ctx: Ctx, argv: string[]) => {
  const { positional } = parseArgs(argv, {});
  const name = need(positional, 0, "DASHBOARD");
  const card = need(positional, 1, "CARD");
  noMore(positional, 2);
  const c = await turnClient(ctx);
  const d = await find(c, name);
  const gone = d.items[indexOf(d.items, card)]!.id;
  return print(ctx, await edit(c, d, (items) => items.filter((i) => i.id !== gone)));
};

const move = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { size: { kind: "value" }, at: { kind: "value" } });
  const name = need(positional, 0, "DASHBOARD");
  const card = need(positional, 1, "CARD");
  noMore(positional, 3);
  const change = { ...size(flags.size), ...place(flags.at) };
  const to = positional[2] === undefined ? undefined : Number(positional[2]);
  if (to === undefined && !Object.keys(change).length) throw new UsageError("say where the card goes (--at COLUMN,ROW), its --size, or its new position in the list (1 is first)");
  if (to !== undefined && (!Number.isInteger(to) || to < 1)) throw new UsageError(`a position is a number from 1, not ${positional[2]}`);
  const c = await turnClient(ctx);
  const d = await find(c, name);
  const id = d.items[indexOf(d.items, card)]!.id;
  return print(
    ctx,
    await edit(c, d, (items) => {
      const i = items.findIndex((x) => x.id === id);
      if (i < 0) return items;
      const next = [...items];
      const [it] = next.splice(i, 1);
      next.splice(to === undefined ? i : to - 1, 0, { ...it!, ...change });
      return next;
    }),
  );
};

const rename = async (ctx: Ctx, argv: string[]) => {
  const { positional } = parseArgs(argv, {});
  const name = need(positional, 0, "DASHBOARD");
  const title = need(positional, 1, "TITLE");
  noMore(positional, 2);
  const c = await turnClient(ctx);
  const d = await find(c, name);
  return print(ctx, (await c.json<{ dashboard: DashboardView }>("PATCH", `/api/dashboards/${encodeURIComponent(d.id)}`, { title })).dashboard);
};

const del = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { yes: { kind: "bool" } });
  const name = need(positional, 0, "DASHBOARD");
  noMore(positional, 1);
  const c = await turnClient(ctx);
  const d = await find(c, name);
  if (!(await confirm(ctx, flags.yes, `delete the dashboard ${d.title}?`))) return 1;
  await c.delete(`/api/dashboards/${encodeURIComponent(d.id)}`);
  if (ctx.flags.json) return ctx.print.data({ ok: true, id: d.id }), 0;
  ctx.print.line(`Deleted ${d.title}. Its apps and components stay.`);
  return 0;
};

export const dashboardNoun: Noun = {
  name: "dashboard",
  summary: "pages of cards: widgets, apps, components, conversations (docs/dashboards.md)",
  verbs: {
    list: { usage: "", summary: "every dashboard", example: "space dashboard list", run: list },
    cards: { usage: "[WORD]", summary: "what a card can show", example: "space dashboard cards todo", run: cards },
    show: { usage: "DASHBOARD", summary: "its cards, and the line that shows it in a conversation", example: "space dashboard show home", run: show },
    create: { usage: "TITLE [CARD]...", summary: "make one", example: 'space dashboard create "This week" widget:todo/today app:calendar', run: create },
    add: { usage: "DASHBOARD CARD... [--size 2x2]", summary: "add cards at the end; a size is COLUMNSxROWS, at most 4x12, on a canvas 8x12; an app at 1x1 is its icon, half a column wide on a page", example: "space dashboard add home component:3f9a --size 2x3", run: add },
    remove: { usage: "DASHBOARD CARD", summary: "take a card off, by its number or name", example: "space dashboard remove home 3", run: remove },
    move: { usage: "DASHBOARD CARD [POSITION] [--at 2,0] [--size 2x2]", summary: "move a card to COLUMN,ROW (columns are 0 to 3, an icon also at a half like 0.5, on a canvas any), give it another size, or another position in the list a phone shows", example: "space dashboard move home app:calendar --at 2,0", run: move },
    rename: { usage: "DASHBOARD TITLE", summary: "give it another title", example: 'space dashboard rename "This week" Kyoto', run: rename },
    delete: { usage: "DASHBOARD [--yes]", summary: "delete it; Home stays", example: "space dashboard delete Kyoto --yes", run: del },
  },
};
