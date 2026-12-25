import type { CSSProperties } from "react";
import { Glyph } from "../Glyph.tsx";
import { useLang } from "../i18n.ts";
import { IconButton } from "../Window.tsx";
import { type ClientWindow, spacesLink } from "./client-window.ts";

/** The start of the window's top in the desktop client: room for its buttons, the Space, Back and Forward. `alone`: not over the open rail. */
export default function WindowTop({ client: c, alone }: { client: ClientWindow; alone: boolean }) {
  const { t } = useLang();
  return (
    <div className={`sh-top${alone ? " alone" : ""}`} style={{ "--room": `${c.room}px` } as CSSProperties}>
      <button
        type="button"
        className="sh-space"
        aria-haspopup="menu"
        aria-label={`${c.name} · ${c.status}`}
        title={`${c.name} · ${c.status}`}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          location.href = spacesLink(r.left, r.bottom + 4);
        }}
      >
        <i className={c.state} aria-hidden="true" />
        <span>{c.name}</span>
        <Glyph name="chevron" size={12} weight={1.4} />
      </button>
      <IconButton icon="back" label={t("shell.back")} disabled={!c.back} onClick={() => history.back()} />
      <IconButton icon="forward" label={t("shell.forward")} disabled={!c.forward} onClick={() => history.forward()} />
    </div>
  );
}
