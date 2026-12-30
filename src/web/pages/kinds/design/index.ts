/**
 * The design kind in the app's viewer: the boards on the plane (boards.ts), each board a part
 * with its own frame. The reference for a kind with parts: everything about comments goes through
 * the Surface it returns.
 */
import { copyText } from "../../../copy-text.ts";
import type { Placed } from "../../../../space/pages/kinds/design/format.ts";
import { FrameAnchors } from "../../shared/frames.ts";
import type { WebKind } from "../types.ts";
import { Boards } from "./boards.ts";
import { STRINGS } from "./strings.ts";

const ICON_COMMENT = '<path d="M5.5 4.5h13A2.5 2.5 0 0 1 21 7v8a2.5 2.5 0 0 1-2.5 2.5H13L8.5 21v-3.5h-3A2.5 2.5 0 0 1 3 15V7a2.5 2.5 0 0 1 2.5-2.5Z"/>';

const ICON_BOARDS = '<rect x="3" y="4" width="7" height="12" rx="1.5"/><rect x="13" y="4" width="8" height="6" rx="1.5"/><rect x="13" y="13" width="8" height="7" rx="1.5"/>';

export const design: WebKind = {
  id: "design",
  marker: "canvas.json",
  tag: "design.tag",
  icon: ICON_BOARDS,
  strings: STRINGS,
  mount(ctx) {
    const doc = ctx.data as Placed;
    const kept = (ctx.previous ?? {}) as { page?: string; view?: { x: number; y: number; z: number } };
    const part = (id: string) => {
      const b = boards.board(id);
      return b ? { id: b.id, title: b.title, file: b.file, w: b.w, h: b.h } : undefined;
    };
    const anchors = new FrameAnchors({
      frames: () => boards.frames().map(({ b, frame }) => ({ part: b.id, win: frame.contentWindow })),
      part,
      toStage: (id, r) => {
        const p = boards.toScreen(id, r.x, r.y);
        return p ? { x: p.x, y: p.y, w: r.w * p.z, h: r.h * p.z } : undefined;
      },
      events: ctx.events,
    });
    const boards: Boards = new Boards({
      host: ctx.host,
      doc,
      ...kept,
      text: {
        zoomIn: ctx.t("design.zoomIn"), zoomOut: ctx.t("design.zoomOut"), fit: ctx.t("design.fit"), actual: ctx.t("design.actual"),
        zoom: ctx.t("design.zoom"), alone: ctx.t("design.alone"), link: ctx.t("design.link"), pages: ctx.t("design.pages"),
      },
      src: (b) => ctx.previewUrl(b.file),
      sandbox: ctx.sandbox,
      aloneHref: (b) => ctx.publicUrl(b.file),
      onLink: (b) => void copyText(`${ctx.site.url}#board-${b.id}`),
      tools: (b) => {
        if (ctx.readOnly) return [];
        const c = document.createElement("button");
        c.type = "button";
        c.className = "cv-tool";
        c.title = ctx.t("design.comment");
        c.setAttribute("aria-label", `${ctx.t("design.comment")}: ${b.title}`);
        c.innerHTML = `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">${ICON_COMMENT}</svg>`;
        c.addEventListener("click", () => ctx.events.commentPart(b.id));
        return [c];
      },
      onView: ctx.events.changed,
      onBoardClick: (b, x, y) => anchors.click(b.id, x, y),
      onBoardHover: (b, x, y) => anchors.hover(b?.id ?? null, x, y),
      onBackground: ctx.events.press,
    });
    return {
      tipKey: "design.tip",
      pans: true,
      part,
      track: (list) => anchors.track(list),
      rect: (a, key) => anchors.rect(a, key),
      changed: (a, key) => anchors.changed(a, key),
      reveal: (a) => {
        if (a.part && boards.board(a.part)) boards.focus(a.part);
      },
      setCommenting: (on, accent) => {
        boards.commenting = on;
        anchors.setCommenting(on, accent);
      },
      save: () => ({ page: boards.page, view: boards.view }),
      destroy: () => {
        anchors.destroy();
        boards.destroy();
      },
    };
  },
};
