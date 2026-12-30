import { describe, expect, test } from "bun:test";
import { OVERLAY_JS } from "./overlay.ts";

type El = { tag: string; textContent: string; getBoundingClientRect(): { left: number; top: number; width: number; height: number } };
type Rects = { type: string; rects: Record<string, { y: number } | null>; changed: string[] };

/** The overlay in a page of paragraphs, each a line of 10 px; answers what it reports for the tracked anchors. `edit` changes the page. */
function overlay(paragraphs: string[]) {
  let ps: El[] = [];
  let reads = 0;
  const edit = (texts: string[]) => {
    ps = texts.map((t, i) => ({ tag: "p", get textContent() { reads++; return t; }, getBoundingClientRect: () => ({ left: 0, top: i * 10, width: 100, height: 10 }) }));
  };
  edit(paragraphs);
  const sent: Rects[] = [];
  const on: Record<string, (e: unknown) => void> = {};
  let mutated = (_: unknown[]) => {};
  const parent = { postMessage: (m: Rects) => void sent.push(m) };
  const window = {
    parent, innerWidth: 100, innerHeight: 100,
    addEventListener: (type: string, fn: (e: unknown) => void) => void (on[type] = fn),
    MutationObserver: class { constructor(fn: typeof mutated) { mutated = fn; } observe() {} },
  };
  const document = {
    readyState: "complete", title: "", documentElement: {}, addEventListener() {},
    querySelector: (s: string) => ps[Number(/nth-of-type\((\d+)\)/.exec(s)?.[1] ?? 1) - 1] ?? null,
    getElementsByTagName: (tag: string) => ps.filter((p) => p.tag === tag),
  };
  new Function("window", "document", "location", "requestAnimationFrame", "MutationObserver", OVERLAY_JS)(window, document, { pathname: "/" }, (fn: () => void) => fn(), window.MutationObserver);
  const last = () => {
    const m = sent.findLast((x) => x.type === "rects")!;
    return { line: Object.fromEntries(Object.entries(m.rects).map(([k, r]) => [k, r && r.y / 10])), changed: m.changed };
  };
  return {
    track: (anchors: object[]) => (on.message!({ source: parent, data: { wpages: 1, type: "track", anchors: structuredClone(anchors) } }), last()),
    edit: (texts: string[]) => (edit(texts), mutated([{ type: "childList" }]), last()),
    scroll: () => { reads = 0; on.scroll!({}); return reads; },
  };
}

const at = (n: number, text: string, more = {}) => ({ key: "t1", selector: `body > p:nth-of-type(${n})`, tag: "p", text, ...more });

describe("where a comment's element is on another version", () => {
  test("a paragraph added above: the pin goes with its words, not with the position", () => {
    const anchor = at(2, "Ship the cart first.");
    expect(overlay(["Intro.", "Ship the cart first.", "Later."]).track([anchor])).toEqual({ line: { t1: 1 }, changed: [] });
    expect(overlay(["Added.", "Intro.", "Ship the cart first.", "Later."]).track([anchor])).toEqual({ line: { t1: 2 }, changed: [] });
  });

  test("its words are nowhere, or more than once: it stays in place, marked; no element there: gone", () => {
    expect(overlay(["Intro.", "Ship the wishlist first."]).track([at(2, "Ship the cart first.")])).toEqual({ line: { t1: 1 }, changed: ["t1"] });
    expect(overlay(["Buy", "Intro.", "Buy"]).track([at(2, "Buy")])).toEqual({ line: { t1: 1 }, changed: ["t1"] });
    // The same words in several places and in its own: nothing moved.
    expect(overlay(["Buy", "Buy"]).track([at(2, "Buy")])).toEqual({ line: { t1: 1 }, changed: [] });
    expect(overlay(["Intro."]).track([at(2, "Ship the cart first.")])).toEqual({ line: { t1: null }, changed: [] });
    // An anchor without words goes by its selector alone.
    expect(overlay(["Intro."]).track([{ key: "t1", selector: "body > p:nth-of-type(1)" }])).toEqual({ line: { t1: 0 }, changed: [] });
  });

  test("selected text is followed by the words selected, also in a paragraph that was edited around them", () => {
    const anchor = at(1, "We ship the cart in May.", { quote: "the cart" });
    expect(overlay(["We ship the cart in June."]).track([anchor])).toEqual({ line: { t1: 0 }, changed: [] });
    expect(overlay(["Added.", "We ship the cart in June."]).track([anchor])).toEqual({ line: { t1: 1 }, changed: [] });
  });

  test("the page changes by itself: looked for again; a scroll reads nothing", () => {
    const o = overlay(["Intro.", "Ship the cart first."]);
    o.track([at(2, "Ship the cart first.")]);
    expect(o.scroll()).toBe(0);
    expect(o.edit(["Added.", "Intro.", "Ship the cart first."])).toEqual({ line: { t1: 2 }, changed: [] });
  });
});
