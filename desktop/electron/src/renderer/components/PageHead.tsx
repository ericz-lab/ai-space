import type { ReactNode } from "react";
import { useApp } from "../app-context.ts";
import { BackArrowSmall } from "./icons.tsx";

/** pages.css's head of a page one level below home: back to 首页 · the title · one tool · a lede under it. */
export function PageHead({ title, tool, lede }: { title: string; tool?: ReactNode; lede?: ReactNode }) {
  const { t, go } = useApp();
  return (
    <div className="as-pagehead">
      <div className="as-pagehead__back">
        <a className="as-back" onClick={() => go({ name: "home" })}>
          <BackArrowSmall />
          {t("all.back")}
        </a>
        <span className="as-pagehead__rule" />
      </div>
      <h1 className="as-pagehead__title">{title}</h1>
      {tool ?? <span />}
      {lede && <p className="as-pagehead__lede">{lede}</p>}
    </div>
  );
}
