/**
 * The whiteboard kind in the app's viewer: the board on the plane (board.ts), one part ("", the
 * board). Comments are the kind's own items (anchor.ts): a note, text, shape, frame, connector,
 * image or pen stroke by its id, or a point on the board. The current version of a page of this
 * machine is edited by hand (editor.ts, `ctx.edit`); an old one or another machine's is shown.
 */
import { copyText } from "../../../copy-text.ts";
import type { PItem, Placed } from "../../../../space/pages/kinds/whiteboard/layout.ts";
import { boardText, Whiteboard } from "./board.ts";
import { findAnchor, itemAnchor, pointAnchor } from "./anchor.ts";
import { type EditDoc, Editor, type Tool } from "./editor.ts";
import { STRINGS } from "./strings.ts";
import type { WebKind } from "../types.ts";

const ICON_BOARD = '<rect x="3" y="4" width="18" height="16" rx="2.5"/><rect x="6.5" y="7.5" width="5" height="5" rx="1"/><path d="M14 10h3.5M14 14.5h3.5M8 16.5h3"/>';

export const whiteboard: WebKind = {
  id: "whiteboard",
  marker: "board.json",
  tag: "whiteboard.tag",
  icon: ICON_BOARD,
  editable: true,
  blank: () => ({ "board.json": `${JSON.stringify({ title: "", canvas: true, items: [] })}\n` }),
  strings: STRINGS,
  mount(ctx) {
    const data = ctx.data as Placed;
    const kept = (ctx.previous ?? {}) as { view?: { x: number; y: number; z: number }; tool?: Tool };
    let commenting = false;
    let accent = "";
    const pick = (it: PItem | null, at: { x: number; y: number }) => {
      const { doc } = board;
      const a = it ? itemAnchor(doc, it, at, ctx.t) : pointAnchor(doc, at, ctx.t);
      ctx.events.pick({ kind: "item", path: "/", selector: "", key: a.key, label: a.label, detail: a.detail, data: a.data, x: a.x, y: a.y });
    };
    let editor: Editor | null = null;
    const board: Whiteboard = new Whiteboard({
      host: ctx.host,
      doc: data,
      text: boardText(ctx.t),
      ...(kept.view ? { view: kept.view } : {}),
      src: (f) => editor?.src(f) ?? (ctx.edit ? ctx.previewUrl(f) : ctx.publicUrl(f)),
      // Same origin as the app: the version shown, in the preview; what was just drawn is saved first.
      svgUrl: async (dark) => {
        await editor?.settle();
        return ctx.previewUrl(dark ? "_k/board-dark.svg" : "_k/board.svg");
      },
      live: !!ctx.edit,
      onGrab: (target, at, e) => {
        if (!commenting) ctx.events.press();
        return editor?.grab(target, at, e) ?? null;
      },
      onView: () => {
        editor?.overlay();
        ctx.events.changed();
      },
      onTap: (it, at) => {
        if (commenting) return pick(it, at);
        if (editor) return editor.tap(at);
        board.mark("sel", it);
      },
      onHover: (it) => {
        if (commenting) board.mark("hover", it, accent);
      },
      onLink: (it) => void copyText(`${ctx.site.url}#item-${it.id}`),
      onError: ctx.onError,
    });
    if (ctx.edit) {
      editor = new Editor(board, ctx, data as EditDoc);
      if (kept.tool) editor.use(kept.tool);
    }
    const part = (id: string) => (id === "" ? { id: "", title: board.doc.title || ctx.site.name, file: "board.json", w: data.bounds.w, h: data.bounds.h } : undefined);
    return {
      tipKey: "whiteboard.tip",
      pans: true,
      part,
      track: () => {},
      rect: (a) => {
        if (a.kind !== "item" || !a.key) return null;
        const b = findAnchor(board.doc, a.key, a.data);
        if (!b) return null;
        const p = board.toScreen(b.x, b.y);
        return { x: p.x, y: p.y, w: b.w * p.z, h: b.h * p.z };
      },
      reveal: (a) => {
        if (a.kind !== "item" || !a.key) return;
        const b = findAnchor(board.doc, a.key, a.data);
        if (!b) return;
        if ("id" in b) board.focus((b as PItem).id);
        else board.pz.fitBox({ x: b.x - 300, y: b.y - 200, w: 600, h: 400 }, Math.max(1, board.view.z));
      },
      setCommenting: (on, color) => {
        commenting = on;
        accent = color;
        board.commenting = on;
        if (on) board.mark("sel", null);
        if (editor) editor.comments = on;
      },
      save: () => ({ view: board.view, ...(editor ? { tool: editor.tool } : {}) }),
      ...(editor ? { settle: () => editor!.settle(), refresh: (at: string) => editor!.refresh(at) } : {}),
      destroy: () => {
        editor?.destroy();
        board.destroy();
      },
    };
  },
};
