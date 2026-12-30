import type { useLang } from "./i18n.ts";

/**
 * What the page itself has to say over a terminal: in the Terminal window, Develop's Terminal tab and
 * its CLI screen (docs/terminal.md#web-ui). It lies on the terminal and never in its output.
 */
export type TerminalSay = { kind: "paste-too-long" };

export default function TerminalNotice({ say, onDone, t }: { say?: TerminalSay; onDone: () => void; t: ReturnType<typeof useLang>["t"] }) {
  if (!say) return null;
  return (
    <div className="term-say" role="status">
      <span>{t("term.pasteTooLong")}</span>
      <button type="button" className="term-tab-x" aria-label={t("common.close")} title={t("common.close")} onClick={onDone}>
        ✕
      </button>
    </div>
  );
}
