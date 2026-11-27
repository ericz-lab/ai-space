import { useLayoutEffect, useRef, useState } from "react";
import { checkImage, type ComposerImage, fieldHeight, sendBlock, sendsOnEnter } from "../../shared/composer.ts";
import { bridge, useApp } from "../app-context.ts";
import { problemWords } from "./actions.ts";
import { Mic, PlusSmall, SendArrow, WcClose } from "./icons.tsx";
import { ModelPill, PermissionPill, useTeam } from "./TeamPills.tsx";

function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/**
 * The thread's composer (thread-*.html): words and at most one picture into this thing. Enter
 * sends, Shift+Enter makes a new line, the field grows to five lines. A failure keeps the words.
 * `quiet`: another button on the page is the ink one (an open approval), so send stays quiet.
 */
export function Composer({ topicId, quiet, onSent }: { topicId: number; quiet: boolean; onSent: () => void }) {
  const { info, t } = useApp();
  const { team, set } = useTeam();
  const [text, setText] = useState("");
  const [image, setImage] = useState<ComposerImage | null>(null);
  const [sending, setSending] = useState(false);
  const [err, setErr] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  const file = useRef<HTMLInputElement>(null);
  // One id per message: a retry after a failure is the same order to the Space.
  const msgId = useRef<string | null>(null);

  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${fieldHeight(el.scrollHeight)}px`;
  }, [text]);

  const block = sendBlock({ text, image, sending });
  const send = async () => {
    if (block) {
      if (block === "needs-words") setErr(t("compose.needsWords"));
      if (block === "too-long") setErr(t("compose.tooLong"));
      return;
    }
    setSending(true);
    setErr("");
    msgId.current ??= crypto.randomUUID();
    const r = await bridge().orders.follow({ topicId, text: text.trim(), id: msgId.current, ...(image ? { image: { mime: image.mime, data: image.data } } : {}) });
    setSending(false);
    if (!r.ok) return setErr(t("compose.failed", { error: problemWords(r.problem, t) }));
    msgId.current = null;
    setText("");
    setImage(null);
    onSent();
  };

  const pick = async (f: File | undefined) => {
    if (!f) return;
    const bytes = new Uint8Array(await f.arrayBuffer());
    const c = checkImage(bytes);
    if (!c.ok) return setErr(t(c.reason === "size" ? "compose.tooBig" : "compose.badType"));
    setErr("");
    msgId.current = null;
    setImage({ name: f.name, mime: c.mime, bytes: bytes.byteLength, data: base64(bytes) });
  };

  const hint = info.pressMode === "hold" ? t("compose.hint") : t("compose.hint.toggle");
  return (
    <div className="as-tcompose">
      <div className="as-tcol">
        <div className="as-composer" onClick={(e) => e.target === e.currentTarget && field.current?.focus()}>
          {image && (
            <div className="as-composer__chips">
              <span className="as-imgchip">
                <img src={`data:${image.mime};base64,${image.data}`} alt="" />
                <span className="as-imgchip__name">{image.name}</span>
                <button className="as-imgchip__x" title={t("compose.removeImage")} aria-label={t("compose.removeImage")} onClick={() => setImage(null)}>
                  <WcClose />
                </button>
              </span>
            </div>
          )}
          <div className="as-composer__input as-composer__input--field">
            {!text && (
              <p className="as-composer__placeholder" aria-hidden="true">
                {hint} <span className="as-keycap as-keycap--sm">{info.hotkey}</span> {t("compose.hint2")}
              </p>
            )}
            <textarea
              ref={field}
              className="as-composer__field"
              rows={1}
              value={text}
              aria-label={`${hint} ${info.hotkey} ${t("compose.hint2")}`}
              onChange={(e) => {
                setText(e.target.value);
                msgId.current = null;
                if (err) setErr("");
              }}
              onKeyDown={(e) => {
                if (sendsOnEnter({ key: e.key, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing, altKey: e.altKey })) {
                  e.preventDefault();
                  void send();
                }
              }}
            />
          </div>
          {err && <p className="as-composer__err">{err}</p>}
          <div className="as-composer__bar">
            <button className="as-cbtn" title={t("compose.attach")} aria-label={t("compose.attach")} onClick={() => file.current?.click()}>
              <PlusSmall />
            </button>
            <input
              ref={file}
              type="file"
              accept="image/png,image/jpeg"
              hidden
              onChange={(e) => {
                void pick(e.target.files?.[0]);
                e.target.value = "";
              }}
            />
            {team && <PermissionPill value={team.permission} set={set} />}
            <span className="as-composer__spacer" />
            {team && <ModelPill team={team} set={set} />}
            <button className="as-cbtn" title={t("compose.mic")} aria-label={t("compose.mic")} onClick={() => bridge().capsule.listen()}>
              <Mic />
            </button>
            <button className={`as-send${block ? "" : quiet ? " as-send--quiet" : " as-send--ready"}`} title={t("compose.send")} aria-label={t("compose.send")} disabled={!!block && block !== "needs-words"} onClick={() => void send()}>
              <SendArrow />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
