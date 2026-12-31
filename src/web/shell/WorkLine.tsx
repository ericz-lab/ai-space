import type { WorkTask } from "../../space/work/types.ts";
import { useLang } from "../i18n.ts";
import { askParts } from "./work-rules.ts";

/** What is asked, in a line, with what its tool does in words. */
export function AskLine({ ask }: { ask: NonNullable<WorkTask["ask"]> }) {
  const { t, lang } = useLang();
  if (lang === "zh" && ask.zh) return ask.zh;
  const { word, rest } = ask.kind === "permission" ? askParts(ask.text) : { word: null, rest: ask.text };
  return word ? (
    <>
      <i>{t(word)}</i> {rest}
    </>
  ) : (
    rest
  );
}
