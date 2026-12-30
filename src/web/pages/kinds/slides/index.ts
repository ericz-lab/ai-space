/**
 * The slides kind in the app's viewer: the deck (deck.ts) with the current slide on the stage as
 * the one part whose elements can be picked. Comments are on an element of a slide or on a whole
 * slide (its empty area, or the bar's comment button); pins show on the slide they are on, and
 * thumbnails carry a count of each slide's comments.
 */
import { copyText } from "../../../copy-text.ts";
import { topRightInset } from "../../shared/insets.ts";
import type { Deck } from "../../../../space/pages/kinds/slides/format.ts";
import { FrameAnchors } from "../../shared/frames.ts";
import type { WebKind } from "../types.ts";
import { button, DeckView } from "./deck.ts";
import { deckText, STRINGS } from "./strings.ts";

const ICON_COMMENT = '<path d="M5.5 4.5h13A2.5 2.5 0 0 1 21 7v8a2.5 2.5 0 0 1-2.5 2.5H13L8.5 21v-3.5h-3A2.5 2.5 0 0 1 3 15V7a2.5 2.5 0 0 1 2.5-2.5Z"/>';

const ICON_SLIDES = '<rect x="3" y="4.5" width="18" height="12" rx="2"/><path d="M12 16.5V20M8.5 20h7"/>';

export const slides: WebKind = {
  id: "slides",
  marker: "deck.json",
  tag: "slides.tag",
  icon: ICON_SLIDES,
  strings: STRINGS,
  mount(ctx) {
    const deck = ctx.data as Deck;
    const kept = (ctx.previous ?? {}) as { slide?: string; notes?: boolean };
    const part = (id: string) => {
      const s = deck.slides.find((x) => x.id === id);
      return s ? { id: s.id, title: s.title, file: s.file, w: deck.w, h: deck.h } : undefined;
    };
    // Set once the deck is built; its constructor already reports the first slide, before that.
    let view: DeckView | undefined;
    const comment = button("sl-cm", ICON_COMMENT, ctx.t("slides.comment"));
    comment.addEventListener("click", () => view && ctx.events.commentPart(view.current.id));
    let tracked: Parameters<FrameAnchors["track"]>[0] = [];
    const anchors = new FrameAnchors({
      frames: () => {
        const f = view?.stageFrame();
        return view && f ? [{ part: view.current.id, win: f.contentWindow }] : [];
      },
      part,
      toStage: (id, r) => {
        const p = view?.toHost(id, r.x, r.y);
        return p ? { x: p.x, y: p.y, w: r.w * p.z, h: r.h * p.z } : undefined;
      },
      events: ctx.events,
    });
    const v = new DeckView({
      host: ctx.host,
      deck,
      text: deckText((k) => ctx.t(k)),
      tools: ctx.readOnly ? [] : [comment],
      src: (s) => ctx.previewUrl(s.file),
      sandbox: ctx.sandbox,
      aloneHref: (s) => ctx.publicUrl(`_k/slide/${s.id}`),
      onLink: (s) => void copyText(`${ctx.site.url}#slide-${s.id}`),
      // The page's own address prints with the slides' backgrounds and fonts as a browser shows them.
      onPrint: () => window.open(`${ctx.publicUrl("")}#print`, "_blank", "noopener"),
      ...(kept.slide ? { start: kept.slide } : {}),
      notes: !!kept.notes,
      onFrame: (s) => anchors.loading(s.id),
      onSlide: () => anchors.track(tracked),
      onView: ctx.events.changed,
      onStageClick: (s, x, y) => (x < 0 ? ctx.events.press() : anchors.click(s.id, x, y)),
      onStageHover: (s, x, y) => anchors.hover(s?.id ?? null, x, y),
    });
    view = v;
    return {
      tipKey: "slides.tip",
      // The deck's tools sit in the top-right corner: docked pins start under them.
      insets: () => ({ top: topRightInset(ctx.host, ctx.host.querySelector(".sl-bar-r")) }),
      part,
      track: (list) => {
        tracked = list;
        anchors.track(list);
        const counts = new Map<string, number>();
        for (const { key, anchor } of list) if (key.startsWith("t") && anchor.part) counts.set(anchor.part, (counts.get(anchor.part) ?? 0) + 1);
        v.setMarks(counts);
      },
      rect: (a, key) => anchors.rect(a, key),
      changed: (a, key) => anchors.changed(a, key),
      reveal: (a) => {
        if (a.part && part(a.part) && a.part !== v.current.id) v.goTo(a.part);
        else if (a.part && v.overview) v.setOverview(false);
      },
      setCommenting: (on, accent) => {
        v.commenting = on;
        anchors.setCommenting(on, accent);
      },
      save: () => ({ slide: v.current.id, notes: v.notesOn }),
      destroy: () => {
        anchors.destroy();
        v.destroy();
      },
    };
  },
};
