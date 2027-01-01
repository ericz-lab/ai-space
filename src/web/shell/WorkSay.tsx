/** A box for one sentence, typed or spoken (docs/develop.md#voice): what is heard lands in it, and is sent by the person's press. */
import { useEffect, useId, useRef, useState } from "react";
import { type Trouble, dictate, dictationAt, useDictation } from "../develop/composer/dictation.ts";
import VoiceButton from "../develop/composer/VoiceButton.tsx";
import { useGrow } from "../grow.ts";
import { useLang } from "../i18n.ts";
import { LiveVoice, loadVoiceLanguage, voiceLanguage } from "../voice.ts";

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
  const [text, setText] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  useGrow(field, text);
  const [trouble, setTrouble] = useState("");
  const heard = useDictation(box);
  const put = (next: string) => {
    setText(next);
    onText?.(next);
  };
  const latest = useRef(put);
  latest.current = put;
  const tell = (x: Trouble) => "error" in x && setTrouble(t("develop.voiceFailed", { error: x.error }));
  // The microphone goes off with the box.
  useEffect(() => () => dictationAt(box)?.drop(), [box]);
  const press = () => {
    const going = dictationAt(box);
    if (going) return going.stop();
    setTrouble("");
    const begun = dictate(box, text, (onHeard, onState, onError, onNote) => new LiveVoice("", onHeard, onState, onError, voiceLanguage(loadVoiceLanguage(), lang), undefined, onNote));
    begun.attach({ write: (said) => latest.current(said), send: () => {}, tell });
    begun.start();
  };
  const words = text.trim();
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
          value={text}
          disabled={disabled}
          onChange={(e) => {
            put(e.target.value);
            dictationAt(box)?.edit(e.target.value, e.target.selectionStart);
          }}
          onCompositionStart={() => dictationAt(box)?.compose(true)}
          onCompositionEnd={() => dictationAt(box)?.compose(false)}
        />
        <VoiceButton state={heard?.state ?? "idle"} onPress={press} disabled={disabled} />
      </div>
      {trouble && <small className="form-err" role="alert">{trouble}</small>}
      {send && words && (
        <button type="button" className="btn2 wk-say-send" disabled={disabled || heard !== null} onClick={() => onSend?.(words)}>
          {send}
        </button>
      )}
    </div>
  );
}
