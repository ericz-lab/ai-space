import { type BoardCaller, BoardError } from "../dashboards/service.ts";
import type { BoardNews } from "../dashboards/types.ts";
import { WIDGET_SIZES, type WidgetSize } from "../manifest/manifest.ts";
import type { WidgetActResult, WidgetView } from "../panel/widgets.ts";
import { SPACE_APP } from "../space-app.ts";
import { UNREADABLE, checkPayload, checksOf, itemsOf, readPayload, unreadable, withDone } from "./payload.ts";
import type { Kept, MadeRow, MadeWidgetStore } from "./store.ts";
import { type MadePayload, type MadeWidget, type MadeWidgetView, madeName, madeWidgetId } from "./types.ts";

/** Made widgets: what may be stored, who may change it, and how one is shown among the apps' (docs/dashboards.md#made-widgets). */

const MAX_WIDGETS = 100;
const DEFAULT_ICON = "🧩";
const REFRESH_MS = 60_000;
/** One emoji: an address would be fetched by whatever draws the card. */
const EMOJI = /^(?:\p{RGI_Emoji}|\p{Extended_Pictographic})$/v;

export type MadeWidgetServiceOptions = {
  store: MadeWidgetStore;
  /** Tells the open pages. */
  tell: (news: BoardNews) => void;
  /** Takes a deleted widget off every dashboard, and out of what the panel's layout remembers of it. */
  forget: (ref: string, widget: string) => void;
  /** The conversation a turn belongs to, when known. */
  conversationOf?: (runId: string) => string | null;
  /** The texts of the scheduled orders in the topic this turn works for; the person wrote or approved them. */
  scheduled?: (by: NonNullable<BoardCaller>) => string[];
  now?: () => number;
  newId?: () => string;
};

export class MadeWidgetService {
  constructor(private readonly opts: MadeWidgetServiceOptions) {}

  list(): MadeWidget[] {
    return this.opts.store.list().map((r) => r.widget);
  }

  get(id: string): MadeWidgetView {
    return shown(this.row(id));
  }

  create(given: { title?: unknown; icon?: unknown; size?: unknown; payload?: unknown }, by: BoardCaller): MadeWidgetView {
    if (this.opts.store.count() >= MAX_WIDGETS) throw new BoardError(409, `at most ${MAX_WIDGETS} widgets; delete some first`);
    const at = this.now();
    const widget: MadeWidget = {
      id: this.opts.newId?.() ?? Buffer.from(crypto.getRandomValues(new Uint8Array(6))).toString("hex"),
      title: titleOf(given.title),
      icon: given.icon === undefined ? DEFAULT_ICON : iconOf(given.icon),
      size: given.size === undefined ? "1x1" : sizeOf(given.size),
      agent: by?.agent ?? null,
      conversationId: by ? (this.opts.conversationOf?.(by.runId) ?? null) : null,
      createdAt: at,
      updatedAt: at,
    };
    return this.put({ widget, kept: keep(checkPayload(given.payload), [], at) });
  }

  /** New content replaces the whole of the old; a tick stays on a check that is still there, unless the content says `done` itself. */
  update(id: string, patch: { title?: unknown; icon?: unknown; size?: unknown; payload?: unknown }, by: BoardCaller): MadeWidgetView {
    const cur = this.row(id);
    if (by && cur.widget.agent !== by.agent && !this.onSchedule(id, by)) {
      throw new BoardError(403, `an agent changes only the widgets it made. A scheduled order may also keep one current: its text must name ${madeName(id)}`);
    }
    if (patch.title === undefined && patch.icon === undefined && patch.size === undefined && patch.payload === undefined) throw new BoardError(400, "nothing to change: send title, icon, size or payload");
    const at = Math.max(this.now(), cur.widget.updatedAt + 1);
    const widget: MadeWidget = {
      ...cur.widget,
      ...(patch.title !== undefined ? { title: titleOf(patch.title) } : {}),
      ...(patch.icon !== undefined ? { icon: iconOf(patch.icon) } : {}),
      ...(patch.size !== undefined ? { size: sizeOf(patch.size) } : {}),
      updatedAt: at,
    };
    return this.put({ widget, kept: patch.payload === undefined ? cur.kept : keep(checkPayload(patch.payload), cur.kept.done, at) });
  }

  remove(id: string, by: BoardCaller): void {
    const { widget } = this.row(id);
    if (by && widget.agent !== by.agent) throw new BoardError(403, "an agent deletes only the widgets it made");
    this.opts.store.remove(id);
    this.opts.forget(`widget:${madeWidgetId(id)}`, madeWidgetId(id));
    this.opts.tell({ type: "widget", id });
  }

  // ------------------------------------------------------------------ among the apps' widgets

  /** As `GET /api/widgets` lists them. */
  views(): WidgetView[] {
    return this.opts.store.list().map(view);
  }

  /** What a dashboard may hold of them. */
  cards(): { id: string; size: string; title: string }[] {
    return this.list().map((w) => ({ id: madeWidgetId(w.id), size: w.size, title: w.title }));
  }

  /**
   * The person's press on a check: as `wanted` says, or without it ticked when it was not and the other way round.
   * A card may be older than the last tick, so a client that says what the person wants cannot undo one made elsewhere.
   */
  act(id: string, action: unknown, wanted?: unknown): WidgetActResult {
    const row = this.opts.store.get(id);
    if (!row) return { ok: false, status: 404, error: `no widget ${madeName(id)}` };
    if (typeof action !== "string" || !checksOf(readPayload(row.kept.json)).has(action)) return { ok: false, status: 404, error: "the widget has no such check (it may have changed meanwhile)" };
    if (wanted !== undefined && typeof wanted !== "boolean") return { ok: false, status: 400, error: "done must be true or false" };
    const was = row.kept.done.includes(action);
    const now = wanted ?? !was;
    if (now === was) return { ok: true, widget: view(row) };
    const done = now ? [...row.kept.done, action] : row.kept.done.filter((d) => d !== action);
    this.opts.store.setDone(id, done);
    this.opts.tell({ type: "widget", id });
    return { ok: true, widget: view({ ...row, kept: { ...row.kept, done } }) };
  }

  /** Nothing to fetch: the card as it is kept. */
  refresh(id: string): WidgetActResult {
    const row = this.opts.store.get(id);
    return row ? { ok: true, widget: view(row) } : { ok: false, status: 404, error: `no widget ${madeName(id)}` };
  }

  // ------------------------------------------------------------------

  /**
   * Whether this turn keeps the widget current for a scheduled order. Another agent than its maker runs such a
   * turn (the Director, or the team member it gives the work to), so what counts is that the order names the
   * widget; an app's agent never gets here.
   */
  private onSchedule(id: string, by: NonNullable<BoardCaller>): boolean {
    return by.agent.startsWith(`${SPACE_APP}/`) && (this.opts.scheduled?.(by) ?? []).some((text) => text.includes(madeName(id)));
  }

  private put(row: MadeRow): MadeWidgetView {
    this.opts.store.put(row);
    this.opts.tell({ type: "widget", id: row.widget.id });
    return shown(row);
  }

  private row(id: string): MadeRow {
    const r = this.opts.store.get(id);
    if (!r) throw new BoardError(404, `no widget ${madeName(id)}`);
    return r;
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }
}

/** The content to keep: `done` lives beside it, `before` the checks ticked until now. */
function keep(payload: MadePayload, before: string[], at: number): Kept {
  const done = [...checksOf(payload)].flatMap(([id, says]) => ((says ?? before.includes(id)) ? [id] : []));
  return { json: JSON.stringify(withDone(payload, new Set())), at, done };
}

const shown = ({ widget, kept }: MadeRow): MadeWidgetView => ({ ...widget, payload: withDone(readPayload(kept.json), new Set(kept.done)) });

function view(row: MadeRow): WidgetView {
  const { payload: p, ...w } = shown(row);
  const blocks = p.blocks ?? p.views?.[0]?.blocks;
  return {
    id: madeWidgetId(w.id),
    app: SPACE_APP,
    name: madeName(w.id),
    title: w.title,
    icon: w.icon,
    link: w.conversationId ? `/#/talk/${encodeURIComponent(w.conversationId)}` : "",
    kind: "items",
    size: sizeOf(w.size),
    refreshMs: REFRESH_MS,
    ...(w.conversationId ? { conversation: w.conversationId } : {}),
    ok: true,
    items: p.items ?? itemsOf(blocks ?? []),
    ...(blocks ? { blocks } : {}),
    ...(p.views ? { views: p.views } : {}),
    asOf: p.asOf ?? new Date(row.kept.at).toISOString(),
    ...(p.staleAfter ? { staleAfterMs: Math.round(p.staleAfter * 1000) } : {}),
  };
}

function titleOf(raw: unknown): string {
  const t = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
  if (!t || t.length > 80) throw new BoardError(400, "title must be 1 to 80 characters");
  if (unreadable(t)) throw new BoardError(400, `title ${UNREADABLE}`);
  return t;
}

function iconOf(raw: unknown): string {
  if (typeof raw !== "string" || !EMOJI.test(raw)) throw new BoardError(400, "icon must be one emoji");
  return raw;
}

function sizeOf(raw: unknown): WidgetSize {
  const size = WIDGET_SIZES.find((s) => s === raw);
  if (!size) throw new BoardError(400, `size must be one of ${WIDGET_SIZES.join(", ")}`);
  return size;
}
