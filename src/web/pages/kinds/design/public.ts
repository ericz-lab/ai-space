/**
 * A design on the pages port: the canvas alone, in any browser (served by src/kinds/design through
 * src/shell.ts). Boards load from their own files beside it; `#board-<id>` shows that board.
 */
import { copyText } from "../../../copy-text.ts";
import type { Placed, PlacedBoard } from "../../../../space/pages/kinds/design/format.ts";
import { publicLang, readData, setHead, toast } from "../../shared/public.ts";
import { Boards } from "./boards.ts";
import { STRINGS } from "./strings.ts";

const doc = readData<Placed>();
const lang = publicLang();
const s = STRINGS[lang];
const text = { zoomIn: s["design.zoomIn"]!, zoomOut: s["design.zoomOut"]!, fit: s["design.fit"]!, actual: s["design.actual"]!, zoom: s["design.zoom"]!, alone: s["design.alone"]!, link: s["design.link"]!, pages: s["design.pages"]! };
const file = (b: PlacedBoard) => b.file.split("/").map(encodeURIComponent).join("/");
const boardId = () => (/^#board-([A-Za-z0-9_-]{1,40})$/.exec(location.hash) ?? [])[1];

setHead(doc.title || document.title, doc.boards.length === 1 ? s["design.boards.one"]! : s["design.boards"]!.replace("{n}", String(doc.boards.length)));
const first = boardId();
const firstBoard = first ? doc.boards.find((b) => b.id === first) : undefined;
const view = new Boards({
  host: document.getElementById("app")!,
  doc,
  text,
  src: file,
  aloneHref: file,
  ...(firstBoard ? { page: firstBoard.page } : {}),
  onLink: (b) => {
    const url = `${location.href.split("#")[0]}#board-${b.id}`;
    history.replaceState(null, "", `#board-${b.id}`);
    void copyText(url).then((ok) => toast(ok ? s["design.copied"]! : url));
  },
});
const show = () => {
  const id = boardId();
  if (id && view.board(id)) view.focus(id);
};
if (first) requestAnimationFrame(() => requestAnimationFrame(show));
window.addEventListener("hashchange", show);
