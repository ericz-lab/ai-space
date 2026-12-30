import { type ReactNode, useEffect, useRef } from "react";
import type { Key } from "./i18n.ts";
import { type HostGroup, hostKey, isSectionName, sectionNow } from "./settings-host.ts";
import { stored } from "./storage.ts";

// The settings dialog's sections: a list on the left, one section's cards on the right.
export type SettingsSection = "general" | "appearance" | "permissions" | "devices" | "models" | "gateway" | "automation" | "feedback" | "notifications" | "chatapps" | "memory" | "backups" | "usage" | "status" | "packages" | "account";

const ICONS: Record<SettingsSection, ReactNode> = {
  general: <><circle cx="8" cy="8" r="2.2" /><path d="M8 1.6V3.2M8 12.8V14.4M1.6 8H3.2M12.8 8H14.4M3.5 3.5L4.6 4.6M11.4 11.4L12.5 12.5M3.5 12.5L4.6 11.4M11.4 4.6L12.5 3.5" /></>,
  appearance: <><circle cx="8" cy="8" r="6.2" /><path d="M8 1.8V14.2" /><path d="M8 1.8A6.2 6.2 0 0 1 8 14.2Z" fill="currentColor" stroke="none" /></>,
  // A shield: what the agents may do here.
  permissions: <path d="M8 1.8L13.4 3.8V7.6C13.4 10.9 11.2 13.2 8 14.4C4.8 13.2 2.6 10.9 2.6 7.6V3.8Z" />,
  // A screen and a phone before it: the other devices that open this Space.
  devices: <><path d="M7.6 11.2H2.8C2.2 11.2 1.8 10.8 1.8 10.2V3.8C1.8 3.2 2.2 2.8 2.8 2.8H12C12.6 2.8 13 3.2 13 3.8V4.6" /><path d="M4.8 13.8H7.6" /><rect x="9.6" y="6.6" width="4.8" height="7.6" rx="1.1" /></>,
  models: <><ellipse cx="8" cy="3.8" rx="5.4" ry="2" /><path d="M2.6 3.8V8C2.6 9.1 5 10 8 10S13.4 9.1 13.4 8V3.8" /><path d="M2.6 8V12.2C2.6 13.3 5 14.2 8 14.2S13.4 13.3 13.4 12.2V8" /></>,
  // Several lines entering one box and leaving as one: the gateway between runtimes and providers.
  gateway: <><rect x="5.6" y="5.2" width="4.8" height="5.6" rx="1" /><path d="M1.8 4.4H5.6M1.8 8H5.6M1.8 11.6H5.6M10.4 8H14.2" /></>,
  automation: <><circle cx="8" cy="8" r="6.2" /><path d="M8 4.6V8L10.4 9.6" /></>,
  feedback: <><path d="M2.4 3.6C2.4 2.9 2.9 2.4 3.6 2.4H12.4C13.1 2.4 13.6 2.9 13.6 3.6V9.8C13.6 10.5 13.1 11 12.4 11H6.6L3.8 13.4V11H3.6C2.9 11 2.4 10.5 2.4 9.8Z" /><path d="M5.4 5.8H10.6M5.4 8H8.8" /></>,
  // A bell: what of each app reaches the inbox.
  notifications: <><path d="M4 11.2V7.2C4 5 5.8 3.2 8 3.2S12 5 12 7.2V11.2L13.2 12.4H2.8Z" /><path d="M6.6 14C6.9 14.5 7.4 14.8 8 14.8S9.1 14.5 9.4 14" /></>,
  // Two bubbles: people who write from another app.
  chatapps: <><path d="M2 3.4C2 2.8 2.4 2.4 3 2.4H9C9.6 2.4 10 2.8 10 3.4V7C10 7.6 9.6 8 9 8H5.6L3.4 9.8V8H3C2.4 8 2 7.6 2 7Z" /><path d="M12 5.8H13C13.6 5.8 14 6.2 14 6.8V10.6C14 11.2 13.6 11.6 13 11.6H12.6V13.6L10.2 11.6H7.6C7 11.6 6.6 11.2 6.6 10.6" /></>,
  // A notebook with a bookmark: what the agents keep between conversations.
  memory: <><path d="M3.6 2.4H12.4V13.6H3.6Z" /><path d="M5.8 2.4V13.6" /><path d="M8.6 2.4V6.4L9.8 5.4L11 6.4V2.4" /></>,
  // A drawer box: copies put away.
  backups: <><rect x="1.8" y="2.6" width="12.4" height="3.4" rx="0.8" /><path d="M2.8 6V12.4C2.8 13 3.2 13.4 3.8 13.4H12.2C12.8 13.4 13.2 13 13.2 12.4V6" /><path d="M6.4 8.8H9.6" /></>,
  usage: <><path d="M2.4 13.6H13.6" /><path d="M4.4 11V7.6" /><path d="M8 11V3.8" /><path d="M11.6 11V6" /></>,
  status: <path d="M1.8 8.4H4.6L6.4 4L9.4 12.4L11.2 8.4H14.2" />,
  packages: <><path d="M8 1.8L13.6 4.6V11.4L8 14.2L2.4 11.4V4.6Z" /><path d="M2.4 4.6L8 7.4L13.6 4.6" /><path d="M8 7.4V14.2" /></>,
  account: <><circle cx="8" cy="5.6" r="2.8" /><path d="M2.8 14C3.4 11.4 5.5 9.9 8 9.9S12.6 11.4 13.2 14" /></>,
};

export const SECTION_LABEL: Record<SettingsSection, Key> = {
  general: "settings.section.general",
  appearance: "settings.section.appearance",
  permissions: "perms.title",
  devices: "settings.section.devices",
  models: "settings.section.models",
  gateway: "settings.section.gateway",
  automation: "settings.section.automation",
  feedback: "settings.section.feedback",
  notifications: "settings.section.notifications",
  chatapps: "settings.section.chatapps",
  memory: "settings.section.memory",
  backups: "settings.section.backups",
  usage: "settings.section.usage",
  status: "settings.status",
  packages: "settings.section.packages",
  account: "auth.account",
};

export const SectionIcon = ({ name }: { name: SettingsSection }) => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {ICONS[name]}
  </svg>
);

const STORE = "settings-section";
/**
 * The section shown last, so reopening the settings lands where the person left it: a Space's
 * section or a host's (`client:voice`, settings-host.ts). What is stored is only a name; whether
 * it is still there is `shownSection`'s to decide, so a section that went away falls back sanely.
 */
export function savedSection(): string | null {
  const s = stored.get(STORE);
  return isSectionName(s) ? sectionNow(s) : null;
}
export function saveSection(s: string): void {
  stored.set(STORE, s);
}

/** The desktop client's own settings, a page of its window (docs/electron-desktop.md#a-space-with-the-new-shell): its link is taken by the client. */
const CLIENT_SETTINGS = "aispace://settings";
/** The page runs in the desktop client, which marks itself in the user agent (docs/electron-desktop.md). */
export const inDesktopClient = () => typeof navigator !== "undefined" && /\bAISpaceDesktop\//.test(navigator.userAgent ?? "");
const clientIcon = <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="2" y="2.8" width="12" height="8.4" rx="1.6" /><path d="M8 11.2V13.6M5.4 13.6H10.6" /></svg>;

export const hostIcon = (icon?: string) => (icon ? <span className="setnav-icon" aria-hidden="true" style={{ WebkitMaskImage: `url("${icon}")`, maskImage: `url("${icon}")` }} /> : <span className="setnav-icon blank" aria-hidden="true" />);

/**
 * The navigation: the Space's own sections, an inline group's items right after them, then each group a host adds (settings-host.ts) under
 * its title, its items with the host's icons (drawn in the text's colour), and the host's note.
 * In a desktop client that names no sections of its own to the shell (an older one), a row leads to its settings instead.
 * With host groups the Space's sections get a title of their own too, so the two are told apart.
 */
export function SettingsNav({ sections, current, onPick, t, groups = [] }: { sections: SettingsSection[]; current: string; onPick: (s: string) => void; t: (k: Key) => string; groups?: HostGroup[] }) {
  const item = (key: string, icon: ReactNode, label: string) => (
    <button key={key} className={key === current ? "on" : ""} aria-current={key === current ? "page" : undefined} data-section={key} onClick={() => onPick(key)}>
      {icon}
      <span>{label}</span>
    </button>
  );
  const headed = groups.filter((g) => !g.inline);
  // A section opened from elsewhere may be further down the list than it shows.
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    nav.current?.querySelector("[aria-current]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [current, groups.length]);
  return (
    <nav ref={nav} className={`setnav${headed.length ? " grouped" : ""}`} aria-label={t("settings.title")}>
      {headed.length > 0 && sections.length > 0 && <h4 className="setnav-group">{t("settings.group.space")}</h4>}
      {sections.map((s) => item(s, <SectionIcon name={s} />, t(SECTION_LABEL[s])))}
      {groups.filter((g) => g.inline).flatMap((g) => g.items.map((i) => item(hostKey(g.id, i.id), hostIcon(i.icon), i.title)))}
      {headed.map((g) => (
        <div key={g.id} className="setnav-host" role="group" aria-label={g.title}>
          <h4 className="setnav-group">{g.title}</h4>
          {g.items.map((i) => item(hostKey(g.id, i.id), hostIcon(i.icon), i.title))}
          {g.note && <p className="setnav-note">{g.note}</p>}
        </div>
      ))}
      {groups.length === 0 && inDesktopClient() && (
        <div className="setnav-host">
          <button data-section="desktop-client" onClick={() => location.assign(CLIENT_SETTINGS)}>
            {clientIcon}
            <span>{t("settings.desktopClient")}</span>
          </button>
        </div>
      )}
    </nav>
  );
}
