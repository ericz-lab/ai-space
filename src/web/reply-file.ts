import { fieldsOrNull } from "../space/decode.ts";
import type { Key } from "./i18n.ts";

/**
 * Saving a file a reply links to (chat-markdown.ts `localFile`), or one of the Files panel: the link is an
 * ordinary download, asked about first. A browser says nothing useful of a download that was refused, so the
 * page says in words behind the link why there is no file.
 */

const WORDS: Record<string, Key> = { gone: "chat.file.gone", refused: "chat.file.refused", folder: "chat.file.folder" };

/** Null when the file at `href` can be had, else the words for why not. */
export async function whyNoFile(href: string): Promise<Key | null> {
  try {
    // One byte says whether it is there; an empty file has none to send (416).
    const r = await fetch(href, { headers: { range: "bytes=0-0" } });
    if (r.ok || r.status === 416) {
      void r.body?.cancel().catch(() => {});
      return null;
    }
    const reason = fieldsOrNull(await r.json().catch(() => null))?.reason;
    return (typeof reason === "string" && WORDS[reason]) || "chat.file.failed";
  } catch {
    return "chat.file.failed";
  }
}

/** For the click handler of what holds such links; true when the click was on one. */
export function savesFile(e: { target: EventTarget | null; preventDefault(): void }, t: (key: Key) => string): boolean {
  const link = e.target instanceof Element ? e.target.closest<HTMLAnchorElement>("a.md-file[download]") : null;
  if (!link) return false;
  e.preventDefault();
  if (link.ariaBusy === "true") return true;
  link.ariaBusy = "true";
  void whyNoFile(link.href).then((why) => {
    link.ariaBusy = null;
    const said = link.nextElementSibling?.matches(".md-file-said") ? link.nextElementSibling : null;
    if (!why) {
      said?.remove();
      const save = document.createElement("a");
      save.href = link.href;
      save.download = "";
      save.hidden = true;
      document.body.append(save);
      save.click();
      save.remove();
      return;
    }
    const words = said ?? document.createElement("span");
    words.className = "md-file-said";
    words.setAttribute("role", "alert");
    words.textContent = t(why);
    if (!said) link.after(words);
  });
  return true;
}
