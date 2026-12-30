/**
 * Anchors in framed HTML files: the Surface anchor methods for kinds whose parts are pages in
 * sandboxed preview frames with the overlay (src/overlay.ts). Used by `page` (one frame, part "")
 * and `design` (a frame per board). Anchors are elements and quoted text by CSS selector; the
 * overlay reports where they are (part px), and `toStage` turns that into stage px. A kind that
 * covers its frames (web/shared/cover.ts) passes presses and hovers in through `click`/`hover`.
 */
import type { Chip, Rect } from "../types.ts";
import type { Part, SurfaceEvents, Tracked } from "../kinds/types.ts";
import { hoverAt, pickAt } from "./cover.ts";

export type FrameSource = {
  /** The frames shown now, by part. */
  frames(): { part: string; win: Window | null }[];
  part(id: string): Part | undefined;
  /** A box in a part's px on the stage (stage px); undefined when the part is not shown. */
  toStage(part: string, r: Rect): Rect | undefined;
  events: SurfaceEvents;
};

/** A path inside the page: `/pages/open/<signature>/<name>@<v>/a.html` -> `/a.html` (the machine before the name for another machine's page); the index is `/`. */
export function pagePath(p: string | undefined): string {
  const x = String(p ?? "/").replace(/^\/pages\/(?:preview|open\/[0-9a-f]+)\/(?:[^/@]+\/)?[^/@]+@\d+/, "") || "/";
  return x === "/index.html" ? "/" : x;
}

/** What the overlay finds an element by: its selector, and its tag and words when a new version moved it. Comments on text made before the overlay sent their tag have it in their HTML. */
export function sought(a: Chip): Pick<Chip, "selector" | "tag" | "text" | "quote"> {
  const tag = a.tag || /^<([a-z][a-z0-9-]*)/i.exec(a.html ?? "")?.[1]?.toLowerCase();
  return { selector: a.selector, ...(tag && a.text ? { tag, text: a.text, ...(a.quote ? { quote: a.quote } : {}) } : {}) };
}

export class FrameAnchors {
  /** Each part's frame once its overlay said it is ready: the document's path, and where tracked elements are (null: no such element), and which of them have other words now. */
  private docs = new Map<string, { path: string; rects: Record<string, Rect | null>; changed?: string[] }>();
  private list: Tracked[] = [];
  private on = false;
  private accent = "";
  private hovered: string | null = null;

  constructor(private src: FrameSource) {
    window.addEventListener("message", this.onMessage);
  }

  destroy() {
    window.removeEventListener("message", this.onMessage);
  }

  /** A frame reloads: nothing is known about where its elements are until it is ready. */
  loading(part: string) {
    this.docs.delete(part);
  }

  private win(part: string) {
    return this.src.frames().find((f) => f.part === part)?.win ?? null;
  }

  private post(part: string, msg: Record<string, unknown>) {
    this.win(part)?.postMessage({ wpages: 1, ...msg }, "*");
  }

  /** The anchor is on what its part's frame shows: a board shows its own file; a page's one frame may have moved to another file. */
  private shown(a: Chip): boolean {
    const part = a.part ?? "";
    if (part !== "") return true;
    const d = this.docs.get("");
    return !!d && pagePath(a.path) === d.path;
  }

  private tracked(part: string) {
    if (part === "" && !this.docs.has("")) return [];
    return this.list
      .filter(({ anchor: a }) => (a.kind === "element" || a.kind === "text") && (a.part ?? "") === part && this.shown(a))
      .map(({ key, anchor: a }) => ({ key, ...sought(a) }));
  }

  private send(part: string) {
    this.post(part, { type: "mode", on: this.on, accent: this.accent });
    this.post(part, { type: "track", anchors: this.tracked(part) });
  }

  track(list: Tracked[]) {
    this.list = list;
    // Keys no longer shown (a pick removed) forget where they were: keys are reused.
    const keys = new Set(list.map((x) => x.key));
    for (const d of this.docs.values()) d.rects = Object.fromEntries(Object.entries(d.rects).filter(([k]) => keys.has(k)));
    for (const { part } of this.src.frames()) this.send(part);
  }

  setCommenting(on: boolean, accent: string) {
    this.on = on;
    this.accent = accent;
    if (!on && this.hovered !== null) {
      hoverAt(this.win(this.hovered));
      this.hovered = null;
    }
  }

  rect(a: Chip, key: string): Rect | null | undefined {
    if (a.kind !== "element" && a.kind !== "text" && a.kind !== "part") return undefined;
    const part = a.part ?? "";
    const p = this.src.part(part);
    // No such part: gone, or the comment was made on another kind of page.
    if (!p) return null;
    let r: Rect | null | undefined;
    if (a.kind === "part") r = { x: 0, y: 0, w: p.w, h: p.h };
    else {
      if (!this.shown(a)) return undefined;
      const rep = this.docs.get(part)?.rects;
      // Before a board's frame has reported, the box saved with the pick stands in.
      r = rep && key in rep ? rep[key] : part !== "" ? a.box : undefined;
    }
    return r ? this.src.toStage(part, r) : r;
  }

  reveal(a: Chip) {
    if ((a.kind === "element" || a.kind === "text") && this.shown(a)) this.post(a.part ?? "", { type: "reveal", ...sought(a) });
  }

  /** The anchor's element is found by its place alone: its words are not those the comment was made on. */
  changed(a: Chip, key: string): boolean {
    return !!this.docs.get(a.part ?? "")?.changed?.includes(key);
  }

  elsewhere(a: Chip): string | undefined {
    if (a.kind === "page" || a.part || !this.docs.has("") || this.shown(a)) return undefined;
    return a.path;
  }

  /** A press on a part's cover (part px): picks there in comment mode, else closes the card. */
  click(part: string, x: number, y: number) {
    if (this.on) pickAt(this.win(part), x, y);
    else this.src.events.press();
  }

  /** The pointer over a part's cover (null: over none): highlights there in comment mode. */
  hover(part: string | null, x: number, y: number) {
    if (!this.on) return;
    if (this.hovered !== null && this.hovered !== part) hoverAt(this.win(this.hovered));
    this.hovered = part;
    if (part !== null) hoverAt(this.win(part), x, y);
  }

  private onMessage = (e: MessageEvent) => {
    const part = this.src.frames().find((f) => f.win && f.win === e.source)?.part;
    if (part === undefined) return;
    const m = e.data as { wpages?: number; type?: string; rect?: Rect; rects?: Record<string, Rect | null>; changed?: unknown } & Partial<Chip>;
    if (!m || m.wpages !== 1) return;
    const ev = this.src.events;
    if (m.type === "ready") {
      this.docs.set(part, { path: pagePath(m.path), rects: {} });
      this.send(part);
      ev.changed();
    } else if (m.type === "rects" && m.rects && typeof m.rects === "object") {
      const changed = Array.isArray(m.changed) ? m.changed.filter((k): k is string => typeof k === "string") : [];
      this.docs.set(part, { path: this.docs.get(part)?.path ?? pagePath(m.path), rects: m.rects, changed });
      ev.changed();
    } else if (m.type === "escape") ev.escape();
    else if (m.type === "press") ev.press();
    else if (m.type === "pickNone" && part !== "" && this.on) {
      // A part's background: a comment on the whole part, its pin where it was clicked.
      const p = this.src.part(part);
      if (!p) return;
      const c: Chip = { kind: "part", path: `/${p.file}`, selector: "", part: p.id, partTitle: p.title };
      if (typeof m.x === "number" && typeof m.y === "number") {
        c.x = Math.min(1, Math.max(0, Math.round((m.x / p.w) * 1000) / 1000));
        c.y = Math.min(1, Math.max(0, Math.round((m.y / p.h) * 1000) / 1000));
      }
      ev.pick(c);
    } else if (m.type === "pick" && this.on && (m.kind === "element" || m.kind === "text") && typeof m.selector === "string") {
      const c: Chip = { kind: m.kind, path: pagePath(m.path), selector: m.selector, tag: m.tag, text: m.text, html: m.html, quote: m.quote };
      if (typeof m.x === "number" && typeof m.y === "number") {
        c.x = m.x;
        c.y = m.y;
      }
      if (part !== "") {
        const p = this.src.part(part);
        c.part = part;
        if (p?.title) c.partTitle = p.title;
        if (m.rect) c.box = m.rect;
      }
      ev.pick(c);
    }
  };
}
