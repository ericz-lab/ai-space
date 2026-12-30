import { type ReactNode, useMemo, useState } from "react";
import { useKeepPlace } from "./develop/transcript/context.ts";
import { useLang } from "./i18n.ts";

/** Longer than this many lines on a phone (about 40 letters each), a message is folded to its first 16 (styles.css). */
const LINES = 40;
const NARROW = 40;
/** In a wide column a line holds up to this many: what fits in the folded height there is not folded. */
const FOLDED = 16;
const WIDE = 160;

/** Whether a message is folded, by its words alone: its height is then the same from its first drawing on, on every screen. */
export function isLong(text: string): boolean {
  let narrow = 0;
  let wide = 0;
  let across = 0;
  for (let i = 0; i <= text.length; i++) {
    const code = text.charCodeAt(i);
    // Chinese, Japanese and Korean take two places.
    if (i < text.length && code !== 10) across += code >= 0x2e80 ? 2 : 1;
    if (i < text.length && code !== 10 && across < WIDE) continue;
    narrow += Math.max(1, Math.ceil(across / NARROW));
    wide++;
    across = 0;
    if (narrow > LINES && wide > FOLDED) return true;
  }
  return false;
}

/**
 * The person's words, a very long message folded with "Show all" under it. All of it is on the page
 * either way, so selecting and copying give the whole.
 */
export function LongWords({ text, children = text }: { text: string; /** The words as they are drawn, when they are more than text. */ children?: ReactNode }) {
  const { t } = useLang();
  const long = useMemo(() => isLong(text), [text]);
  const [open, setOpen] = useState(false);
  const keep = useKeepPlace<HTMLButtonElement>(open);
  if (!long) return children;
  return (
    <div className={`long-words${open ? "" : " folded"}`} data-opens-below>
      <div className="long-words-text" dir="auto">{children}</div>
      {/* Folded again, the button stays where it was pressed; opened, the words' beginning does. */}
      <button type="button" ref={keep.ref} className="linkbtn" aria-expanded={open} onClick={() => (open && keep.mark(), setOpen(!open))}>{t(open ? "chat.long.less" : "chat.long.all")}</button>
    </div>
  );
}
