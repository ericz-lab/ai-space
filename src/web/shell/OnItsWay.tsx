import { commandOf } from "../develop/develop-composer-rules.ts";
import type { Turn } from "../develop/develop-api.ts";
import { PersonMessage } from "../develop/transcript/Turn.tsx";
import { type Key, useLang } from "../i18n.ts";
import { type Began, sendKept } from "./kept.ts";
import { refusal } from "./ModelPill.tsx";
import type { Going } from "./talk-state.ts";

const KEPT: Record<"looking" | "no" | "unknown", Key> = { looking: "talk.kept.looking", no: "talk.kept.no", unknown: "talk.kept.unknown" };

/**
 * A message that has no answer yet, and what the page does about it; or one from a page that is gone, which goes on
 * with a tap only (docs/unified-shell.md#a-message-on-a-bad-line). `back`: its words, for the box.
 */
export default function OnItsWay({ at, going, back, onBegan }: { /** The conversation it is among. */ at: string; going: Going; back: (turn: Turn) => void; onBegan: (began: Began, going: Going) => void }) {
  const { t } = useLang();
  const { turn, asking, stop, kept, post, lostImages } = going;
  if (commandOf(turn.message) && !asking && !kept) return null;
  const take = () => {
    stop();
    // A send of this page gives its words back itself.
    if (kept) back(turn);
  };
  const send = () => void sendKept(at, going.id, back).then((began) => began && onBegan(began, going));
  return (
    <div className="tk-waiting tk-way">
      <PersonMessage text={turn.message} images={turn.images} extra={<small role="status">
        <span>
          {t(kept ? KEPT[kept.arrived] : asking ? "talk.asking" : "talk.sending")}
          {kept?.error && ` ${refusal(kept.error, t)}`}
          {!!lostImages && ` ${t("talk.kept.images", { n: lostImages })}`}
        </span>
        {(asking || kept) && (
          <span className="tk-way-acts">
            {kept && post && <button type="button" className="tk-quiet" onClick={send}>{t("talk.kept.send")}</button>}
            <button type="button" className="tk-quiet" onClick={take}>{t("talk.stopAsking")}</button>
          </span>
        )}
      </small>} />
    </div>
  );
}
