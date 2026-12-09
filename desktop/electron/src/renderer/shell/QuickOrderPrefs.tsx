/**
 * Settings › Quick Order (src/main/features/quick-order.ts): the global shortcut that takes a
 * screenshot and opens the order box, with what happened to it (another app holds it; a Wayland
 * desktop gives none), in the panel's Settings rows, as Quick Chat's section.
 */
import { ORDER_SHORTCUTS, type OrderShortcutId, orderShortcutText, parseQuickOrderSettings } from "../../shared/quick-order.ts";
import type { QuickOrderState } from "../../main/features/quick-order.ts";
import { space, useShell } from "./bridge.ts";

export const QuickOrderIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M2.2 5.2h2.2l1.1-1.6h5l1.1 1.6h2.2v7.6H2.2z" />
    <circle cx="8" cy="8.9" r="2.3" />
  </svg>
);

export function QuickOrderPrefs() {
  const { s, w } = useShell();
  const saved = parseQuickOrderSettings(s.settings.features["quick-order"]);
  const st = s.features["quick-order"] as QuickOrderState | undefined;
  return (
    <div className="setcard">
      <label className="setrow">
        {w.t("quickOrderShortcut")}
        <select className="setselect" value={saved.shortcut} onChange={(e) => void space.invoke("quickOrder.setShortcut", e.target.value as OrderShortcutId)}>
          {ORDER_SHORTCUTS.map((id) => (
            <option key={id} value={id}>
              {id === "off" ? w.t("quickOrderShortcutOff") : orderShortcutText(id, s.platform)}
            </option>
          ))}
        </select>
      </label>
      {st?.taken && <p className="setnote" style={{ color: "var(--tone-warning, var(--danger))" }} role="status">{w.t("quickOrderTaken", { shortcut: orderShortcutText(saved.shortcut, s.platform) })}</p>}
      {st?.wayland && <p className="setnote">{w.t("quickOrderUnsupported", { command: "ai-space" })}</p>}
      <p className="setnote">{w.t("quickOrderShortcutBody")}</p>
      <button className="setrow setlink" onClick={() => void space.invoke("quickOrder.open")}>
        {w.t("quickOrderMenu")}
        <span aria-hidden="true">›</span>
      </button>
    </div>
  );
}
