import { type Decoder, number, object, oneOf, optional, string } from "../decode.ts";

/**
 * Dashboards and the rail (docs/unified-shell.md#dashboards), shared with the shell. A dashboard is a
 * page of cards; it has no process and no source.
 */

/** The columns of the page; on the canvas, those that cards without a place of their own fill, row by row. */
export const DASHBOARD_COLUMNS = 4;
/** Places and sizes are saved by a quarter of a column or a row; the page goes by whole ones. */
export const CELL_STEP = 0.25;
/** The smallest and the largest card, in columns and rows. */
export const CARD_SIZE = { min: 0.5, w: 8, h: 12 };
/** How far from the start a card may be, in columns or rows, either way. */
export const CANVAS_REACH = 1000;

/**
 * `ref`: `widget:<id>`, `app:<entry id>` (1x1 is its icon, larger is the app itself), `component:<id>`,
 * `conversation:<id>` or `dashboard:<id>` (a link). A card is `w` columns by `h` rows, with its top left
 * corner at `x`, `y`; without them it takes the first free place. The list's order is the reading order,
 * which a phone shows.
 */
export type DashboardItem = { id: string; ref: string; w: number; h: number; x?: number | undefined; y?: number | undefined };
export const dashboardItem: Decoder<DashboardItem> = object({ id: string, ref: string, w: number, h: number, x: optional(number), y: optional(number) });
/** How the cards are laid out: `page`, in columns of fixed width that scroll down; `canvas`, without an edge. */
export const DASHBOARD_LAYOUTS = ["page", "canvas"] as const;
export type DashboardLayout = (typeof DASHBOARD_LAYOUTS)[number];
export const dashboardLayout: Decoder<DashboardLayout> = oneOf(DASHBOARD_LAYOUTS);
/** `layout`: none is `page`. `fills`: a new Space's Home, which still takes the first card of an app that arrives. */
export type DashboardView = { id: string; title: string; items: DashboardItem[]; layout?: DashboardLayout | undefined; fills?: true | undefined; createdAt: number; updatedAt: number };

/** `GET /api/dashboards`: every dashboard, and the rail's pinned entries (`app:`, `agent:`, `dashboard:`, `builtin:` refs) in order. */
export type DashboardList = { ok: true; dashboards: DashboardView[]; rail: string[] };

/** The dashboard every Space has; it cannot be deleted. */
export const HOME_DASHBOARD = "home";

/** The titles the first dashboards get (seed.ts) when their screen has no name: Home's, then by number. */
export const firstTitle = (zh: boolean, n?: number): string => (n === undefined ? (zh ? "主页" : "Home") : `${zh ? "仪表盘" : "Dashboard"} ${n}`);

/** A dashboard's title to show: one it was made with follows the reader's language, one a person wrote stays. */
export function boardTitle(d: { id: string; title: string }, zh: boolean): string {
  const is = (n?: number) => d.title === firstTitle(true, n) || d.title === firstTitle(false, n);
  if (d.id === HOME_DASHBOARD && is()) return firstTitle(zh);
  const n = Number(/ (\d+)$/.exec(d.title)?.[1]);
  return n && is(n) ? firstTitle(zh, n) : d.title;
}

export const REF_KINDS = ["widget", "app", "component", "conversation", "dashboard"] as const;
export type RefKind = (typeof REF_KINDS)[number];

/** `widget:mac/notes/recent` → its kind and id; null for anything a dashboard does not hold. */
export function parseRef(ref: string): { kind: RefKind; id: string } | null {
  const i = ref.indexOf(":");
  const kind = REF_KINDS.find((k) => k === ref.slice(0, i));
  const id = ref.slice(i + 1);
  return kind && id ? { kind, id } : null;
}

/**
 * The size a card gets when none is asked for. A row is half the height of a widget's `1x1`, so an app's
 * icon takes one row and a widget two; `widget` is the widget's own size (`2x1`).
 */
export function defaultSize(kind: RefKind, widget?: string): { w: number; h: number } {
  if (kind === "app" || kind === "dashboard" || kind === "conversation") return { w: 1, h: 1 };
  if (kind === "component") return { w: 2, h: 2 };
  const m = kind === "widget" ? /^([1-4])x([1-4])$/.exec(widget ?? "") : null;
  return m ? { w: Number(m[1]), h: Number(m[2]) * 2 } : { w: 1, h: 2 }; // a widget not known here
}

/**
 * `GET /api/dashboards/watch` (server-sent events): the dashboards or the rail changed; a component has a
 * new version or title (`version` null: deleted); a component's state changed (`by`: the page that wrote it);
 * a made widget changed, by its agent or by a tick, or was deleted;
 * the shell's look, layout or parts changed (docs/interface.md).
 */
export type BoardNews = { type: "dashboards" } | { type: "component"; id: string; version: number | null } | { type: "state"; id: string; rev: number; by: string | null } | { type: "widget"; id: string } | { type: "interface"; rev: number };
