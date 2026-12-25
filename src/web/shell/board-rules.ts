import { DASHBOARD_COLUMNS, DASHBOARD_ROWS, type DashboardItem, type DashboardView } from "../../space/dashboards/types.ts";

/** A dashboard's rules without the page: columns, moves, sizes, which apps are live, and what is still to save. */

/** Columns for a page `width` px wide: four, two on a tablet, one on a phone. */
export const columnsFor = (width: number): number => (width >= 860 ? DASHBOARD_COLUMNS : width >= 520 ? 2 : 1);

/** `items` with the card `id` at position `to`. */
export function moveItem<T extends { id: string }>(items: T[], id: string, to: number): T[] {
  const from = items.findIndex((i) => i.id === id);
  const at = Math.max(0, Math.min(items.length - 1, to));
  if (from < 0 || from === at) return items;
  const next = [...items];
  next.splice(at, 0, ...next.splice(from, 1));
  return next;
}

/** `items` with `it` at the end; as they are when it is there already: a save whose answer was lost is made again. */
export const addItem = (items: DashboardItem[], it: DashboardItem): DashboardItem[] => (items.some((i) => i.id === it.id) ? items : [...items, it]);

export function resizeItem(items: DashboardItem[], id: string, w: number, h: number): DashboardItem[] {
  const within = (v: number, max: number) => Math.max(1, Math.min(max, Math.round(v)));
  return items.map((i) => (i.id === id ? { ...i, w: within(w, DASHBOARD_COLUMNS), h: within(h, DASHBOARD_ROWS) } : i));
}

/** Whole apps that may run at once on a dashboard. */
export const MAX_LIVE = 4;

/** The live cards after `id` was opened: the one opened longest ago gives way. */
export const openLive = (live: string[], id: string): string[] => [...live.filter((x) => x !== id), id].slice(-MAX_LIVE);

const LOOPBACK = /^(localhost|127(\.\d+){3}|\[::1\])$/;
/** The last two labels of a host name, a close stand-in for its registrable domain; an address is itself. */
const siteOf = (host: string) => (LOOPBACK.test(host) || /^[\d.]+$/.test(host) || host.startsWith("[") ? host : host.split(".").slice(-2).join("."));

/**
 * Whether the app at `href` can run in a frame of this page. An app's own sign-in is a cookie that is
 * sent only when both are on one site. An installed app (`/_space/…`) opens through the gateway's
 * sign-in page, which refuses every frame (packages/gateway.ts). A refused frame tells the page
 * nothing, so it is decided here.
 */
export function canFrame(href: string, page: string): boolean {
  if (!URL.canParse(href, page)) return false;
  const at = new URL(page);
  const to = new URL(href, at);
  return /^https?:$/.test(at.protocol) && to.protocol === at.protocol && !to.pathname.startsWith("/_space/") && siteOf(to.hostname) === siteOf(at.hostname);
}

export type Edit = (d: { title: string; items: DashboardItem[] }) => { title: string; items: DashboardItem[] };
/** The Server's answer to a save: the new dashboard, the newer one that was there already, a refusal, or no answer. */
export type SaveAnswer = { saved: DashboardView } | { newer: DashboardView } | { refused: string } | { failed: string };

/**
 * One dashboard being edited. An edit shows at once and is saved behind it, one save at a time; when
 * an agent changed the dashboard meanwhile, the edits not yet saved are made again on its version.
 */
export class BoardDraft {
  private pending: Edit[] = [];
  private busy = false;
  error: string | null = null;

  constructor(
    private base: DashboardView,
    private readonly send: (base: DashboardView, next: { title: string; items: DashboardItem[] }) => Promise<SaveAnswer>,
    private readonly changed: () => void,
  ) {}

  get view(): DashboardView {
    return this.pending.length ? { ...this.base, ...this.apply() } : this.base;
  }

  /** The lists were read again. */
  heard(d: DashboardView): void {
    if (d.updatedAt <= this.base.updatedAt) return;
    this.base = d;
    this.changed();
  }

  edit(fn: Edit): void {
    this.pending.push(fn);
    this.changed();
    void this.save();
  }

  /** Again after no answer. */
  async save(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.error = null;
    for (let conflicts = 0; this.pending.length; ) {
      const count = this.pending.length;
      const r = await this.send(this.base, this.apply());
      if ("newer" in r && conflicts++ < 5) {
        this.base = r.newer;
        continue;
      }
      if ("saved" in r) this.base = r.saved;
      if ("saved" in r || "refused" in r) this.pending.splice(0, count);
      if (!("saved" in r)) {
        this.error = "refused" in r ? r.refused : "failed" in r ? r.failed : "";
        break;
      }
      this.changed();
    }
    this.busy = false;
    this.changed();
  }

  /** Whether the last save got no answer, so the same edits can be sent again. */
  get waiting(): boolean {
    return this.error !== null && this.pending.length > 0;
  }

  private apply() {
    return this.pending.reduce<{ title: string; items: DashboardItem[] }>((d, fn) => fn(d), { title: this.base.title, items: this.base.items });
  }
}
