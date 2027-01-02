import { type RefObject, useLayoutEffect, useRef, useState } from "react";
import { useLang } from "../../i18n.ts";
import { asSaid, type Doc, pieces, toggle } from "../../spoken-edits.ts";
import { addTerm } from "./begin.ts";

/**
 * Corrections said while dictating, as a message box shows them (docs/develop.md#spoken-corrections). A text field draws
 * no line through a word, so a layer of the same letters lies over it, unseen but for the lines: the field holds the struck
 * words too (`shown`), and what it stands for, and sends, is without them.
 */

/** What decides where a letter stands. */
const SAME = [
  "font-family", "font-size", "font-weight", "font-style", "font-feature-settings", "font-variant", "font-kerning", "font-optical-sizing", "text-rendering",
  "letter-spacing", "word-spacing", "line-height", "text-indent", "text-align", "tab-size", "padding-top", "padding-right", "padding-bottom", "padding-left",
  // A field keeps the room around Chinese punctuation that other text gives up.
  "text-spacing-trim", "text-autospace", "line-break", "word-break",
];

export function SpokenLayer({ box, layer, doc }: { box: RefObject<HTMLTextAreaElement | null>; layer: RefObject<HTMLDivElement | null>; doc: Doc }) {
  const drawn = doc.marks.some((m) => m.on);
  useLayoutEffect(() => {
    const field = box.current, over = layer.current;
    if (!field || !over) return;
    const fit = () => {
      const style = getComputedStyle(field);
      for (const k of SAME) over.style.setProperty(k, style.getPropertyValue(k));
      Object.assign(over.style, { left: `${field.offsetLeft + field.clientLeft}px`, top: `${field.offsetTop + field.clientTop}px`, width: `${field.clientWidth}px`, height: `${field.clientHeight}px` });
      over.scrollTop = field.scrollTop;
    };
    fit();
    const sizes = new ResizeObserver(fit);
    sizes.observe(field);
    field.addEventListener("scroll", fit);
    return () => {
      sizes.disconnect();
      field.removeEventListener("scroll", fit);
    };
  }, [doc, drawn]);
  if (!drawn) return null;
  return (
    <div ref={layer} className="spoken-layer" dir="auto" aria-hidden="true">
      {pieces(doc).map((p, i) => (p.struck ? <s key={`s${p.mark}`} data-mark={p.mark}>{p.text}</s> : p.mark !== undefined ? <mark key={i}>{p.text}</mark> : p.text))}
      {/* A last empty line has its height in the field. */}
      {"\u200b"}
    </div>
  );
}

/** The correction whose struck words are at this point of the page. */
export function struckAt(layer: HTMLDivElement | null, x: number, y: number): number | null {
  for (const s of layer?.querySelectorAll<HTMLElement>("s[data-mark]") ?? []) {
    for (const r of s.getClientRects()) if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return Number(s.dataset.mark);
  }
  return null;
}

/** Under the box: each correction as a button that takes it back, or makes it after all. */
export function SpokenNote({ doc, onDoc }: { doc: Doc; onDoc: (doc: Doc) => void }) {
  const { t } = useLang();
  const added = useRef(new Set<string>());
  const [said, setSaid] = useState("");
  if (!doc.marks.length) return null;
  const spelled = [...new Set(doc.marks.filter((m) => m.on && m.kind === "spell").map((m) => m.now))].filter((w) => !added.current.has(w));
  const add = (word: string) => {
    added.current.add(word);
    addTerm(word).then(() => setSaid(t("develop.spoken.added", { word })), (e: Error) => {
      added.current.delete(word);
      setSaid(e.message);
    });
    setSaid("");
  };
  return (
    <div className="spoken-note" role="status">
      <span>{t("develop.spoken.title")}</span>
      {doc.marks.map((m, i) => {
        const now = m.now.trim() || (m.now ? t("develop.spoken.break") : "");
        const what = !m.old ? (m.now.trim() ? t("develop.spoken.put", { now }) : now) : m.now ? t("develop.spoken.change", { old: m.old.trim(), now: m.now }) : t("develop.spoken.gone", { old: m.old.trim() });
        const label = t(m.on ? "develop.spoken.undo" : "develop.spoken.redo", { what });
        return (
          <button key={i} type="button" className={m.on ? "" : "off"} aria-pressed={m.on} title={label} aria-label={label} onMouseDown={(e) => e.preventDefault()} onClick={() => onDoc(toggle(doc, i))}>
            {m.old && (m.on ? <s>{m.old.trim()}</s> : <span>{m.old.trim()}</span>)}
            {now && <span className={m.on ? "now" : ""}>{m.on ? (m.old ? now : `+ ${now}`) : `→ ${now}`}</span>}
          </button>
        );
      })}
      {doc.marks.filter((m) => m.on).length > 1 && <button type="button" className="all" onMouseDown={(e) => e.preventDefault()} onClick={() => onDoc(asSaid(doc))}>{t("develop.spoken.all")}</button>}
      {spelled.map((w) => <button key={w} type="button" className="all" onMouseDown={(e) => e.preventDefault()} onClick={() => add(w)}>{t("develop.spoken.add", { word: w })}</button>)}
      {said && <span>{said}</span>}
    </div>
  );
}
