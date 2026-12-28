import type { RunSource } from "../../space/agents/run-source.ts";
import { localTime } from "../format.ts";
import { type Key, useLang } from "../i18n.ts";
import { useShell } from "./context.ts";
import { type FailureAct, failureWords } from "./failure-words.ts";

const LABEL: Record<FailureAct, Key> = { "sign-in": "talk.fail.doSignIn", key: "talk.setup.changeKey", model: "talk.fail.doModel", retry: "talk.again" };

/** What the newest turn's failure offers; an earlier one only says what happened. */
export type FailureActs = {
  /** Open the model menu. */
  onModel: () => void;
  /** Ask the same again; absent when there is nothing to ask again. */
  onRetry?: () => void;
};

/** How a turn failed, once: the cause, the one thing that helps with asking again beside it, and what the runtime wrote behind them. */
export default function TurnFailure({ error, source, machine, acts }: { error: string; source: RunSource | undefined; /** The peer it ran on. */ machine: string | null; acts?: FailureActs }) {
  const { t, lang } = useLang();
  const shell = useShell();
  const { says, act, resetsAt } = failureWords(error, source);
  // A peer's sign-ins and keys are changed there, not in the settings of this Space.
  const there = machine && acts && (act === "key" ? "talk.setup.keyThere" : act === "sign-in" ? "talk.fail.signInThere" : null);
  const settings = (section: string) => (machine ? undefined : () => shell.go({ at: "settings", section }));
  const on = acts && { "sign-in": settings("models"), key: settings("gateway"), model: acts.onModel, retry: acts.onRetry }[act];
  return (
    <div className="tk-fail" role="alert">
      <p>
        <span>
          {t(says, { name: source?.name || t("talk.fail.someone"), time: resetsAt === undefined ? "" : localTime(resetsAt, lang) })}
          {there && ` ${t(there, { name: machine })}`}
        </span>
        {on && <button type="button" className="tk-pill" onClick={on}>{t(LABEL[act])}</button>}
        {act !== "retry" && acts?.onRetry && <button type="button" className="tk-quiet" onClick={acts.onRetry}>{t("talk.again")}</button>}
      </p>
      {error && <details><summary>{t("talk.fail.raw")}</summary><code>{error}</code></details>}
    </div>
  );
}
