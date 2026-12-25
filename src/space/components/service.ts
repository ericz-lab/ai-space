import { type BoardCaller, BoardError } from "../dashboards/service.ts";
import type { BoardNews } from "../dashboards/types.ts";
import type { ComponentStore } from "./store.ts";
import type { ComponentView } from "./types.ts";

/** Components: what may be stored and who may change it (docs/dashboards.md#components). */

/** The most one version's HTML, and the state, may hold, in bytes. */
export const MAX_BYTES = 1024 * 1024;
const MAX_COMPONENTS = 500;

export type ComponentServiceOptions = {
  store: ComponentStore;
  /** Tells the open pages. */
  tell: (news: BoardNews) => void;
  /** Takes a deleted component off every dashboard. */
  forget: (ref: string) => void;
  /** The conversation a turn belongs to, when known. */
  conversationOf?: (runId: string) => string | null;
  now?: () => number;
  newId?: () => string;
};

export class ComponentService {
  constructor(private readonly opts: ComponentServiceOptions) {}

  list(): ComponentView[] {
    return this.opts.store.list();
  }

  get(id: string): ComponentView {
    const c = this.opts.store.get(id);
    if (!c) throw new BoardError(404, `no component ${id}`);
    return c;
  }

  /** One version's HTML (the present one by default) and the versions kept. */
  source(id: string, version?: number): { html: string; version: number; versions: { version: number; createdAt: number }[] } {
    const v = version ?? this.get(id).version;
    const html = this.opts.store.html(id, v);
    if (html === null) throw new BoardError(404, `component ${id} has no version ${v}`);
    return { html, version: v, versions: this.opts.store.versions(id) };
  }

  create(title: unknown, html: unknown, by: BoardCaller): ComponentView {
    if (this.opts.store.list().length >= MAX_COMPONENTS) throw new BoardError(409, `at most ${MAX_COMPONENTS} components; delete some first`);
    const at = this.now();
    const c: ComponentView = { id: this.opts.newId?.() ?? Buffer.from(crypto.getRandomValues(new Uint8Array(6))).toString("hex"), title: titleOf(title), version: 1, agent: by?.agent ?? null, conversationId: by ? (this.opts.conversationOf?.(by.runId) ?? null) : null, createdAt: at, updatedAt: at };
    this.opts.store.create(c, htmlOf(html));
    this.opts.tell({ type: "component", id: c.id, version: 1 });
    return c;
  }

  /** New HTML makes a new version; the state stays. */
  update(id: string, patch: { title?: unknown; html?: unknown }, by: BoardCaller): ComponentView {
    const cur = this.own(id, by);
    const html = patch.html === undefined ? undefined : htmlOf(patch.html);
    const next: ComponentView = { ...cur, ...(patch.title !== undefined ? { title: titleOf(patch.title) } : {}), version: html === undefined ? cur.version : cur.version + 1, updatedAt: Math.max(this.now(), cur.updatedAt + 1) };
    this.opts.store.update(next, html);
    this.opts.tell({ type: "component", id, version: next.version });
    return next;
  }

  remove(id: string, by: BoardCaller): void {
    this.own(id, by);
    this.opts.store.remove(id);
    this.opts.forget(`component:${id}`);
    this.opts.tell({ type: "component", id, version: null });
  }

  /** The state as JSON text, with its revision. */
  state(id: string): { json: string; rev: number } {
    const s = this.opts.store.state(id);
    if (!s) throw new BoardError(404, `no component ${id}`);
    return s;
  }

  /** `by`: the page that writes, so it can tell its own news from another's. */
  setState(id: string, value: unknown, by: string | null): number {
    this.get(id);
    const json = JSON.stringify(value ?? null);
    if (Buffer.byteLength(json) > MAX_BYTES) throw new BoardError(413, "the state must be at most 1 MiB");
    const rev = this.opts.store.setState(id, json);
    this.opts.tell({ type: "state", id, rev, by });
    return rev;
  }

  private own(id: string, by: BoardCaller): ComponentView {
    const c = this.get(id);
    if (by && c.agent !== by.agent) throw new BoardError(403, "an agent changes only the components it made");
    return c;
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }
}

function titleOf(raw: unknown): string {
  const t = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
  if (!t || t.length > 80) throw new BoardError(400, "title must be 1 to 80 characters");
  return t;
}

function htmlOf(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) throw new BoardError(400, "html must be the component's HTML document");
  if (Buffer.byteLength(raw) > MAX_BYTES) throw new BoardError(413, "the HTML must be at most 1 MiB");
  return raw;
}
