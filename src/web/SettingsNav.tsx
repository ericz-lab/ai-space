import type { ReactNode } from "react";
import type { Key } from "./i18n.ts";
import { type HostGroup, hostKey, isSectionName } from "./settings-host.ts";
import { stored } from "./storage.ts";

// The settings dialog's sections: a list on the left, one section's cards on the right.
export type SettingsSection = "general" | "appearance" | "models" | "gateway" | "automation" | "feedback" | "notifications" | "memory" | "usage" | "status" | "packages" | "account" | "permissions";

const ICONS: Record<SettingsSection, ReactNode> = {
  general: <><circle cx="8" cy="8" r="2.2" /><path d="M8 1.6V3.2M8 12.8V14.4M1.6 8H3.2M12.8 8H14.4M3.5 3.5L4.6 4.6M11.4 11.4L12.5 12.5M3.5 12.5L4.6 11.4M11.4 4.6L12.5 3.5" /></>,
  appearance: <><circle cx="8" cy="8" r="6.2" /><path d="M8 1.8V14.2" /><path d="M8 1.8A6.2 6.2 0 0 1 8 14.2Z" fill="currentColor" stroke="none" /></>,
  models: <><ellipse cx="8" cy="3.8" rx="5.4" ry="2" /><path d="M2.6 3.8V8C2.6 9.1 5 10 8 10S13.4 9.1 13.4 8V3.8" /><path d="M2.6 8V12.2C2.6 13.3 5 14.2 8 14.2S13.4 13.3 13.4 12.2V8" /></>,
  // Several lines entering one box and leaving as one: the gateway between runtimes and providers.
  gateway: <><rect x="5.6" y="5.2" width="4.8" height="5.6" rx="1" /><path d="M1.8 4.4H5.6M1.8 8H5.6M1.8 11.6H5.6M10.4 8H14.2" /></>,
  automation: <><circle cx="8" cy="8" r="6.2" /><path d="M8 4.6V8L10.4 9.6" /></>,
  feedback: <><path d="M2.4 3.6C2.4 2.9 2.9 2.4 3.6 2.4H12.4C13.1 2.4 13.6 2.9 13.6 3.6V9.8C13.6 10.5 13.1 11 12.4 11H6.6L3.8 13.4V11H3.6C2.9 11 2.4 10.5 2.4 9.8Z" /><path d="M5.4 5.8H10.6M5.4 8H8.8" /></>,
  // A bell: what of each app reaches the inbox.
  notifications: <><path d="M4 11.2V7.2C4 5 5.8 3.2 8 3.2S12 5 12 7.2V11.2L13.2 12.4H2.8Z" /><path d="M6.6 14C6.9 14.5 7.4 14.8 8 14.8S9.1 14.5 9.4 14" /></>,
  // A notebook with a bookmark: what the agents keep between conversations.
  memory: <><path d="M3.6 2.4H12.4V13.6H3.6Z" /><path d="M5.8 2.4V13.6" /><path d="M8.6 2.4V6.4L9.8 5.4L11 6.4V2.4" /></>,
  usage: <><path d="M2.4 13.6H13.6" /><path d="M4.4 11V7.6" /><path d="M8 11V3.8" /><path d="M11.6 11V6" /></>,
  status: <path d="M1.8 8.4H4.6L6.4 4L9.4 12.4L11.2 8.4H14.2" />,
  packages: <><path d="M8 1.8L13.6 4.6V11.4L8 14.2L2.4 11.4V4.6Z" /><path d="M2.4 4.6L8 7.4L13.6 4.6" /><path d="M8 7.4V14.2" /></>,
  // A shield: what the agents may do on their own.
  permissions: <><path d="M8 1.8L13 3.6V7.4C13 10.8 10.8 13 8 14.2C5.2 13 3 10.8 3 7.4V3.6Z" /><path d="M5.8 7.8L7.4 9.4L10.4 6.2" /></>,
  account: <><circle cx="8" cy="5.6" r="2.8" /><path d="M2.8 14C3.4 11.4 5.5 9.9 8 9.9S12.6 11.4 13.2 14" /></>,
};

export const SECTION_LABEL: Record<SettingsSection, Key> = {
  general: "settings.section.general",
  appearance: "settings.section.appearance",
  models: "settings.section.models",
  gateway: "settings.section.gateway",
  automation: "settings.section.automation",
  feedback: "settings.section.feedback",
  notifications: "settings.section.notifications",
  memory: "settings.section.memory",
  usage: "settings.section.usage",
  status: "settings.status",
  packages: "settings.section.packages",
  account: "auth.account",
  permissions: "shell.permissions",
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
  return isSectionName(s) ? s : null;
}
export function saveSection(s: string): void {
  stored.set(STORE, s);
}

const hostIcon = (icon?: string) => (icon ? <span className="setnav-icon" aria-hidden="true" style={{ WebkitMaskImage: `url("${icon}")`, maskImage: `url("${icon}")` }} /> : <span className="setnav-icon blank" aria-hidden="true" />);

/**
 * The navigation: the Space's own sections, an inline group's items right after them, then each group a host adds (settings-host.ts) under
 * its title, its items with the host's icons (drawn in the text's colour), and the host's note.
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
  return (
    <nav className={`setnav${headed.length ? " grouped" : ""}`} aria-label={t("settings.title")}>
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
    </nav>
  );
}
