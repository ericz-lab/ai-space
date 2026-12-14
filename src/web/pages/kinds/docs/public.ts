/**
 * A document on the pages port: the reader alone, in any browser (served by src/kinds/docs through
 * src/shell.ts). `#<tab>` and `#<tab>/<heading>` open a tab and a heading; `?print=1` opens the
 * browser's print dialog once the page is laid out (the app's "print" button uses it).
 */
import type { DocView } from "../../../../space/pages/kinds/docs/format.ts";
import { publicLang, readData, toast } from "../../shared/public.ts";
import { Reader } from "./reader.ts";
import { STRINGS } from "./strings.ts";
// After the reader's own styles, which these override (print).
import "./public.css";

const doc = readData<DocView>();
const s = STRINGS[publicLang()];
const file = (p: string) => p.split("/").map(encodeURIComponent).join("/");
const here = () => location.href.split("#")[0]!.split("?")[0]!;

const reader = new Reader({
  host: document.getElementById("app")!,
  doc,
  text: (k) => s[k] ?? k,
  fileUrl: file,
  mdUrl: (id) => `_k/md/${encodeURIComponent(id)}`,
  linkUrl: (hash) => `${here()}${hash}`,
  print: () => window.print(),
  toast,
  hash: location.hash,
  onNavigate: (hash) => {
    if (location.hash !== hash) history.replaceState(null, "", hash);
  },
});
window.addEventListener("hashchange", () => reader.go(location.hash));

if (new URLSearchParams(location.search).has("print")) {
  // Every tab prints; lazy images in hidden tabs would print empty, so load them all first.
  const waits: Promise<unknown>[] = [document.fonts.ready];
  for (const img of document.images) {
    img.loading = "eager";
    if (!img.complete) waits.push(new Promise((done) => {
      img.addEventListener("load", done, { once: true });
      img.addEventListener("error", done, { once: true });
    }));
  }
  void Promise.all(waits).then(() => setTimeout(() => window.print(), 150));
}
