import type { ReactNode } from "react";
import { TitleBar } from "./TitleBar.tsx";

/** The window: the title bar over a page. `white`: the light home's white ground (home.html). */
export function Window({ white = false, children }: { white?: boolean; children: ReactNode }) {
  return (
    <div className={`as-window${white ? " as-window--white" : ""}`}>
      <TitleBar />
      {children}
    </div>
  );
}

/** A quotation as the design writes it: 「…」 in Chinese, “…” in English. */
export const quote = (s: string, lang: "zh" | "en") => (lang === "zh" ? `「${s}」` : `“${s}”`);
