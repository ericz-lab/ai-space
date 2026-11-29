/**
 * The client's Preferences, drawn as the panel's own Settings (src/web/App.tsx `.panel.settings`,
 * src/web/SettingsNav.tsx): a floating panel over the page, the sections on the left, the picked
 * one's rows in cards. General: the tray / menu bar icon, open at login, language, appearance.
 * Connections: the saved Spaces (default, edit, remove with or without their sign-in, add).
 * This Computer's Space: the Server here (src/renderer/shell/LocalSpacePrefs.tsx).
 */
import { useState } from "react";
import { SectionIcon } from "../../../../../src/web/SettingsNav.tsx";
import type { Key } from "../../shared/i18n.ts";
import type { Appearance, UiLanguage } from "../../shared/settings.ts";
import type { Connection } from "../../shared/state.ts";
import { space, useShell } from "./bridge.ts";
import { IconSpaces } from "./icons.tsx";
import { LocalSpaceIcon, LocalSpacePrefs } from "./LocalSpacePrefs.tsx";
import { DownloadsIcon, DownloadsPrefs } from "./Downloads.tsx";
import { NotificationsIcon, NotificationsPrefs } from "./NotificationsPrefs.tsx";
import { DeskPetPrefs, FloatingBallPrefs, IconBall, IconPet } from "./OrnamentPrefs.tsx";
import { QuickChatIcon, QuickChatPrefs } from "./QuickChatPrefs.tsx";
import { IconVoice, VoicePrefs } from "./Voice.tsx";
import { RemoteForm } from "./Welcome.tsx";

export type PreferencesSection = { id: string; label: Key; icon: React.ReactNode; render: () => React.ReactNode };

/** The sections, in order; a feature adds its own here (one entry). */
export const SECTIONS: PreferencesSection[] = [
  { id: "general", label: "generalSection", icon: <SectionIcon name="general" />, render: () => <General /> },
  { id: "connections", label: "connectionsSection", icon: <IconSpaces />, render: () => <Connections /> },
  { id: "local-space", label: "localSpaceSection", icon: <LocalSpaceIcon />, render: () => <LocalSpacePrefs /> },
  { id: "quick-chat", label: "quickChatSection", icon: <QuickChatIcon />, render: () => <QuickChatPrefs /> },
  { id: "notifications", label: "notificationsSection", icon: <NotificationsIcon />, render: () => <NotificationsPrefs /> },
  { id: "downloads", label: "downloadsSection", icon: <DownloadsIcon />, render: () => <DownloadsPrefs /> },
  { id: "voice", label: "voiceSection", icon: <IconVoice />, render: () => <VoicePrefs /> },
  { id: "floating-ball", label: "floatingBall", icon: <IconBall />, render: () => <FloatingBallPrefs /> },
  { id: "desk-pet", label: "deskPet", icon: <IconPet />, render: () => <DeskPetPrefs /> },
];

export function Preferences({ section }: { section: string }) {
  const { s, w } = useShell();
  const current = SECTIONS.find((x) => x.id === section) ?? SECTIONS[0]!;
  const close = () => void space.invoke("nav.go", s.connections.length ? "/" : "/welcome");
  const pick = (id: string) => {
    void space.invoke("settings.set", { preferencesSection: id });
    void space.invoke("nav.go", `/preferences/${id}`);
  };
  return (
    <div className="overlay top dk-overlay" onClick={close}>
      <div className="panel settings dk-prefs" role="dialog" aria-label={w.t("preferencesTitle")} onClick={(e) => e.stopPropagation()}>
        <div className="panel-head">
          <b>{w.t("preferencesTitle")}</b>
          <button className="set-close" title={w.p("common.close")} aria-label={w.p("common.close")} onClick={close}>
            ✕
          </button>
        </div>
        <div className="setlayout">
          <nav className="setnav" aria-label={w.t("preferencesTitle")}>
            {SECTIONS.map((x) => (
              <button key={x.id} className={x.id === current.id ? "on" : ""} aria-current={x.id === current.id ? "page" : undefined} onClick={() => pick(x.id)}>
                {x.icon}
                <span>{w.t(x.label)}</span>
              </button>
            ))}
          </nav>
          <div className="setbody" key={current.id}>
            <h3 className="setpage-title">{w.t(current.label)}</h3>
            {current.render()}
            <p className="setnote dk-version">
              {s.brand} · {w.t("version", { v: s.version })}
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}

function General() {
  const { s, w } = useShell();
  const set = (patch: Parameters<typeof space.invoke<"settings.set">>[1]) => void space.invoke("settings.set", patch);
  const mac = s.platform === "darwin";
  return (
    <>
      <div className="setcard">
        <label className="setrow">
          {w.t(mac ? "menuBarIcon" : "trayIcon")}
          <input type="checkbox" role="switch" checked={s.settings.menuBar} onChange={() => set({ menuBar: !s.settings.menuBar })} />
        </label>
        <p className="setnote">{w.t("menuBarIconBody")}</p>
        <label className="setrow">
          {w.t("startAtLogin")}
          <input type="checkbox" role="switch" checked={s.settings.launchAtLogin} onChange={() => set({ launchAtLogin: !s.settings.launchAtLogin })} />
        </label>
        <p className="setnote">
          {w.t("startAtLoginBody")}
          {s.loginDry ? ` ${w.t("startAtLoginDev")}` : ""}
        </p>
      </div>
      <div className="setcard">
        <label className="setrow">
          {w.t("language")}
          <select className="setselect" value={s.settings.language} onChange={(e) => set({ language: e.target.value as UiLanguage })}>
            <option value="system">{w.t("languageFollowSystem")}</option>
            <option value="en">English</option>
            <option value="zh">中文</option>
          </select>
        </label>
        <label className="setrow">
          {w.t("appearance")}
          <select className="setselect" value={s.settings.appearance} onChange={(e) => set({ appearance: e.target.value as Appearance })}>
            <option value="system">{w.t("appearanceSystem")}</option>
            <option value="light">{w.t("appearanceLight")}</option>
            <option value="dark">{w.t("appearanceDark")}</option>
          </select>
        </label>
      </div>
    </>
  );
}

function Connections() {
  const { s, w } = useShell();
  const [editing, setEditing] = useState<Connection | "new" | null>(null);
  const [removing, setRemoving] = useState<Connection | null>(null);
  if (editing)
    return (
      <RemoteForm
        {...(editing === "new" ? {} : { id: editing.id, initial: { name: editing.name, url: editing.url } })}
        onBack={() => setEditing(null)}
        onDone={() => setEditing(null)}
      />
    );
  return (
    <>
      <p className="setnote dk-lead">{w.t("connectionsBody")}</p>
      <div className="setcard">
        {s.connections.length === 0 && <p className="setnote">{w.t("noSpaces")}</p>}
        {s.connections.map((c) => (
          <div key={c.id} className="setrow dk-conn">
            <span className="dk-conn-text">
              <b>
                {c.name}
                {c.isDefault && <em className="dk-badge-soft">{w.t("defaultBadge")}</em>}
              </b>
              <small>{c.url}</small>
            </span>
            <span className="dk-conn-actions">
              {!c.isDefault && (
                <button className="btn2" onClick={() => void space.invoke("connections.setDefault", c.id)}>
                  {w.t("makeDefault")}
                </button>
              )}
              <button className="btn2" onClick={() => void space.invoke("space.signOut", c.id)} title={w.t("signOutDone", { name: c.name })}>
                {w.t("signOut")}
              </button>
              <button className="btn2" onClick={() => setEditing(c)}>
                {w.t("editSpace")}
              </button>
              <button className="btn2" onClick={() => setRemoving(c)}>
                {w.t("removeSpace")}
              </button>
            </span>
          </div>
        ))}
        <button className="setrow setlink" onClick={() => setEditing("new")}>
          {w.t("addSpace")}
          <span aria-hidden="true">›</span>
        </button>
      </div>
      {removing && <RemoveDialog conn={removing} onClose={() => setRemoving(null)} />}
    </>
  );
}

function RemoveDialog({ conn, onClose }: { conn: Connection; onClose: () => void }) {
  const { w } = useShell();
  const [signIn, setSignIn] = useState(true);
  return (
    <div className="overlay dk-overlay" onClick={onClose}>
      <div className="modal" role="alertdialog" aria-label={w.t("removeSpaceTitle", { name: conn.name })} onClick={(e) => e.stopPropagation()}>
        <h3>{w.t("removeSpaceTitle", { name: conn.name })}</h3>
        <p className="dk-card-body">{w.t("connectionsBody")}</p>
        <label className="setrow dk-check">
          {w.t("alsoRemoveSignIn")}
          <input type="checkbox" role="switch" checked={signIn} onChange={() => setSignIn(!signIn)} />
        </label>
        <div className="actions">
          <button className="btn2" onClick={onClose}>
            {w.p("common.cancel")}
          </button>
          <button
            className="btn2 danger"
            onClick={() => {
              void space.invoke("connections.remove", conn.id, signIn).then(onClose);
            }}
          >
            {w.t("removeConfirm")}
          </button>
        </div>
      </div>
    </div>
  );
}
