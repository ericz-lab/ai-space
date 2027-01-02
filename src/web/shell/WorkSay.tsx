/** A box for one sentence, typed or spoken (docs/develop.md#voice): what is heard lands in it, and is sent by the person's press. */
import { useEffect, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { beginDictation } from "../develop/composer/begin.ts";
import { type Trouble, dictationAt, useDictation } from "../develop/composer/dictation.ts";
import { SpokenLayer, SpokenNote, struckAt } from "../develop/composer/SpokenMarks.tsx";
import VoiceButton from "../develop/composer/VoiceButton.tsx";
import { useGrow } from "../grow.ts";
import { useLang } from "../i18n.ts";
import { correctNamed, type Doc, shown, toggle, toShown, typedShown } from "../spoken-edits.ts";

export default function WorkSay({ box, label, send, disabled, onSend, onText }: {
  /** What the dictation belongs to. */
  box: string;
  label: string;
  disabled: boolean;
  /** The word on its button; without one the words go with something else (`onText`). */
  send?: string;
  onSend?: (text: string) => void;
  onText?: (text: string) => void;
}) {
  const { t, lang } = useLang();
  const id = useId();
  const [doc, setDoc] = useState<Doc>({ text: "", marks: [] });
  const field = useRef<HTMLTextAreaElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  useGrow(field, shown(doc));
  const [trouble, setTrouble] = useState("");
  const heard = useDictation(box);
  const put = (next: Doc) => {
    setDoc(next);
    onText?.(next.text);
  };
  /** A correction is taken back, or made after all. */
  const review = (next: Doc) => {
    put(next);
    dictationAt(box)?.edit(next.text, next.text.length, next.marks);
  };
  const latest = useRef({ put, doc });
  latest.current = { put, doc };
  const tell = (x: Trouble) => "error" in x && setTrouble(t("develop.voiceFailed", { error: x.error }));
  // The microphone goes off with the box.
  useEffect(() => () => dictationAt(box)?.drop(), [box]);
  const press = () => {
    const going = dictationAt(box);
    if (going) return going.stop();
    setTrouble("");
    const begun = beginDictation(box, doc.text, lang);
    begun.attach({ write: (text, marks) => latest.current.put({ text, marks }), send: () => {}, tell, mend: (said) => latest.current.put(correctNamed(latest.current.doc, said)) });
    begun.start();
  };
  const words = doc.text.trim();
  return (
    <div className="wk-say">
      <label htmlFor={id}>{label}</label>
      <div className="wk-say-box">
        <textarea
          id={id}
          ref={field}
          className="field"
          rows={2}
          maxLength={4000}
          value={shown(doc)}
          disabled={disabled}
          onChange={(e) => {
            const el = e.target;
            const { doc: next, caret } = typedShown(doc, el.value, el.selectionStart);
            const other = shown(next) !== el.value;
            flushSync(() => put(next));
            if (other) el.setSelectionRange(toShown(next, caret), toShown(next, caret));
            dictationAt(box)?.edit(next.text, caret, next.marks);
          }}
          onClick={(e) => {
            const struck = struckAt(layer.current, e.clientX, e.clientY);
            if (struck !== null) review(toggle(doc, struck));
          }}
          onCompositionStart={() => dictationAt(box)?.compose(true)}
          onCompositionEnd={() => dictationAt(box)?.compose(false)}
        />
        <SpokenLayer box={field} layer={layer} doc={doc} />
        <VoiceButton state={heard?.state ?? "idle"} onPress={press} disabled={disabled} />
      </div>
      <SpokenNote doc={doc} onDoc={review} />
      {trouble && <small className="form-err" role="alert">{trouble}</small>}
      {send && words && (
        <button type="button" className="btn2 wk-say-send" disabled={disabled || heard !== null} onClick={() => onSend?.(words)}>
          {send}
        </button>
      )}
    </div>
  );
}
