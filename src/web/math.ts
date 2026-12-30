import { mathOf } from "./math-text.ts";

/**
 * `<md-math>`, the element chat-markdown.ts puts a formula in: its words are the formula as written, and
 * it draws them once it is on the page. KaTeX comes with the first one (math-draw.ts). Until then, or
 * where KaTeX cannot read it or did not come, the words stay.
 */
type Drawing = typeof import("./math-draw.ts");
let drawing: Drawing | null = null;
let coming: Promise<Drawing | null> | null = null;

function load(): Promise<Drawing | null> {
  coming ??= import("./math-draw.ts").then(
    (m) => {
      const style = document.createElement("style");
      // Bun's dev server gives a script the address of its source.
      style.textContent = m.styles(import.meta.url.startsWith("file:") ? location.href : import.meta.url);
      document.head.append(style);
      return (drawing = m);
    },
    () => (coming = null),
  );
  return coming;
}

/** The same formulas are drawn again with every piece of a reply; the newest are kept. */
const drawn = new Map<string, string | null>();
const KEPT = 500;
/** Longer ones are left as they are written. */
const MAX_TEX = 10_000;

function drawOnce(m: Drawing, source: string): string | null {
  const have = drawn.get(source);
  if (have !== undefined) return have;
  const math = source.length > MAX_TEX ? null : mathOf(source);
  const html = math && m.draw(math.tex, math.display);
  if (drawn.size >= KEPT) drawn.delete(drawn.keys().next().value!);
  drawn.set(source, html);
  return html;
}

type MathElement = HTMLElement & { source?: string };

export const isMath = (node: Node): boolean => node.nodeName === "MD-MATH";

/** Whether a drawn formula says what one still to be drawn does: it stays then, as a picture stays loaded. */
export const sameMath = (old: Node, now: Node): boolean =>
  isMath(old) && isMath(now) && (old as MathElement).source === now.textContent;

/** Copied words have each formula as it was written, a part of one the whole of it. */
function copy(e: ClipboardEvent) {
  const selection = getSelection();
  if (!e.clipboardData || e.defaultPrevented || !selection?.rangeCount || selection.isCollapsed) return;
  const range = selection.getRangeAt(0).cloneRange();
  const around = (n: Node) => (n instanceof Element ? n : n.parentElement)?.closest("md-math");
  const [first, last] = [around(range.startContainer), around(range.endContainer)];
  if (first) range.setStartBefore(first);
  if (last) range.setEndAfter(last);
  const part = range.cloneContents();
  const found = part.querySelectorAll<MathElement>("md-math");
  if (!found.length) return;
  // A copy of the element knows nothing of its words; the annotation KaTeX keeps for readers has no signs around it.
  const sources = [...document.querySelectorAll<MathElement>("md-math")].filter((el) => range.intersectsNode(el)).map((el) => el.source ?? el.textContent!);
  found.forEach((el, i) => {
    const words = document.createElement("span");
    words.style.whiteSpace = "pre-wrap";
    words.textContent = sources[i] ?? "";
    el.replaceWith(words);
  });
  const box = document.createElement("div");
  box.className = "md";
  box.style.cssText = "position:fixed;left:-9999px;top:0";
  box.append(part);
  document.body.append(box);
  e.clipboardData.setData("text/plain", box.innerText);
  e.clipboardData.setData("text/html", box.innerHTML);
  box.remove();
  e.preventDefault();
}

/** Draws the page's formulas from now on. */
export function startMath(): void {
  if (customElements.get("md-math")) return;
  customElements.define("md-math", class extends HTMLElement {
    source?: string;
    connectedCallback() {
      this.source ??= this.textContent ?? "";
      if (this.firstElementChild) return;
      if (drawing) this.draw(drawing);
      else void load().then((m) => m && this.isConnected && this.draw(m));
    }
    private draw(m: Drawing) {
      const html = drawOnce(m, this.source!);
      if (html !== null) this.innerHTML = html;
    }
  });
  document.addEventListener("copy", copy);
}
