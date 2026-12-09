/**
 * A design system on the pages port: the brand book alone, in any browser (served by
 * src/kinds/design-system through src/shell.ts). Files load beside it; `#ds-<section>` opens at
 * that section; the print button prints the whole book (or saves it as a PDF).
 */
import type { SystemView } from "../../../../space/pages/kinds/design-system/index.ts";
import { publicLang, readData } from "../../shared/public.ts";
import { Book } from "./book.ts";
import { STRINGS } from "./strings.ts";

const sys = readData<SystemView>();
const s = STRINGS[publicLang()];
const file = (f: string) => f.split("/").map(encodeURIComponent).join("/");
const book = new Book({
  host: document.getElementById("app")!,
  sys,
  t: (key, vars) => (s[key] ?? key).replace(/\{(\w+)\}/g, (m, k: string) => (vars && k in vars ? String(vars[k]) : m)),
  url: file,
  kUrl: (p) => `_k/${file(p)}`,
  print: true,
});
const show = () => {
  const el = location.hash.startsWith("#ds-") ? document.getElementById(location.hash.slice(1)) : null;
  el?.scrollIntoView({ block: "start" });
};
if (location.hash) requestAnimationFrame(() => requestAnimationFrame(show));
window.addEventListener("hashchange", show);
// Printing shows the book in the reader's mode as it is; frames print as they are drawn.
window.addEventListener("beforeprint", () => book.root.classList.add("printing"));
window.addEventListener("afterprint", () => book.root.classList.remove("printing"));
