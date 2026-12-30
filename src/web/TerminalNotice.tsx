import { useState } from "react";
import { copyText } from "./copy-text.ts";
import type { useLang } from "./i18n.ts";

/**
 * What the page itself has to say over a terminal: in the Terminal window, Develop's Terminal tab and
 * its CLI screen (docs/terminal.md#web-ui). It lies on the terminal and never in its output.
 */
export type TerminalSay =
  | { kind: "paste-too-long" }
  /** A program copied `text`, and the browser wants a click for it (terminal-copy.ts). */
  | { kind: "copy"; text: string };

/** What a terminal says once a program copied: a refused copy asks for its click, a newer one that went through takes an older question away. */
export const afterCopy = (text: string | null, now: TerminalSay | undefined): TerminalSay | undefined => (text !== null ? { kind: "copy", text } : now?.kind === "copy" ? undefined : now);

export default function TerminalNotice({ say, onDone, t }: { say?: TerminalSay; onDone: () => void; t: ReturnType<typeof useLang>["t"] }) {
  const [failed, setFailed] = useState<TerminalSay | null>(null);
  if (!say) return null;
  return (
    <div className="term-say" role="status">
      <span>{say.kind === "copy" ? t(failed === say ? "term.copyFailed" : "term.copyWaits") : t("term.pasteTooLong")}</span>
      {say.kind === "copy" && (
        <button type="button" className="btn2 sm" onClick={() => void copyText(say.text).then((ok) => (ok ? onDone() : setFailed(say)))}>
          {t("sc.copy")}
        </button>
      )}
      <button type="button" className="term-tab-x" aria-label={t("common.close")} title={t("common.close")} onClick={onDone}>
        ✕
      </button>
    </div>
  );
}
