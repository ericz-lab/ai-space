import { type ReactNode, useState } from "react";
import { Glyph } from "../../Glyph.tsx";
import type { Turn } from "../develop-api.ts";
import { commandOf, editItem, moveItem, removeItem } from "../develop-composer-rules.ts";
import { useLang } from "../../i18n.ts";
import { imeKey } from "../../ime-keys.ts";

/**
 * The queued messages above the composer (docs/develop.md#composer): each on one line, with Send
 * now (added to the running turn where the runtime takes that, else sent as the next turn), move
 * up and down, edit in place, and remove. The list belongs to the page (`Develop.tsx`), which
 * sends it when the turn ends; this only shows and changes it.
 */
export default function QueueList({ queue, onChange, onSendNow, running, title }: { /** In place of "sent when the turn ends", where it is not. */ title?: ReactNode; queue: Turn[]; onChange: (q: Turn[]) => void; /** Absent while another message is on its way. */ onSendNow?: (turn: Turn, index: number) => void; running: boolean }) {
  const { t } = useLang();
  const [editing, setEditing] = useState<{ i: number; text: string } | null>(null);
  if (!queue.length) return null;
  const save = () => {
    if (!editing) return;
    onChange(editItem(queue, editing.i, editing.text));
    setEditing(null);
  };
  return (
    <section className="develop-queue" aria-label={t("develop.queue.title")}>
      <h2 className="develop-queue-title">
        <Glyph name="queue" size={12} /> {title ?? t("develop.queue.title")}
      </h2>
      <ol>
        {queue.map((q, i) => (
          <li key={i} className="develop-queued">
            {editing?.i === i ? (
              <textarea
                className="develop-queued-edit"
                dir="auto"
                aria-label={t("develop.queue.edit")}
                value={editing.text}
                rows={Math.min(5, editing.text.split("\n").length)}
                autoFocus
                onChange={(e) => setEditing({ i, text: e.target.value })}
                onBlur={save}
                onKeyDown={(e) => {
                  if (imeKey(e)) return;
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    save();
                  }
                  if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    setEditing(null);
                  }
                }}
              />
            ) : (
              <button type="button" className="develop-queued-text" dir="auto" title={t("develop.queue.edit")} onClick={() => setEditing({ i, text: q.message })}>
                {q.message || "…"}
                {q.images.length > 0 && <small> · {t("develop.queue.images", { n: q.images.length })}</small>}
              </button>
            )}
            <span className="develop-queued-tools">
              {/* A command is no message a running turn could take. */}
              {onSendNow && !(running && commandOf(q.message)) && <button type="button" className="develop-queued-now" title={t(running ? "develop.queue.nowRunning" : "develop.queue.now")} onClick={() => onSendNow(q, i)}>
                {t("develop.queue.now")}
              </button>}
              <button type="button" className="develop-icon-btn" title={t("develop.queue.up")} aria-label={t("develop.queue.up")} disabled={i === 0} onClick={() => onChange(moveItem(queue, i, -1))}>
                <Glyph name="send" size={11} />
              </button>
              <button type="button" className="develop-icon-btn" title={t("develop.queue.down")} aria-label={t("develop.queue.down")} disabled={i === queue.length - 1} onClick={() => onChange(moveItem(queue, i, 1))}>
                <Glyph name="down" size={11} />
              </button>
              <button type="button" className="develop-icon-btn" title={t("develop.queue.remove")} aria-label={t("develop.queue.remove")} onClick={() => onChange(removeItem(queue, i))}>
                <Glyph name="close" size={10} weight={1.6} />
              </button>
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}
