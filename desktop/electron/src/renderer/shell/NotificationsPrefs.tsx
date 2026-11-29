/**
 * Preferences › Notifications (src/main/features/notifications.ts): new inbox threads as system
 * notifications, on or off, and where the unread count shows.
 */
import { parseNotifySettings } from "../../shared/notifications.ts";
import { space, useShell } from "./bridge.ts";

export const NotificationsIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M4 11.2V7.2C4 5 5.8 3.2 8 3.2S12 5 12 7.2V11.2L13.2 12.4H2.8Z" />
    <path d="M6.6 14C6.9 14.5 7.4 14.8 8 14.8S9.1 14.5 9.4 14" />
    <path d="M8 1.6V3.2" />
  </svg>
);

export function NotificationsPrefs() {
  const { s, w } = useShell();
  const on = parseNotifySettings(s.settings.features.notifications).enabled;
  const where = s.platform === "darwin" ? w.t("notificationsDock") : s.platform === "win32" ? w.t("notificationsTaskbar") : w.t("notificationsLauncher");
  return (
    <div className="setcard">
      <label className="setrow">
        {w.t("notifications")}
        <input type="checkbox" role="switch" checked={on} onChange={() => void space.invoke("notifications.set", !on)} />
      </label>
      <p className="setnote">{w.t("notificationsBody")}</p>
      <p className="setnote">{w.t("notificationsBadge", { where, tray: s.platform === "darwin" ? w.t("notificationsMenuBar") : w.t("notificationsTray") })}</p>
    </div>
  );
}
