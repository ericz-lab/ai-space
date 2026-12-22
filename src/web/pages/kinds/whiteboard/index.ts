/**
 * The whiteboard kind in the app's viewer: the board on the plane (board.ts), one part ("", the
 * board). Comments are the kind's own items (anchor.ts): a note, text, shape, frame, connector,
 * image or pen stroke by its id, or a point on the board.
 */
import type { PItem, Placed } from "../../../../space/pages/kinds/whiteboard/layout.ts";
import type { BoardText } from "./board.ts";
import { Whiteboard } from "./board.ts";
import { findAnchor, itemAnchor, pointAnchor } from "./anchor.ts";
import { STRINGS } from "./strings.ts";
import type { WebKind } from "../types.ts";

const ICON_BOARD = '<rect x="3" y="4" width="18" height="16" rx="2.5"/><rect x="6.5" y="7.5" width="5" height="5" rx="1"/><path d="M14 10h3.5M14 14.5h3.5M8 16.5h3"/>';

export function boardText(t: (k: string) => string): BoardText {
  return {
    zoomIn: t("whiteboard.zoomIn"), zoomOut: t("whiteboard.zoomOut"), fit: t("whiteboard.fit"), actual: t("whiteboard.actual"), zoom: t("whiteboard.zoom"),
    frames: t("whiteboard.frames"), whole: t("whiteboard.whole"), untitled: t("whiteboard.untitled"), noFrames: t("whiteboard.noFrames"),
    link: t("whiteboard.link"), export: t("whiteboard.export"), svg: t("whiteboard.svg"), png: t("whiteboard.png"),
    exportFailed: t("whiteboard.exportFailed"),
    items: (n) => (n === 1 ? t("whiteboard.items.one") : t("whiteboard.items").replace("{n}", String(n))),
  };
}

export const whiteboard: WebKind = {
  id: "whiteboard",
  marker: "board.json",
  tag: "whiteboard.tag",
  icon: ICON_BOARD,
  strings: STRINGS,
  mount(ctx) {
    const doc = ctx.data as Placed;
    const kept = (ctx.previous ?? {}) as { view?: { x: number; y: number; z: number } };
    let commenting = false;
    let accent = "";
    const pick = (it: PItem | null, at: { x: number; y: number }) => {
      const a = it ? itemAnchor(doc, it, at, ctx.t) : pointAnchor(doc, at, ctx.t);
      ctx.events.pick({ kind: "item", path: "/", selector: "", key: a.key, label: a.label, detail: a.detail, data: a.data, x: a.x, y: a.y });
    };
    const board = new Whiteboard({
      host: ctx.host,
      doc,
      text: boardText(ctx.t),
      ...(kept.view ? { view: kept.view } : {}),
      src: (f) => ctx.publicUrl(f),
      // Same origin as the app: the version shown, in the preview.
      svgUrl: (dark) => ctx.previewUrl(dark ? "_k/board-dark.svg" : "_k/board.svg"),
      onView: ctx.events.changed,
      onTap: (it, at) => {
        if (commenting) return pick(it, at);
        board.mark("sel", it);
        ctx.events.press();
      },
      onHover: (it) => {
        if (commenting) board.mark("hover", it, accent);
      },
      onLink: (it) => void navigator.clipboard?.writeText(`${ctx.site.url}#item-${it.id}`),
      onError: ctx.onError,
    });
    const part = (id: string) => (id === "" ? { id: "", title: doc.title || ctx.site.name, file: "board.json", w: doc.bounds.w, h: doc.bounds.h } : undefined);
    return {
      tipKey: "whiteboard.tip",
      pans: true,
      part,
      track: () => {},
      rect: (a) => {
        if (a.kind !== "item" || !a.key) return null;
        const b = findAnchor(doc, a.key, a.data);
        if (!b) return null;
        const p = board.toScreen(b.x, b.y);
        return { x: p.x, y: p.y, w: b.w * p.z, h: b.h * p.z };
      },
      reveal: (a) => {
        if (a.kind !== "item" || !a.key) return;
        const b = findAnchor(doc, a.key, a.data);
        if (!b) return;
        if ("id" in b) board.focus((b as PItem).id);
        else board.pz.fitBox({ x: b.x - 300, y: b.y - 200, w: 600, h: 400 }, Math.max(1, board.view.z));
      },
      setCommenting: (on, color) => {
        commenting = on;
        accent = color;
        board.commenting = on;
        if (on) board.mark("sel", null);
      },
      save: () => ({ view: board.view }),
      destroy: () => board.destroy(),
    };
  },
};
