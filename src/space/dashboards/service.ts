import type { DashboardStore, Dashboard } from "./store.ts";
import { type Catalogue, HOME_WIDGETS, type Seed, seedDashboards } from "./seed.ts";
import type { Layout } from "../panel/layout.ts";
import { type BoardNews, CANVAS_REACH, CARD_SIZE, CELL_STEP, DASHBOARD_LAYOUTS, type DashboardItem, type DashboardLayout, HOME_DASHBOARD, defaultSize, parseRef } from "./types.ts";

/** What the dashboards may hold and how they change (docs/dashboards.md). */

export class BoardError extends Error {
  constructor(readonly status: number, message: string, readonly dashboard?: Dashboard) {
    super(message);
  }
}

/** Who asks: the person (null), or an agent's turn; `delegation`: the handed-over work it does, if any. */
export type BoardCaller = { agent: string; runId: string; delegation?: number } | null;

const MAX_DASHBOARDS = 100;
const MAX_ITEMS = 60;
export const MAX_RAIL = 50;
const HOME_REF = `dashboard:${HOME_DASHBOARD}`;
const RAIL_REF = /^(app|agent|dashboard|builtin):[^\s]{1,300}$/;

export type DashboardServiceOptions = {
  store: DashboardStore;
  /** The panel's screens, read once for the first dashboards. */
  screens: () => Layout["screens"];
  catalogue: () => Catalogue;
  componentExists: (id: string) => boolean;
  /** Whether this Space has been used: it has, or had, an app besides `arriving`, a conversation or an order. */
  /** The Space's own cards (docs/work.md): offered, but no sign that apps are here. */
  builtin?: () => Catalogue["widgets"];
  used: (arriving?: string) => boolean;
  /** Told once, when the first dashboards are made in a Space nobody has used. */
  onNew?: () => void;
  now?: () => number;
  newId?: () => string;
};

const randomId = () => Buffer.from(crypto.getRandomValues(new Uint8Array(6))).toString("hex");

export class DashboardService {
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly listeners = new Set<(news: BoardNews) => void>();

  constructor(private readonly opts: DashboardServiceOptions) {
    this.now = opts.now ?? Date.now;
    this.newId = opts.newId ?? randomId;
  }

  watch(fn: (news: BoardNews) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  tell(news: BoardNews): void {
    for (const fn of this.listeners) fn(news);
  }

  /** `zh` names the first dashboards when this read makes them. */
  list(zh = false): { dashboards: Dashboard[]; rail: string[] } {
    this.seed(zh);
    return { dashboards: this.opts.store.list(), rail: this.opts.store.rail() };
  }

  /** The apps and widgets a card can show now. */
  offered(): Catalogue {
    const { apps, widgets } = this.opts.catalogue();
    return { apps, widgets: [...widgets, ...(this.opts.builtin?.() ?? [])] };
  }

  get(id: string): Dashboard {
    this.seed(false);
    const d = this.opts.store.get(id);
    if (!d) throw new BoardError(404, `no dashboard ${id}`);
    return d;
  }

  create(title: unknown, items: unknown, by: BoardCaller): Dashboard {
    this.seed(false);
    if (this.opts.store.list().length >= MAX_DASHBOARDS) throw new BoardError(409, `at most ${MAX_DASHBOARDS} dashboards`);
    const at = this.now();
    const d: Dashboard = { id: this.newId(), title: titleOf(title), items: this.itemsOf(items ?? [], []), agent: by?.agent ?? null, layout: "page", createdAt: at, updatedAt: at };
    this.opts.store.put(d);
    this.tell({ type: "dashboards" });
    return d;
  }

  /**
   * `base`: the `updatedAt` the change was made on. When the dashboard moved on since, the change is
   * refused with the present one, so a person and an agent never undo each other's cards.
   */
  change(id: string, patch: { title?: unknown; items?: unknown; layout?: unknown; base?: unknown }): Dashboard {
    const cur = this.get(id);
    if (patch.base !== undefined && patch.base !== cur.updatedAt) throw new BoardError(409, "the dashboard changed meanwhile", cur);
    const next: Dashboard = {
      ...cur,
      ...(patch.title !== undefined ? { title: titleOf(patch.title) } : {}),
      ...(patch.items !== undefined ? { items: this.itemsOf(patch.items, cur.items, id) } : {}),
      ...(patch.layout !== undefined ? { layout: layoutOf(patch.layout) } : {}),
      updatedAt: Math.max(this.now(), cur.updatedAt + 1),
    };
    const { store } = this.opts;
    store.atomic(() => {
      store.put(next);
      // From here on Home's cards are the person's choice. One they put there first shows it in the rail all the same.
      if (cur.fills && !Bun.deepEquals(next.items, cur.items)) {
        if (next.items.length) this.showHome();
        store.setFilling(id, null);
      }
    });
    this.tell({ type: "dashboards" });
    return this.get(id);
  }

  /** An agent's turn deletes only what its agent made. */
  remove(id: string, by: BoardCaller): void {
    if (id === HOME_DASHBOARD) throw new BoardError(409, "Home cannot be deleted");
    const d = this.get(id);
    if (by && d.agent !== by.agent) throw new BoardError(403, "only the person deletes a dashboard this agent did not make");
    this.opts.store.atomic(() => {
      this.opts.store.remove(id);
      this.unpin(`dashboard:${id}`);
    });
    this.tell({ type: "dashboards" });
  }

  has(id: string): boolean {
    this.seed(false);
    return this.opts.store.get(id) !== null;
  }

  rail(): string[] {
    this.seed(false);
    return this.opts.store.rail();
  }

  /** The rail as sent, checked. */
  railOf(raw: unknown): string[] {
    this.seed(false);
    if (!Array.isArray(raw) || !raw.every((r): r is string => typeof r === "string" && RAIL_REF.test(r))) throw new BoardError(400, "the rail must be a list of app:, agent:, dashboard: or builtin: refs");
    // A page that has not heard of a deletion yet must not put the deleted dashboard back.
    const refs = [...new Set(raw)].filter((r) => !r.startsWith("dashboard:") || this.opts.store.get(r.slice("dashboard:".length)));
    if (refs.length > MAX_RAIL) throw new BoardError(400, `at most ${MAX_RAIL} entries`);
    return refs;
  }

  setRail(raw: unknown): string[] {
    const refs = this.railOf(raw);
    const { store } = this.opts;
    store.atomic(() => {
      store.setRail(refs);
      // Pinned by the person, so it is not put there again after they take it off.
      if (refs.includes(HOME_REF) && store.filling(HOME_DASHBOARD) === "waiting") store.setFilling(HOME_DASHBOARD, "filling");
    });
    this.tell({ type: "dashboards" });
    return refs;
  }

  /** An app that was just installed, by the person or an agent, is in the rail at once, after what is there, and its first card on a Home that fills itself. */
  arrived(app: string): void {
    this.seed(false, app);
    const { store } = this.opts;
    const rail = store.rail(), ref = `app:${app}`;
    store.atomic(() => {
      if (!rail.includes(ref) && rail.length < MAX_RAIL) store.setRail([...rail, ref]);
      this.fill(app);
    });
    this.tell({ type: "dashboards" });
  }

  /** An app that had no card has one now, as one an agent goes on building does. */
  carded(app: string): void {
    this.seed(false, app);
    if (this.opts.store.atomic(() => this.fill(app))) this.tell({ type: "dashboards" });
  }

  /** The app's first card goes to a Home that fills itself and has room; whether it did. */
  private fill(app: string): boolean {
    const { store } = this.opts;
    const home = store.get(HOME_DASHBOARD);
    const of = (widget: string) => widget.slice(0, widget.lastIndexOf("/")) === app;
    if (!home?.fills || home.items.length >= HOME_WIDGETS || home.items.some((i) => i.ref.startsWith("widget:") && of(i.ref.slice("widget:".length)))) return false;
    const widget = this.opts.catalogue().widgets.find((w) => of(w.id));
    if (!widget) return false;
    const card = { id: this.newId(), ref: `widget:${widget.id}`, ...defaultSize("widget", widget.size) };
    store.put({ ...home, items: [...home.items, card], updatedAt: Math.max(this.now(), home.updatedAt + 1) });
    this.showHome();
    return true;
  }

  /** Home has a card for the first time: it opens the rail, once. */
  private showHome(): void {
    const { store } = this.opts;
    if (store.filling(HOME_DASHBOARD) !== "waiting") return;
    store.setFilling(HOME_DASHBOARD, "filling");
    const rail = store.rail();
    if (rail.length < MAX_RAIL) store.setRail([HOME_REF, ...rail]);
  }

  /** What `ref` names is gone: it leaves every dashboard. */
  forget(ref: string): void {
    this.opts.store.atomic(() => this.unpin(ref));
    this.tell({ type: "dashboards" });
  }

  private unpin(ref: string): void {
    const { store } = this.opts;
    for (const d of store.list()) if (d.items.some((i) => i.ref === ref)) store.put({ ...d, items: d.items.filter((i) => i.ref !== ref), updatedAt: Math.max(this.now(), d.updatedAt + 1) });
    const rail = store.rail();
    if (rail.includes(ref)) store.setRail(rail.filter((r) => r !== ref));
  }

  /** Items as sent, checked. A card already on the page stays although its app is away; a new one must exist. */
  private itemsOf(raw: unknown, before: DashboardItem[], self?: string): DashboardItem[] {
    if (!Array.isArray(raw)) throw new BoardError(400, "items must be a list of { ref, w?, h?, x?, y? }");
    // One made from a fuller screen of the panel can still be changed, only not grow.
    if (raw.length > Math.max(MAX_ITEMS, before.length)) throw new BoardError(400, `at most ${MAX_ITEMS} cards`);
    const known = new Set(before.map((i) => i.ref));
    const ids = new Set<string>();
    let catalogue: Catalogue | undefined;
    return raw.map((r: unknown, n) => {
      const o = typeof r === "object" && r !== null ? (r as { id?: unknown; ref?: unknown; w?: unknown; h?: unknown; x?: unknown; y?: unknown }) : {};
      const ref = typeof o.ref === "string" ? o.ref : "";
      const p = parseRef(ref);
      if (!p || ref.length > 300 || /\s/.test(ref)) throw new BoardError(400, `items[${n}].ref must be widget:ID, app:ID, component:ID, conversation:ID or dashboard:ID`);
      let widget: string | undefined;
      if (!known.has(ref) || o.w === undefined || o.h === undefined) {
        if (p.kind === "widget" || p.kind === "app") catalogue ??= this.offered();
        widget = p.kind === "widget" ? catalogue?.widgets.find((w) => w.id === p.id)?.size : undefined;
        const there = p.kind === "widget" ? widget !== undefined : p.kind === "app" ? catalogue?.apps.includes(p.id) : p.kind === "component" ? this.opts.componentExists(p.id) : p.kind === "dashboard" ? p.id !== self && this.opts.store.get(p.id) !== null : true;
        if (!known.has(ref) && !there) throw new BoardError(400, p.kind === "dashboard" && p.id === self ? "a dashboard cannot hold itself" : `there is no ${p.kind} ${p.id}`);
      }
      const size = defaultSize(p.kind, widget);
      const id = typeof o.id === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(o.id) && !ids.has(o.id) ? o.id : this.newId();
      ids.add(id);
      const { min } = CARD_SIZE, at = `items[${n}]`;
      return { id, ref, w: cells(o.w, size.w, min, CARD_SIZE.w, `${at}.w`), h: cells(o.h, size.h, min, CARD_SIZE.h, `${at}.h`), ...placeOf(o, before.find((i) => i.id === id), at) };
    });
  }

  /** `arriving`: the app whose installation asks, which does not make the Space a used one. */
  private seed(zh: boolean, arriving?: string): void {
    const { store } = this.opts;
    if (store.get(HOME_DASHBOARD)) return;
    const screens = this.opts.screens(), catalogue = this.opts.catalogue();
    const others = catalogue.apps.some((a) => a !== arriving) || catalogue.widgets.some((w) => w.id.slice(0, w.id.lastIndexOf("/")) !== arriving);
    const fresh = !screens?.length && !others && !this.opts.used(arriving);
    const seed: Seed = seedDashboards(screens, catalogue, { fresh, zh, newId: this.newId });
    const at = this.now();
    store.atomic(() => {
      for (const d of seed.dashboards) store.put({ ...d, title: d.title.slice(0, 60), agent: null, createdAt: at, updatedAt: at });
      store.setRail(seed.rail);
      if (!fresh) return;
      store.setFilling(HOME_DASHBOARD, "waiting");
      this.opts.onNew?.();
    });
  }
}

function titleOf(raw: unknown): string {
  const t = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
  if (!t || t.length > 60) throw new BoardError(400, "title must be 1 to 60 characters");
  return t;
}

function layoutOf(raw: unknown): DashboardLayout {
  const layout = DASHBOARD_LAYOUTS.find((l) => l === raw);
  if (!layout) throw new BoardError(400, `layout must be ${DASHBOARD_LAYOUTS.join(" or ")}`);
  return layout;
}

function cells(raw: unknown, fallback: number, min: number, max: number, where: string): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isInteger(raw / CELL_STEP) || raw < min || raw > max) throw new BoardError(400, `${where} must be a number from ${min} to ${max}, in steps of ${CELL_STEP}`);
  return raw;
}

/** A card's place; one sent without it, by a client that does not know places, keeps the one it has. */
function placeOf(o: { x?: unknown; y?: unknown }, was: DashboardItem | undefined, where: string): { x?: number; y?: number } {
  if (o.x === undefined && o.y === undefined) return was?.x === undefined || was.y === undefined ? {} : { x: was.x, y: was.y };
  if (o.x === undefined || o.y === undefined) throw new BoardError(400, `${where} needs both x and y, or neither`);
  return { x: cells(o.x, 0, -CANVAS_REACH, CANVAS_REACH, `${where}.x`), y: cells(o.y, 0, -CANVAS_REACH, CANVAS_REACH, `${where}.y`) };
}
