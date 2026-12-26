import type { DashboardItem, DashboardView } from "../../space/dashboards/types.ts";

/** A dashboard's rules without the page: the order on a phone, which apps are live, and what is still to save. Its page: page-rules.ts, its canvas: canvas-rules.ts. */

/** A page this narrow (px) shows the cards in one column, in their order, whatever the layout. */
export const isList = (width: number): boolean => width < 520;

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

/** Whole apps that may run at once on a dashboard. */
export const MAX_LIVE = 4;

/** The live cards after `id` was opened: the one opened longest ago gives way. */
export const openLive = (live: string[], id: string): string[] => [...live.filter((x) => x !== id), id].slice(-MAX_LIVE);

/** What the page changes of a dashboard. */
export type Editable = Pick<DashboardView, "title" | "items" | "layout">;
export type Edit = (d: Editable) => Editable;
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
    private readonly send: (base: DashboardView, next: Editable) => Promise<SaveAnswer>,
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

  private apply(): Editable {
    return this.pending.reduce<Editable>((d, fn) => fn(d), { title: this.base.title, items: this.base.items, layout: this.base.layout });
  }
}
