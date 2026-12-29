import { useRef } from "react";
import { createPortal } from "react-dom";
import { barFrameName } from "../../space/app-bar.ts";
import { useLang } from "../i18n.ts";
import { pagesSrc } from "../Pages.tsx";
import { useAccentParam, useAppearance } from "../theme.ts";
import { BarItems, useAppBar } from "./AppBar.tsx";

/** A published page in the right pane: W-Pages' own view of it, so a board is drawn on and a page commented here too. Its controls go into the pane's head. */
export default function PageView({ name, slot }: { name: string; slot: HTMLElement | null }) {
  const { t, lang } = useLang();
  const { scheme } = useAppearance();
  const accent = useAccentParam();
  const frame = useRef<HTMLIFrameElement>(null);
  const bar = useAppBar(frame, true);
  // The pane has the page's name, its address and the way to close it: no way back to the list, no second address.
  const items = bar.items.filter((i) => i.role !== "back" && !i.href);
  const src = pagesSrc({ lang, scheme, accent, page: name, shell: true });
  return (
    <>
      {slot && createPortal(<BarItems items={items} send={bar.send} />, slot)}
      <iframe key={src} ref={frame} name={barFrameName(scheme)} className="sh-frame" src={src} title={t("pages.title")} />
    </>
  );
}
