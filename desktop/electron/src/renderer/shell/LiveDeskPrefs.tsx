/**
 * Settings › Live Desk (src/main/features/livedesk.ts): the global shortcut that starts it (and,
 * while it runs, interrupts; twice ends), with what happened to it (another app holds it; a Wayland
 * desktop gives none), the switch that lets screen recordings show the overlay (`recordable`, on
 * for the run when `--livedesk-recordable` forced it), and a button that starts or ends it, in the
 * panel's Settings rows, as Quick Order's section.
 */
import { LIVEDESK_SHORTCUTS, type LiveDeskShortcutId, liveDeskShortcutText, type LiveDeskState, parseLiveDeskSettings } from "../../shared/livedesk.ts";
import { space, useShell } from "./bridge.ts";

export const LiveDeskIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="1.8" y="2.6" width="12.4" height="8.4" rx="1.4" />
    <path d="M5.6 13.6H10.4M8 11V13.6" />
    <path d="M6.2 5.4v2.2M8 4.6v3.8M9.8 5.4v2.2" />
  </svg>
);

export function LiveDeskPrefs() {
  const { s, w } = useShell();
  const saved = parseLiveDeskSettings(s.settings.features.livedesk);
  const st = s.features.livedesk as LiveDeskState | undefined;
  const forced = !!st?.recordableForced;
  const recordable = st?.recordable ?? saved.recordable;
  return (
    <div className="setcard">
      <label className="setrow">
        {w.t("liveDeskShortcut")}
        <select className="setselect" value={saved.shortcut} onChange={(e) => void space.invoke("liveDesk.setShortcut", e.target.value as LiveDeskShortcutId)}>
          {LIVEDESK_SHORTCUTS.map((id) => (
            <option key={id} value={id}>
              {id === "off" ? w.t("liveDeskShortcutOff") : liveDeskShortcutText(id, s.platform)}
            </option>
          ))}
        </select>
      </label>
      {st?.taken && <p className="setnote" style={{ color: "var(--tone-warning, var(--danger))" }} role="status">{w.t("liveDeskTaken", { shortcut: liveDeskShortcutText(saved.shortcut, s.platform) })}</p>}
      {st?.wayland && <p className="setnote">{w.t("liveDeskUnsupported", { command: "ai-space" })}</p>}
      <p className="setnote">{w.t("liveDeskShortcutBody")}</p>
      <label className="setrow">
        {w.t("liveDeskRecordable")}
        <input type="checkbox" role="switch" disabled={forced} checked={recordable} onChange={() => void space.invoke("liveDesk.setRecordable", !saved.recordable)} />
      </label>
      {forced && <p className="setnote" role="status">{w.t("liveDeskRecordableForced")}</p>}
      <p className="setnote">{w.t("liveDeskRecordableBody")}</p>
      <button className="setrow setlink" onClick={() => void space.invoke("liveDesk.toggle")}>
        {w.t(st?.running ? "liveDeskStop" : "liveDeskStart")}
        <span aria-hidden="true">›</span>
      </button>
    </div>
  );
}
