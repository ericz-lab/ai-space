/**
 * The client's own settings (docs/electron-desktop.md#settings): the "Desktop Client" group of the
 * Settings page, under the Space's own sections (src/shared/client-settings.ts). Each section is
 * drawn in the panel's Settings cards, rows and switches (src/web/styles.css), wherever it is
 * shown:
 *
 * - in the Settings tab, the panel's own page, which hands the client an element for the section
 *   picked in its navigation (src/renderer/panel/settings-host.tsx, src/web/settings-host.ts);
 * - with no Space to host them, as the window's own Settings page (`/settings/<id>`,
 *   `ClientSettingsPage`), the same navigation with this group alone.
 *
 * A feature adds its section with one entry in `SECTIONS` and its id in `CLIENT_SECTIONS`.
 */
import { type ReactNode, useMemo, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SectionIcon, SettingsNav } from "../../../../../src/web/SettingsNav.tsx";
import type { HostGroup } from "../../../../../src/web/settings-host.ts";
import { CLIENT_GROUP, CLIENT_SECTIONS, type ClientSection, clientKey, clientSectionOfKey } from "../../shared/client-settings.ts";
import type { Key } from "../../shared/i18n.ts";
import type { Appearance, UiLanguage } from "../../shared/settings.ts";
import type { Connection } from "../../shared/state.ts";
import { space, useShell, type Words } from "./bridge.ts";
import { DownloadsIcon, DownloadsPrefs } from "./Downloads.tsx";
import { IconSpaces } from "./icons.tsx";
import { LocalSpaceIcon, LocalSpacePrefs } from "./LocalSpacePrefs.tsx";
import { NotificationsIcon, NotificationsPrefs } from "./NotificationsPrefs.tsx";
import { DeskPetPrefs, FloatingBallPrefs, IconBall, IconPet } from "./OrnamentPrefs.tsx";
import { QuickChatIcon, QuickChatPrefs } from "./QuickChatPrefs.tsx";
import { IconVoice, VoicePrefs } from "./Voice.tsx";
import { RemoteForm } from "./Welcome.tsx";
import "./client-settings.css";

export type ClientSectionEntry = { id: ClientSection; label: Key; icon: ReactNode; render: () => ReactNode };

/** The sections, in the order of `CLIENT_SECTIONS`. */
export const SECTIONS: ClientSectionEntry[] = [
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
if (SECTIONS.map((x) => x.id).join() !== CLIENT_SECTIONS.join()) throw new Error("client settings: SECTIONS and CLIENT_SECTIONS differ");

/** An icon as a picture the panel's navigation draws in its text's colour (a `data:` SVG). */
const icons = new Map<ClientSection, string>();
function iconUri(x: ClientSectionEntry): string {
  const known = icons.get(x.id);
  if (known) return known;
  // Rendered to markup, not into the page: the panel asks for the group while it renders itself.
  let markup = renderToStaticMarkup(<>{x.icon}</>);
  if (!markup.includes("xmlns=")) markup = markup.replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"');
  // A mask takes the shape only: the strokes are drawn in black, whatever colour they asked for.
  markup = markup.replace(/currentColor/g, "#000");
  const uri = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`;
  icons.set(x.id, uri);
  return uri;
}

/** The group as the Settings page's navigation lists it (src/web/settings-host.ts `HostGroup`). */
export function clientGroup(w: Words, note: "beside" | "alone" = "beside"): HostGroup {
  return {
    id: CLIENT_GROUP,
    title: w.t("clientSettingsGroup"),
    note: w.t(note === "beside" ? "clientSettingsNote" : "clientSettingsAlone"),
    items: SECTIONS.map((x) => ({ id: x.id, title: w.t(x.label), icon: iconUri(x) })),
  };
}

/** One section's body, as the page around it titles it; the client's name and version under it. */
export function ClientSectionBody({ id }: { id: ClientSection }) {
  const { s, w } = useShell();
  const x = SECTIONS.find((e) => e.id === id) ?? SECTIONS[0]!;
  return (
    <div className="dk-client" data-client-section={x.id}>
      {x.render()}
      <p className="setnote dk-version">
        {s.brand} · {w.t("version", { v: s.version })}
      </p>
    </div>
  );
}

/**
 * The window's own Settings page, for when no Space can show its Settings page (none saved, signed
 * out, out of reach): the panel's Settings layout in page mode with the client's group alone.
 */
export function ClientSettingsPage({ section }: { section: ClientSection }) {
  const { w } = useShell();
  const group = useMemo(() => clientGroup(w, "alone"), [w]);
  const pick = (key: string) => {
    const id = clientSectionOfKey(key);
    if (id) void space.invoke("nav.go", `/settings/${id}`);
  };
  const x = SECTIONS.find((e) => e.id === section) ?? SECTIONS[0]!;
  return (
    <div className="dk-settings-page">
      <div className="panel settings" role="region" aria-label={w.p("settings.title")}>
        <div className="panel-head">
          <b>{w.p("settings.title")}</b>
        </div>
        <div className="setlayout">
          <SettingsNav sections={[]} current={clientKey(x.id)} onPick={pick} t={w.p} groups={[group]} />
          <div className="setbody" key={x.id}>
            <h3 className="setpage-title">{w.t(x.label)}</h3>
            <div className="sethost">
              <ClientSectionBody id={x.id} />
            </div>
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
