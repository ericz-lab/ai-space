import { type BoardCaller, BoardError, type DashboardService, MAX_RAIL } from "../dashboards/service.ts";
import type { Catalogue } from "../dashboards/seed.ts";
import { checkPatch } from "./check.ts";
import type { InterfaceStore } from "./store.ts";
import { type Changed, DEFAULT_INTERFACE, type Interface, type InterfaceView } from "./types.ts";

/** How the interface changes and is taken back (docs/interface.md). */

/** The change was made on an older copy: refused, with the present one. */
export class InterfaceMoved extends BoardError {
  constructor(readonly view: InterfaceView) {
    super(409, "the interface changed meanwhile");
  }
}

export type InterfaceServiceOptions = {
  store: InterfaceStore;
  /** The rail is theirs, in the same database; so is the news stream. */
  dashboards: Pick<DashboardService, "rail" | "railOf" | "setRail" | "has" | "offered" | "tell" | "watch">;
  componentExists: (id: string) => boolean;
  now?: () => number;
  newId?: () => string;
};

/** What each word of a change's `what` stands for. */
const TOUCHED: [Changed, (i: Interface) => unknown][] = [
  ["theme", (i) => i.look.theme],
  ["colours", (i) => [i.look.light, i.look.dark]],
  ["text", (i) => i.look.text],
  ["density", (i) => i.look.density],
  ["corners", (i) => i.look.radius],
  ["rail", (i) => [i.layout.railSide, i.layout.railWidth, i.layout.recent, i.layout.hide]],
  ["start", (i) => [i.layout.title, i.layout.shortcuts]],
  ["open", (i) => i.layout.open],
  ["parts", (i) => i.parts],
];

const touched = (before: Interface, after: Interface, rail: boolean): Changed[] =>
  TOUCHED.filter(([name, of]) => (name === "rail" && rail) || !Bun.deepEquals(of(before), of(after))).map(([name]) => name);

const randomId = () => Buffer.from(crypto.getRandomValues(new Uint8Array(6))).toString("hex");

export class InterfaceService {
  constructor(private readonly opts: InterfaceServiceOptions) {
    opts.dashboards.watch((news) => {
      if (news.type === "dashboards") this.settle();
    });
  }

  view(): InterfaceView {
    const { doc, rev } = this.current();
    return { ok: true, interface: doc, rail: this.opts.dashboards.rail(), rev, changes: this.opts.store.changes() };
  }

  /** An `InterfacePatch` as sent. */
  change(raw: unknown, by: BoardCaller): InterfaceView {
    const patch = checkPatch(raw, this.opts.newId ?? randomId);
    this.onto(patch.base);
    const { doc } = this.current();
    const next: Interface = { look: { ...doc.look, ...patch.look }, layout: { ...doc.layout, ...patch.layout }, parts: patch.parts ?? doc.parts };
    if (patch.parts) this.partsExist(patch.parts.map((p) => p.ref), new Set(doc.parts.map((p) => p.ref)));
    if (next.layout.open !== doc.layout.open && this.gone(next.layout.open)) throw new BoardError(400, `layout.open: there is no ${next.layout.open.replace(":", " ")}`);
    return this.save(next, by, patch.rail === undefined ? undefined : this.opts.dashboards.railOf(patch.rail));
  }

  /** Everything but the rail's pinned entries, which have no default; a change like any other, so it can be undone. */
  reset(by: BoardCaller): InterfaceView {
    return this.save(DEFAULT_INTERFACE, by);
  }

  /** Takes the newest change back, whoever made it. `base` as in a change: what the person saw when they asked. */
  undo(base?: number): InterfaceView {
    this.onto(base);
    const { store, dashboards } = this.opts;
    const { doc, rev } = this.current();
    store.atomic(() => {
      let last = store.pop();
      if (!last) throw new BoardError(409, "there is no change to undo");
      // A change whose component was deleted since has nothing left to take back: the one before it is meant.
      while (last && !last.rail && Bun.deepEquals(this.settled(last.before), doc)) last = store.pop();
      if (!last) return;
      store.put(this.settled(last.before), rev + 1);
      if (last.rail) dashboards.setRail(railBefore(last.rail, dashboards.rail()));
    });
    return this.told();
  }

  private save(next: Interface, by: BoardCaller, rail?: string[]): InterfaceView {
    const { store, dashboards } = this.opts;
    const { doc, rev } = this.current();
    const pinned = dashboards.rail();
    const moved = rail !== undefined && !Bun.deepEquals(rail, pinned);
    if (!moved && !touched(doc, next, false).length) return this.view();
    store.atomic(() => {
      // What one turn changes step by step was asked for once, so it is one change, taken back at once.
      const begun = by && store.lastRun() === by.runId ? store.pop() : null;
      const before = begun?.before ?? doc;
      const around = moved ? { before: begun?.rail ? railBefore(begun.rail, pinned) : pinned, after: rail } : (begun?.rail ?? null);
      const what = touched(before, next, around !== null && !Bun.deepEquals(around.before, around.after));
      if (what.length) store.push({ at: (this.opts.now ?? Date.now)(), by: by?.agent ?? null, run: by?.runId ?? null, what, before, rail: around });
      store.put(next, rev + 1);
      if (moved) dashboards.setRail(rail);
    });
    return this.told();
  }

  private onto(base: number | undefined): void {
    const view = this.view();
    if (base !== undefined && base !== view.rev) throw new InterfaceMoved(view);
  }

  private told(): InterfaceView {
    const view = this.view();
    this.opts.dashboards.tell({ type: "interface", rev: view.rev });
    return view;
  }

  /** The document without what is gone; that is saved with the news of its going (`settle`). */
  private current(): { doc: Interface; rev: number } {
    const { doc, rev } = this.opts.store.read();
    return { doc: this.settled(doc), rev };
  }

  /** A component or dashboard may have been deleted: no change of the person's, so nothing to undo. */
  private settle(): void {
    const { doc, rev } = this.opts.store.read();
    const next = this.settled(doc);
    if (Bun.deepEquals(doc, next)) return;
    this.opts.store.put(next, rev + 1);
    this.told();
  }

  /** A widget stays although its app is away: a machine that comes back brings it again. */
  private settled(doc: Interface): Interface {
    return {
      ...doc,
      layout: this.gone(doc.layout.open) ? { ...doc.layout, open: DEFAULT_INTERFACE.layout.open } : doc.layout,
      parts: doc.parts.filter((p) => !p.ref.startsWith("component:") || this.opts.componentExists(p.ref.slice("component:".length))),
    };
  }

  private gone(open: string): boolean {
    return open.startsWith("dashboard:") && !this.opts.dashboards.has(open.slice("dashboard:".length));
  }

  private partsExist(refs: string[], before: Set<string>): void {
    let offered: Catalogue | undefined;
    for (const ref of refs) {
      if (before.has(ref)) continue;
      const id = ref.slice(ref.indexOf(":") + 1);
      if (ref.startsWith("component:")) {
        if (!this.opts.componentExists(id)) throw new BoardError(400, `there is no component ${id}; space component create makes one, space component list shows them`);
      } else if (!(offered ??= this.opts.dashboards.offered()).widgets.some((w) => w.id === id)) throw new BoardError(400, `there is no widget ${id}; space dashboard cards lists them`);
    }
  }
}

/** The rail before a change, with what the person pinned or took off since. */
function railBefore({ before, after }: { before: string[]; after: string[] }, now: string[]): string[] {
  const kept = before.filter((r) => now.includes(r) || !after.includes(r));
  return [...kept, ...now.filter((r) => !after.includes(r) && !before.includes(r))].slice(0, MAX_RAIL);
}
