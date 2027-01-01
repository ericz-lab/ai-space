import { useEffect, useState } from "react";
import { getJson, sendJson } from "./api.ts";
import { useLang } from "./i18n.ts";

/** What is offered, in seconds. */
const LENGTHS = [90, 180, 300, 600, 1200, 1800, 2400];

/** How long one dictation may be, for every device of the Space (docs/speech.md#how-long-one-recording-may-be). Nothing while a Space does not know it. */
export function VoiceLength() {
  const { t } = useLang();
  const [seconds, setSeconds] = useState<number | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    getJson<{ seconds: number }>("/api/voice/length").then((d) => setSeconds(d.seconds), () => {});
  }, []);
  if (seconds === null) return null;
  const pick = (next: number) => {
    setSeconds(next);
    setErr("");
    sendJson("PUT", "/api/voice/length", { seconds: next }).catch((e: Error) => {
      setSeconds(seconds);
      setErr(e.message);
    });
  };
  return (
    <>
      <label className="setrow">
        {t("settings.voiceLength")}
        <select className="setselect" value={seconds} onChange={(e) => pick(Number(e.target.value))}>
          {[...new Set([...LENGTHS, seconds])].sort((a, b) => a - b).map((s) => <option key={s} value={s}>{t("settings.voiceLength.minutes", { n: Math.round(s / 6) / 10 })}</option>)}
        </select>
      </label>
      <p className="setnote" role={err ? "alert" : undefined}>{err || t("settings.voiceLengthHelp")}</p>
    </>
  );
}
