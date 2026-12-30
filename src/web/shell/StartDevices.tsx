import { useEffect, useState } from "react";
import { getJson, sendJson } from "../api.ts";
import { Glyph } from "../Glyph.tsx";
import { useLang } from "../i18n.ts";
import { useShell } from "./context.ts";
import { readOfferOver, writeOfferOver } from "./start-rules.ts";

/**
 * Under a new Space's start, once it has had a conversation: that the Space opens on other devices too
 * (docs/remote.md#a-new-space). The Space keeps whether it was answered, so no other browser says it again.
 */
export default function StartDevices() {
  const { t } = useLang();
  const shell = useShell();
  const [offered, setOffered] = useState(false);
  useEffect(() => {
    if (readOfferOver()) return;
    let gone = false;
    getJson<{ offer?: true }>("/api/remote").then((r) => {
      if (!r.offer) writeOfferOver();
      if (!gone) setOffered(r.offer === true);
    }, () => {});
    return () => void (gone = true);
  }, []);
  if (!offered) return null;
  const end = () => {
    setOffered(false);
    // Not heard by the Space, it is said once more on another page.
    sendJson("PUT", "/api/remote", { offer: false }).then(() => writeOfferOver(), () => {});
  };
  return (
    <section className="tk-devices" aria-label={t("talk.devices")}>
      <div><strong>{t("talk.devices")}</strong><small>{t("talk.devices.says")}</small></div>
      <button type="button" className="tk-pill" onClick={() => (end(), shell.go({ at: "settings", section: "devices" }))}>{t("settings.section.devices")}</button>
      <button type="button" className="tk-icon" aria-label={t("talk.devices.no")} title={t("talk.devices.no")} onClick={end}><Glyph name="close" size={12} weight={1.6} /></button>
    </section>
  );
}
