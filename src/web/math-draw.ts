import css from "katex/dist/katex.min.css" with { type: "text" };
import ams from "katex/dist/fonts/KaTeX_AMS-Regular.woff2" with { type: "file" };
import calBold from "katex/dist/fonts/KaTeX_Caligraphic-Bold.woff2" with { type: "file" };
import cal from "katex/dist/fonts/KaTeX_Caligraphic-Regular.woff2" with { type: "file" };
import frakBold from "katex/dist/fonts/KaTeX_Fraktur-Bold.woff2" with { type: "file" };
import frak from "katex/dist/fonts/KaTeX_Fraktur-Regular.woff2" with { type: "file" };
import mainBold from "katex/dist/fonts/KaTeX_Main-Bold.woff2" with { type: "file" };
import mainBoldItalic from "katex/dist/fonts/KaTeX_Main-BoldItalic.woff2" with { type: "file" };
import mainItalic from "katex/dist/fonts/KaTeX_Main-Italic.woff2" with { type: "file" };
import main from "katex/dist/fonts/KaTeX_Main-Regular.woff2" with { type: "file" };
import mathBoldItalic from "katex/dist/fonts/KaTeX_Math-BoldItalic.woff2" with { type: "file" };
import mathItalic from "katex/dist/fonts/KaTeX_Math-Italic.woff2" with { type: "file" };
import sansBold from "katex/dist/fonts/KaTeX_SansSerif-Bold.woff2" with { type: "file" };
import sansItalic from "katex/dist/fonts/KaTeX_SansSerif-Italic.woff2" with { type: "file" };
import sans from "katex/dist/fonts/KaTeX_SansSerif-Regular.woff2" with { type: "file" };
import script from "katex/dist/fonts/KaTeX_Script-Regular.woff2" with { type: "file" };
import size1 from "katex/dist/fonts/KaTeX_Size1-Regular.woff2" with { type: "file" };
import size2 from "katex/dist/fonts/KaTeX_Size2-Regular.woff2" with { type: "file" };
import size3 from "katex/dist/fonts/KaTeX_Size3-Regular.woff2" with { type: "file" };
import size4 from "katex/dist/fonts/KaTeX_Size4-Regular.woff2" with { type: "file" };
import typewriter from "katex/dist/fonts/KaTeX_Typewriter-Regular.woff2" with { type: "file" };
import katex from "katex";

/**
 * KaTeX, its stylesheet and its fonts: a part that comes with the first formula (math.ts). The
 * bundler gives a later part's stylesheet a file nothing asks for, so it is text here and the page is
 * handed it; the fonts are files of the Server's like the script's, asked for as a formula needs them.
 */
const FONTS: Record<string, string> = {
  "AMS-Regular": ams, "Caligraphic-Bold": calBold, "Caligraphic-Regular": cal, "Fraktur-Bold": frakBold, "Fraktur-Regular": frak,
  "Main-Bold": mainBold, "Main-BoldItalic": mainBoldItalic, "Main-Italic": mainItalic, "Main-Regular": main,
  "Math-BoldItalic": mathBoldItalic, "Math-Italic": mathItalic, "SansSerif-Bold": sansBold, "SansSerif-Italic": sansItalic,
  "SansSerif-Regular": sans, "Script-Regular": script, "Size1-Regular": size1, "Size2-Regular": size2, "Size3-Regular": size3,
  "Size4-Regular": size4, "Typewriter-Regular": typewriter,
};

/** The stylesheet with each font at the address its file has beside `base`, in the one format every browser here reads. */
export const styles = (base: string): string =>
  css.replace(/src:url\(fonts\/KaTeX_([\w-]+)\.woff2\)[^;}]*/g, (_, name: string) => `src:url(${JSON.stringify(new URL(FONTS[name]!, base).href)}) format("woff2")`);

/** What KaTeX puts in a refused command's place, without what stood in it; no formula names the colour. */
const REFUSED = "#c0ffe1";

/**
 * A formula's markup, or null for one to leave as written. Words of a reply are not trusted: no command may
 * link, load or name a class, and none may be larger than a page or expand for ever.
 */
export function draw(tex: string, display: boolean): string | null {
  try {
    const html = katex.renderToString(tex, { displayMode: display, throwOnError: true, errorColor: REFUSED, trust: false, strict: "ignore", maxSize: 50, maxExpand: 1000 });
    return html.includes(REFUSED) ? null : html;
  } catch {
    return null;
  }
}
