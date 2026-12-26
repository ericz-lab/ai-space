/** The one message for a microphone that was refused (mic.ts), with the way to its switch. Mounted once, by main.tsx. */
import { useEffect, useRef } from "react";
import { Toast } from "./Controls.tsx";
import { type Key, useLang } from "./i18n.ts";
import { MIC_LINK, type MicSay, drawsMic, micSays, setMicTrouble, useClientMic, useMicTrouble } from "./mic.ts";
import { routeHash } from "./shell/route.ts";

/** Words with nothing to press go by themselves. */
const SAID_MS = 9000;
const ACT_KEY: Record<NonNullable<MicSay["act"]>, Key> = { open: "mic.openSystem", restart: "mic.restartNow", change: "mic.change" };

export default function MicNotice() {
  const { t } = useLang();
  const trouble = useMicTrouble();
  const mic = useClientMic();
  const last = useRef<{ trouble: typeof trouble; off: boolean }>({ trouble, off: false });
  if (last.current.trouble !== trouble) last.current = { trouble, off: false };
  if (mic && mic !== "ok") last.current.off = true;
  const say = trouble && micSays(trouble, mic, last.current.off);
  const act = say?.act;
  useEffect(drawsMic, []);
  useEffect(() => {
    if (!trouble || act) return;
    const timer = setTimeout(() => setMicTrouble(null), SAID_MS);
    return () => clearTimeout(timer);
  }, [trouble, act]);
  if (!trouble || !say) return null;
  const press = () => {
    if (act === "change") {
      setMicTrouble(null);
      location.hash = routeHash({ at: "settings", section: "permissions" });
    } else if (act) location.href = MIC_LINK[act];
  };
  return (
    <Toast className="mic-notice" onClose={() => setMicTrouble(null)} {...(act ? { action: { label: t(ACT_KEY[act]), onClick: press } } : {})}>
      {t(say.text, trouble.kind === "off" ? { app: trouble.app } : {})}
    </Toast>
  );
}
