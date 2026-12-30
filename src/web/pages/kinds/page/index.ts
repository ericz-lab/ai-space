/**
 * The plain kind in the viewer: the page in one sandboxed frame, as a browser shows it. One part,
 * "", the frame itself; it may move to another file of the page (its overlay says which when it
 * is ready). Anchors are the frame's elements (web/shared/frames.ts).
 */
import { FrameAnchors } from "../../shared/frames.ts";
import type { WebKind } from "../types.ts";

export const page: WebKind = {
  id: "page",
  marker: "index.html",
  strings: { en: { "page.name": "page" }, zh: { "page.name": "网页" } },
  mount(ctx) {
    const frame = document.createElement("iframe");
    frame.className = "page-frame";
    frame.setAttribute("sandbox", ctx.sandbox);
    frame.title = ctx.t("viewer.frame");
    frame.src = ctx.previewUrl("");
    ctx.host.append(frame);
    const anchors = new FrameAnchors({
      frames: () => [{ part: "", win: frame.contentWindow }],
      part: (id) => (id === "" ? { id: "", title: "", file: "", w: frame.clientWidth, h: frame.clientHeight } : undefined),
      toStage: (_part, r) => r,
      events: ctx.events,
    });
    return {
      tipKey: "select.tip",
      part: (id) => (id === "" ? { id: "", title: "", file: "", w: frame.clientWidth, h: frame.clientHeight } : undefined),
      track: (list) => anchors.track(list),
      rect: (a, key) => anchors.rect(a, key),
      changed: (a, key) => anchors.changed(a, key),
      reveal: (a) => anchors.reveal(a),
      setCommenting: (on, accent) => anchors.setCommenting(on, accent),
      elsewhere: (a) => anchors.elsewhere(a),
      destroy: () => {
        anchors.destroy();
        frame.remove();
      },
    };
  },
};
