import { useState } from "react";
import { Glyph } from "../../Glyph.tsx";
import { useLang } from "../../i18n.ts";
import { stopRunAt } from "../../run-follow.ts";
import { MAY_HAVE } from "../../send-once.ts";
import type { DevTurn } from "../develop-turns.ts";
import { useDevelopRun } from "../transcript/live.ts";
import Markdown, { CopyButton } from "../transcript/Markdown.tsx";

/** A question asked beside a conversation (`/btw`), and the run that answers it: null until the Space has named it. */
export type Aside = { question: string; runId: string | null; error?: string };

/** What the answer says: all its words but those between two calls, which only say what it looks up. */
export function asideAnswer(turn: DevTurn | null): string {
  const steps = turn?.steps ?? [];
  const from = steps.findLastIndex((s) => s.kind === "tool") + 1;
  return steps.slice(from).flatMap((s) => (s.kind === "text" ? [s.text] : [])).join("\n\n").trim();
}

/**
 * A side question over the message box (docs/develop.md#side-questions): the question, and the answer as it
 * comes. The conversation above goes on meanwhile and keeps nothing of either; closed, both are gone.
 */
export default function SideQuestion({ aside, base, onClose }: { aside: Aside; /** The routes of the agent that answers. */ base: string; onClose: () => void }) {
  const { t } = useLang();
  const run = useDevelopRun(base, aside.runId, true, undefined, undefined, true);
  const [stopping, setStopping] = useState(false);
  const turn = run.turn ?? run.ended;
  const over = !!aside.error || !!run.error || (!!aside.runId && run.over === aside.runId);
  const text = asideAnswer(turn);
  const failed = (aside.error === MAY_HAVE ? t("chat.mayHave") : aside.error) || run.error || turn?.error || (over && !text ? t(turn?.end === "interrupted" ? "develop.aside.stopped" : "develop.aside.none") : "");
  const stop = () => {
    if (!aside.runId || over) return;
    setStopping(true);
    void stopRunAt(base, aside.runId).catch(() => setStopping(false));
  };
  return (
    <section className="develop-aside" aria-label={t("develop.aside.title")}>
      <header>
        <strong title={aside.question}>{aside.question}</strong>
        <button type="button" className="develop-icon-btn" title={t("develop.aside.close")} aria-label={t("develop.aside.close")} onClick={() => (stop(), onClose())}>
          <Glyph name="close" size={11} weight={1.6} />
        </button>
      </header>
      <div className="develop-aside-answer" aria-live="polite" aria-busy={!over}>
        {text && <Markdown text={text} live={!over} />}
        {!over && !text && <p className="develop-aside-wait">{t(run.retrying ? "develop.aside.retrying" : "develop.aside.wait")}</p>}
        {failed && <p className="develop-err" role="alert">{failed}</p>}
      </div>
      <footer>
        <small>{t("develop.aside.note")}</small>
        {!over && <button type="button" className="develop-copy" disabled={!aside.runId || stopping} onClick={stop}>{t("develop.stop")}</button>}
        {over && text && <CopyButton text={text} label={t("develop.t.copy")} />}
      </footer>
    </section>
  );
}
