import { commandOf } from "../develop/develop-composer-rules.ts";
import { PersonMessage } from "../develop/transcript/Turn.tsx";
import { useLang } from "../i18n.ts";
import type { Going } from "./talk-state.ts";

/** A message that has no answer yet, and what the page does about it (docs/unified-shell.md#a-message-on-a-bad-line). */
export default function OnItsWay({ going }: { going: Going }) {
  const { t } = useLang();
  const { turn, asking, stop } = going;
  if (commandOf(turn.message) && !asking) return null;
  return (
    <div className="tk-waiting">
      <PersonMessage text={turn.message} images={turn.images} extra={<small role="status">
        {t(asking ? "talk.asking" : "talk.sending")}
        {asking && <button type="button" className="tk-quiet" onClick={stop}>{t("talk.stopAsking")}</button>}
      </small>} />
    </div>
  );
}
