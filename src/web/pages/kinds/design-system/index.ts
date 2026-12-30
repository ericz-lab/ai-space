/**
 * The design-system kind in the app's viewer: the brand book (book.ts). Tokens, contrast pairs,
 * assets and the guidelines are the kind's own items (key: the token path, `asset.<file>`, ...;
 * re-found on a new version by key, then by group and value). Components are parts, each a
 * sandboxed frame of `_k/component/<id>` with the overlay, so an element inside one is picked
 * through web/shared/frames.ts like a design's board.
 */
import { topRightInset } from "../../shared/insets.ts";
import type { SystemView } from "../../../../space/pages/kinds/design-system/index.ts";
import type { Chip } from "../../types.ts";
import { FrameAnchors } from "../../shared/frames.ts";
import type { Part, SurfaceEvents, WebKind } from "../types.ts";
import { Book, type Mode } from "./book.ts";
import { STRINGS } from "./strings.ts";

const ICON_COMMENT = '<path d="M5.5 4.5h13A2.5 2.5 0 0 1 21 7v8a2.5 2.5 0 0 1-2.5 2.5H13L8.5 21v-3.5h-3A2.5 2.5 0 0 1 3 15V7a2.5 2.5 0 0 1 2.5-2.5Z"/>';
const ICON_SYSTEM = '<circle cx="7.5" cy="7.5" r="3.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><path d="M4 20l3.5-6 3.5 6z"/><path d="M13 17.5h7M13 14.5h7M13 20.5h4"/>';

/** The current theme of the app page (its data-theme, else the browser's). */
function appMode(): Mode {
  const set = document.documentElement.dataset.theme;
  if (set === "dark" || set === "light") return set;
  return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export const designSystem: WebKind = {
  id: "design-system",
  marker: "design-system.json",
  tag: "design-system.tag",
  icon: ICON_SYSTEM,
  strings: STRINGS,
  mount(ctx) {
    const sys = ctx.data as SystemView;
    const kept = (ctx.previous ?? {}) as { mode?: Mode; width?: string; scroll?: number };
    const hostBox = () => ctx.host.getBoundingClientRect();
    const part = (id: string): Part | undefined => {
      const f = book.frameOf(id);
      return f ? { id, title: f.c.title, file: f.c.file, w: f.w || f.stage.clientWidth, h: f.h } : undefined;
    };
    // Element picks come from `_k/component/<id>`: the agent is told the component's own file.
    const events: SurfaceEvents = {
      ...ctx.events,
      pick: (c: Chip) => {
        const comp = c.part ? sys.components.find((x) => x.id === c.part) : undefined;
        ctx.events.pick(comp ? { ...c, path: `/${comp.file}` } : c);
      },
    };
    const anchors = new FrameAnchors({
      frames: () => book.frameList().map((f) => ({ part: f.c.id, win: f.frame.contentWindow })),
      part,
      toStage: (id, r) => {
        const f = book.frameOf(id);
        if (!f) return undefined;
        const fr = f.frame.getBoundingClientRect();
        const hb = hostBox();
        return { x: fr.left - hb.left + r.x * f.s, y: fr.top - hb.top + r.y * f.s, w: r.w * f.s, h: r.h * f.s };
      },
      events,
    });
    const book: Book = new Book({
      host: ctx.host,
      sys,
      t: ctx.t,
      url: (f) => ctx.publicUrl(f),
      kUrl: (p) => ctx.publicUrl(`_k/${p}`),
      frameUrl: (p) => ctx.previewUrl(`_k/${p}`),
      sandbox: ctx.sandbox,
      covers: true,
      mode: kept.mode ?? appMode(),
      ...(kept.width ? { width: kept.width } : {}),
      ...(kept.scroll ? { scroll: kept.scroll } : {}),
      tools: (c) => {
        if (ctx.readOnly) return [];
        const b = document.createElement("button");
        b.type = "button";
        b.className = "ds-iconb";
        b.title = ctx.t("design-system.comment");
        b.setAttribute("aria-label", `${ctx.t("design-system.comment")}: ${c.title}`);
        b.innerHTML = `<svg class="ds-ic" viewBox="0 0 24 24" aria-hidden="true">${ICON_COMMENT}</svg>`;
        b.addEventListener("click", () => ctx.events.commentPart(c.id));
        return [b];
      },
      onView: ctx.events.changed,
      onPick: (item, fx, fy) => ctx.events.pick({ kind: "item", path: "/", selector: "", key: item.key, label: item.label, detail: item.detail, data: item.data, x: fx, y: fy }),
      onPickPart: (id) => {
        const p = part(id);
        if (p) ctx.events.pick({ kind: "part", path: `/${p.file}`, selector: "", part: p.id, partTitle: p.title, x: 1, y: 0 });
      },
      onPress: ctx.events.press,
      onCoverClick: (id, x, y) => anchors.click(id, x, y),
      onCoverHover: (id, x, y) => anchors.hover(id, x, y),
      onFrameLoad: (id) => anchors.loading(id),
    });
    return {
      tipKey: "design-system.tip",
      part,
      track: (list) => anchors.track(list),
      rect: (a, key) => {
        if (a.kind !== "item") return anchors.rect(a, key);
        const el = book.find(a.key ?? "", a.data);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const hb = hostBox();
        // Hidden (no box): not in view.
        if (!r.width && !r.height) return undefined;
        return { x: r.left - hb.left, y: r.top - hb.top, w: r.width, h: r.height };
      },
      changed: (a, key) => a.kind !== "item" && anchors.changed(a, key),
      reveal: (a) => {
        if (a.kind === "item") {
          const el = book.find(a.key ?? "", a.data);
          if (el) book.reveal(el);
          return;
        }
        const f = a.part ? book.frameOf(a.part) : undefined;
        if (f) book.reveal(f.card);
      },
      setCommenting: (on, accent) => {
        book.setCommenting(on, accent);
        anchors.setCommenting(on, accent);
      },
      // The light/dark switch can sit in the top-right corner (a narrow stage): docked pins start under it.
      insets: () => ({ top: topRightInset(ctx.host, ctx.host.querySelector(".ds-navtools")) }),
      save: () => ({ mode: book.mode, width: book.width, scroll: book.scroll }),
      destroy: () => {
        anchors.destroy();
        book.destroy();
      },
    };
  },
};
