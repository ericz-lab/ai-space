/**
 * The plain kind in the viewer: the page in one sandboxed frame, as a browser shows it. One part,
 * "", the frame itself; it may move to another file of the page (its overlay says which when it
 * is ready). A PDF the page embeds does not show in a sandboxed frame: a bar offers the published
 * address, where it does. Anchors are the frame's elements (web/shared/frames.ts).
 */
import { FrameAnchors, pagePath } from "../../shared/frames.ts";
import type { WebKind } from "../types.ts";

/** The file a preview's path shows, as `publicUrl` takes one: without encoding, "" for the index. */
function fileOf(path: string): string {
  const file = pagePath(path).slice(1);
  try {
    return decodeURIComponent(file);
  } catch {
    return file;
  }
}

export const page: WebKind = {
  id: "page",
  marker: "index.html",
  strings: {
    en: { "page.name": "page", "page.pdf": "A PDF on this page does not show here.", "page.pdf.open": "Open the page in a new tab" },
    zh: { "page.name": "网页", "page.pdf": "此页内嵌的 PDF 在这里无法显示。", "page.pdf.open": "在新标签页打开" },
  },
  mount(ctx) {
    const frame = document.createElement("iframe");
    frame.className = "page-frame";
    frame.setAttribute("sandbox", ctx.sandbox);
    frame.title = ctx.t("viewer.frame");
    frame.src = ctx.previewUrl("");
    const bar = document.createElement("div");
    bar.className = "page-pdf";
    bar.setAttribute("role", "status");
    const open = document.createElement("a");
    open.target = "_blank";
    open.rel = "noopener";
    open.textContent = ctx.t("page.pdf.open");
    ctx.host.append(frame, bar);
    /** The overlay says which file it is on, and then whether that has a PDF. An older version has no address outside the sandbox. */
    const onMessage = (e: MessageEvent) => {
      if (e.source !== frame.contentWindow || e.data?.wpages !== 1 || (e.data.type !== "ready" && e.data.type !== "pdf")) return;
      if (e.data.type === "ready" || ctx.old) bar.replaceChildren();
      else {
        open.href = ctx.publicUrl(fileOf(String(e.data.path)));
        bar.replaceChildren(ctx.t("page.pdf"), open);
      }
      ctx.events.changed();
    };
    window.addEventListener("message", onMessage);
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
      insets: () => ({ bottom: bar.offsetHeight ? bar.offsetHeight + 14 : 0 }),
      destroy: () => {
        window.removeEventListener("message", onMessage);
        bar.remove();
        anchors.destroy();
        frame.remove();
      },
    };
  },
};
