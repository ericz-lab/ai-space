import { useEffect, useState } from "react";
import { boolean, decodeValue, object, optional, string } from "../../../space/decode.ts";
import { useLang } from "../../i18n.ts";
import type { VoiceState } from "../../voice.ts";

/**
 * The composer's microphone (docs/develop.md#composer): live dictation through the Space's speech
 * service (`WS /api/speech/live`, docs/speech.md#live-protocol), with the panel's recorder
 * (`voice.ts`, the command box's). Shown only when the Space has a live speech provider configured
 * (`GET /api/speech`) and the browser can record; the words land after what is already typed
 * (`dictation.ts`, which outlives the box).
 */

let liveConfigured: Promise<boolean> | null = null;
/** Whether this Space can dictate, asked once per page load. */
function canDictate(): Promise<boolean> {
  liveConfigured ??= fetch("/api/speech")
    .then((r) => r.json())
    .then((j: unknown) => {
      const s = decodeValue(j, object({ configured: boolean, default: object({ live: optional(string), asr: optional(string) }) }), "GET /api/speech");
      // Live dictation defaults to the ASR provider when the file names none (docs/speech.md).
      return s.configured && !!(s.default.live || s.default.asr);
    })
    .catch(() => false);
  return liveConfigured;
}

const Turning = () => <circle cx="12" cy="12" r="7" fill="none" stroke="currentColor" strokeWidth="2" strokeDasharray="30 14" className="omni-spinner" />;
/** On Send, while it waits for the last words. */
export const Spinner = () => <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true"><Turning /></svg>;

export default function VoiceButton({ state, onPress, disabled }: { state: VoiceState; /** Begins to listen, or stops. */ onPress: () => void; disabled?: boolean }) {
  const { t } = useLang();
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (typeof AudioWorkletNode === "undefined" || !navigator.mediaDevices?.getUserMedia) return;
    let gone = false;
    void canDictate().then((ok) => !gone && ok && setShown(true));
    return () => {
      gone = true;
    };
  }, []);
  if (!shown) return null;
  const live = state === "recording" || state === "connecting";
  const label = t(live ? "develop.voiceStop" : "develop.voice");
  return (
    <button type="button" className={`chat-attach develop-mic ${state}`} title={label} aria-label={label} aria-pressed={live} disabled={disabled || state === "transcribing"} onClick={onPress}>
      <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
        {state === "transcribing" ? (
          <Turning />
        ) : live ? (
          <rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" />
        ) : (
          <g fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
            <rect x="9" y="3" width="6" height="12" rx="3" />
            <path d="M6 11v1a6 6 0 0 0 12 0v-1M12 18v3M9 21h6" />
          </g>
        )}
      </svg>
    </button>
  );
}
