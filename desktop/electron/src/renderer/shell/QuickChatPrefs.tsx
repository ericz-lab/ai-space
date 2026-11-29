/**
 * Preferences › Quick Chat (src/main/features/quick-chat.ts): the global shortcut, with what
 * happened to it (another app holds it; a Wayland desktop gives none), in the panel's Settings rows.
 */
import { SectionIcon } from "../../../../../src/web/SettingsNav.tsx";
import { parseQuickChatSettings, SHORTCUTS, type ShortcutId, shortcutText } from "../../shared/quick-chat.ts";
import type { QuickChatState } from "../../main/features/quick-chat.ts";
import { space, useShell } from "./bridge.ts";

export const QuickChatIcon = () => <SectionIcon name="feedback" />;

export function QuickChatPrefs() {
  const { s, w } = useShell();
  const saved = parseQuickChatSettings(s.settings.features["quick-chat"]);
  const st = s.features["quick-chat"] as QuickChatState | undefined;
  return (
    <>
      <div className="setcard">
        <label className="setrow">
          {w.t("quickChatShortcut")}
          <select className="setselect" value={saved.shortcut} onChange={(e) => void space.invoke("quickChat.setShortcut", e.target.value as ShortcutId)}>
            {SHORTCUTS.map((id) => (
              <option key={id} value={id}>
                {id === "off" ? w.t("quickChatShortcutOff") : shortcutText(id, s.platform)}
              </option>
            ))}
          </select>
        </label>
        {st?.taken && <p className="setnote" style={{ color: "var(--tone-warning, var(--danger))" }} role="status">{w.t("quickChatTaken", { shortcut: shortcutText(saved.shortcut, s.platform) })}</p>}
        {st?.wayland && <p className="setnote">{w.t("quickChatUnsupported", { command: "ai-space" })}</p>}
        <p className="setnote">{w.t("quickChatShortcutBody")}</p>
        <button className="setrow setlink" onClick={() => void space.invoke("quickChat.open")}>
          {w.t("quickChat")}
          <span aria-hidden="true">›</span>
        </button>
      </div>
      <p className="setnote dk-lead">{w.t("quickChatServices")}</p>
    </>
  );
}
