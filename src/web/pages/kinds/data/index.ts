/**
 * The data kind in the app's viewer: the dashboard (dash.ts) in the stage, one part "" (the
 * dashboard). Comments pin to items: a whole block (key = its id) or a mark in it (a bar, a point,
 * a slice, a legend entry, a table cell, a stat's value: `<block>|<series or column>|<category or
 * row>`). On a new version a pin finds its key again, else its block (by id, then by title), else
 * it docks as detached.
 */
import type { DashData } from "../../../../space/pages/kinds/data/engine.ts";
import type { Block } from "../../../../space/pages/kinds/data/format.ts";
import type { Chip, Rect } from "../../types.ts";
import type { WebKind } from "../types.ts";
import { Dashboard, type Saved } from "./dash.ts";
import { STRINGS } from "./strings.ts";

const ICON_CHART = '<path d="M4 20h16"/><rect x="5" y="11" width="3" height="6" rx="1"/><rect x="10.5" y="6" width="3" height="11" rx="1"/><rect x="16" y="9" width="3" height="8" rx="1"/>';

const TYPE_EN: Record<Block["type"], string> = { stat: "number (stat)", line: "line chart", area: "area chart", bar: "bar chart", pie: "pie chart", scatter: "scatter plot", table: "table", text: "text" };

/** What the agent is told about a block: its type, source and fields. */
export function describeBlock(b: Block, file: string | undefined): string {
  const fields: string[] = [];
  if (b.x) fields.push(`x ${b.x}${b.interval ? ` by ${b.interval}` : ""}`);
  if (b.y.length) fields.push(`y ${b.y.join(", ")} (${b.agg ?? "sum"}${b.per ? ` per ${b.per}` : ""})`);
  else if (b.type !== "text" && b.type !== "table") fields.push("count of rows");
  if (b.group?.length) fields.push(`grouped by ${b.group.join(", ")}`);
  if (b.columns?.length) fields.push(`columns ${b.columns.map((c) => c.column).join(", ")}`);
  if (b.where) fields.push(`where ${Object.entries(b.where).map(([k, v]) => `${k} = ${v.join(" or ")}`).join(" and ")}`);
  const src = b.source ? ` from source \`${b.source}\`${file ? ` (${file})` : ""}` : "";
  return `${TYPE_EN[b.type]} block "${b.title || b.id}" (id \`${b.id}\` in dash.json)${src}${fields.length ? `: ${fields.join("; ")}` : ""}`;
}

export const data: WebKind = {
  id: "data",
  marker: "dash.json",
  tag: "data.tag",
  icon: ICON_CHART,
  strings: STRINGS,
  mount(ctx) {
    const d = ctx.data as DashData;
    const lang = document.documentElement.lang.startsWith("zh") ? "zh" : "en";
    const view: Dashboard = new Dashboard({
      host: ctx.host,
      data: d,
      lang,
      t: ctx.t,
      href: (p) => {
        const [path = "", q] = p.split("?");
        return `${ctx.publicUrl(path)}${q ? `?${q}` : ""}`;
      },
      onChange: ctx.events.changed,
      onPress: ctx.events.press,
      onPick: (m, x, y) => {
        const key = m.dataset.key!;
        const id = key.split("|")[0]!;
        const b = view.block(id);
        if (!b) return;
        const whole = key === id;
        const title = b.title || ctx.t(`data.type.${b.type}`);
        const name = m.dataset.name ?? "";
        const val = m.dataset.val ?? "";
        const label = whole ? title : `${title} · ${name}`;
        let detail = describeBlock(b, view.sourceOf(b)?.file);
        if (!whole) detail += `. The part picked: ${name}${val ? ` = ${val}` : ""} (as shown with the current filters)`;
        else if (val) detail += `. It shows: ${val}`;
        ctx.events.pick({ kind: "item", path: "/dash.json", selector: "", key, label: label.slice(0, 120), detail: detail.slice(0, 2000), data: { block: b.id, title: b.title, type: b.type, name: name.slice(0, 200) }, x, y });
      },
      previous: ctx.previous as Saved | undefined,
    });

    /** The element an anchor stands for now; `fallback` when only its block is found. */
    const locate = (a: Chip): { el: Element; fallback: boolean } | null => {
      if (a.kind !== "item" || !a.key) return null;
      const hit = view.find(a.key);
      if (hit) {
        const r = hit.getBoundingClientRect();
        if (r.width || r.height) return { el: hit, fallback: false };
      }
      const blockId = typeof a.data?.block === "string" ? a.data.block : a.key.split("|")[0]!;
      let b = view.block(blockId);
      if (!b && typeof a.data?.title === "string") b = view.byTitle(a.data.title);
      const el = b ? view.blockEl(b.id) : undefined;
      return el ? { el, fallback: a.key !== b!.id } : null;
    };
    const box = (): Rect => ({ x: 0, y: 0, w: ctx.host.clientWidth, h: ctx.host.clientHeight });

    return {
      tipKey: "data.tip",
      part: (id) => (id === "" ? { id: "", title: "", file: "dash.json", w: ctx.host.clientWidth, h: ctx.host.clientHeight } : undefined),
      track: () => {},
      rect: (a) => {
        if (a.kind === "part") return a.part === "" ? box() : null;
        const at = locate(a);
        if (!at) return null;
        const base = ctx.host.getBoundingClientRect();
        const r = at.el.getBoundingClientRect();
        // A mark that is gone (filtered out, or not in this version) pins to its block's top right corner.
        if (at.fallback) return { x: r.right - base.left - 44, y: r.top - base.top + 10, w: 28, h: 20 };
        return { x: r.left - base.left, y: r.top - base.top, w: r.width, h: r.height };
      },
      reveal: (a) => {
        const at = locate(a);
        if (at) view.reveal(at.el);
      },
      setCommenting: (on, accent) => {
        view.setAccent(accent);
        view.commenting = on;
      },
      save: () => view.save(),
      destroy: () => view.destroy(),
    };
  },
};
