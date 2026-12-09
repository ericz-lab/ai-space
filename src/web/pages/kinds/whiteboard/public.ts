/**
 * A whiteboard on the pages port: the board alone, in any browser (served by src/kinds/whiteboard
 * through src/shell.ts). `#item-<id>` shows that item or frame; a tap on an item selects it and puts
 * its link in the address bar. Export downloads `_k/board.svg` (or a PNG drawn from it).
 */
import type { Placed } from "../../../../space/pages/kinds/whiteboard/layout.ts";
import { publicLang, readData, setHead, toast } from "../../shared/public.ts";
import { Whiteboard } from "./board.ts";
import { boardText } from "./index.ts";
import { STRINGS } from "./strings.ts";

const doc = readData<Placed>();
const s = STRINGS[publicLang()];
const t = (k: string) => s[k] ?? k;
const text = boardText(t);
const file = (f: string) => f.split("/").map(encodeURIComponent).join("/");
const itemId = () => (/^#item-([A-Za-z0-9_-]{1,40})$/.exec(location.hash) ?? [])[1];
const count = doc.items.filter((i) => i.type !== "group").length;

setHead(doc.title || document.title, text.items(count));
const first = itemId();
const board = new Whiteboard({
  host: document.getElementById("app")!,
  doc,
  text,
  src: file,
  svgUrl: (dark) => (dark ? "_k/board-dark.svg" : "_k/board.svg"),
  onTap: (it) => {
    board.mark("sel", it);
    history.replaceState(null, "", it ? `#item-${it.id}` : location.pathname + location.search);
  },
  onLink: (it) => {
    const url = `${location.href.split("#")[0]}#item-${it.id}`;
    history.replaceState(null, "", `#item-${it.id}`);
    navigator.clipboard?.writeText(url).then(() => toast(t("whiteboard.copied")), () => toast(url));
  },
  onError: toast,
});
const show = () => {
  const id = itemId();
  const it = id ? board.item(id) : undefined;
  if (!it) return;
  board.focus(it.id);
  board.mark("sel", it);
};
if (first) requestAnimationFrame(() => requestAnimationFrame(show));
window.addEventListener("hashchange", show);
