/**
 * A slide deck on the pages port: the deck alone, in any browser (served by src/kinds/slides
 * through src/shell.ts). Slides load from their own files beside it, same origin, so builds play;
 * `#slide-<id>` (or `#slide-<n>`, 1-based) opens that slide, and `#print` opens the print dialog.
 */
import { copyText } from "../../../copy-text.ts";
import type { Deck } from "../../../../space/pages/kinds/slides/format.ts";
import { publicLang, readData, toast } from "../../shared/public.ts";
import { DeckView } from "./deck.ts";
import { deckText, STRINGS } from "./strings.ts";

const deck = readData<Deck>();
const s = STRINGS[publicLang()];
const file = (path: string) => path.split("/").map(encodeURIComponent).join("/");

/** The slide a hash names: by id, else by its number. */
function fromHash(): string | undefined {
  const m = /^#slide-([A-Za-z0-9_-]{1,64})$/.exec(location.hash);
  if (!m) return undefined;
  if (deck.slides.some((x) => x.id === m[1])) return m[1];
  const n = Number(m[1]);
  return Number.isInteger(n) && n >= 1 ? deck.slides[n - 1]?.id : undefined;
}

const view = new DeckView({
  host: document.getElementById("app")!,
  deck,
  text: deckText((k) => s[k]!),
  title: deck.title || document.title,
  steps: true,
  src: (x) => file(x.file),
  aloneHref: (x) => `_k/slide/${encodeURIComponent(x.id)}`,
  start: fromHash(),
  onLink: (x) => {
    const url = `${location.href.split("#")[0]}#slide-${x.id}`;
    void copyText(url).then((ok) => toast(ok ? s["slides.copied"]! : url));
  },
  onSlide: (x) => {
    if (location.hash !== "#print") history.replaceState(null, "", `#slide-${x.id}`);
  },
});
window.addEventListener("hashchange", () => {
  const id = fromHash();
  if (id && id !== view.current.id) view.goTo(id);
});
if (location.hash === "#print") {
  history.replaceState(null, "", `#slide-${view.current.id}`);
  void view.print();
}
