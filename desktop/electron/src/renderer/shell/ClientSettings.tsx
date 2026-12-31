/**
 * The client's own settings (docs/electron-desktop.md#settings), a section each
 * (src/shared/client-settings.ts), drawn in the panel's Settings rows and switches
 * (src/web/styles.css), wherever they are shown:
 *
 * - on a Space with the new shell, sections of its Settings page, each a page of its own in a view
 *   over that page (src/renderer/settings/);
 * - on an older Space, one item of the panel's Settings page, "Desktop Client": one page of headed
 *   cards with chips that jump to each (`ClientPage`, src/renderer/panel/settings-host.tsx); the desk
 *   pet's own rows are under the pet row of the Space's General there (`DeskPetRows`);
 * - with no Space to host them, the window's own Settings page (`/settings/<id>`, `ClientSettingsPage`).
 *
 * What a Space's page already has (language, appearance, voice language) is the Space's control
 * beside it, and a row of the client's only on the window's own page (`alone`).
 *
 * A feature adds its section with one entry in `SECTIONS` and its id in `CLIENT_SECTIONS`.
 */
import { type ReactElement, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SectionIcon, SettingsNav } from "../../../../../src/web/SettingsNav.tsx";
import type { HostGroup } from "../../../../../src/web/settings-host.ts";
import { CLIENT_GROUP, CLIENT_ITEM, CLIENT_SECTIONS, clientKey, type ClientSection, clientSectionOfKey, hasSection } from "../../shared/client-settings.ts";
import type { SectionItem } from "../../shared/settings-view.ts";
import type { Key } from "../../shared/i18n.ts";
import type { Appearance, UiLanguage } from "../../shared/settings.ts";
import type { Connection } from "../../shared/state.ts";
import { AloneContext, space, useAlone, useShell, type Words } from "./bridge.ts";
import { DownloadsIcon, DownloadsPrefs } from "./Downloads.tsx";
import { IconSpaces } from "./icons.tsx";
import { LocalSpaceIcon, LocalSpacePrefs } from "./LocalSpacePrefs.tsx";
import { NotificationsIcon, NotificationsPrefs } from "./NotificationsPrefs.tsx";
import type { PetPrefsView } from "../../shared/desk-pet.ts";
import { DeskPetPrefs, FloatingBallPrefs, IconBall, IconPet } from "./OrnamentPrefs.tsx";
import { QuickChatIcon, QuickChatPrefs } from "./QuickChatPrefs.tsx";
import { QuickOrderIcon, QuickOrderPrefs } from "./QuickOrderPrefs.tsx";
import { UpdatePrefs } from "./UpdatePrefs.tsx";
import { IconVoice, VoicePrefs } from "./Voice.tsx";
import { LiveDeskIcon, LiveDeskPrefs } from "./LiveDeskPrefs.tsx";
import { RemoteForm } from "./Welcome.tsx";
import "./client-settings.css";

export type ClientSectionEntry = { id: ClientSection; label: Key; icon: ReactElement; render: () => ReactNode; alone?: boolean };

/** The sections, in the order of `CLIENT_SECTIONS`; `alone` ones are not on an older Space's page, which has their rows elsewhere. */
export const SECTIONS: ClientSectionEntry[] = [
  { id: "connections", label: "connectionsSection", icon: <IconSpaces />, render: () => <Connections /> },
  { id: "local-space", label: "localSpaceSection", icon: <LocalSpaceIcon />, render: () => <LocalSpacePrefs /> },
  { id: "quick-chat", label: "quickChatSection", icon: <QuickChatIcon />, render: () => <QuickChatPrefs /> },
  { id: "quick-order", label: "quickOrder", icon: <QuickOrderIcon />, render: () => <QuickOrderPrefs /> },
  { id: "voice", label: "voiceSection", icon: <IconVoice />, render: () => <VoicePrefs /> },
  { id: "live-desk", label: "liveDesk", icon: <LiveDeskIcon />, render: () => <LiveDeskPrefs /> },
  { id: "floating-ball", label: "floatingBall", icon: <IconBall />, render: () => <FloatingBallPrefs /> },
  { id: "downloads", label: "downloadsSection", icon: <DownloadsIcon />, render: () => <DownloadsPrefs /> },
  { id: "notifications", label: "notificationsSection", icon: <NotificationsIcon />, render: () => <NotificationsPrefs /> },
  { id: "general", label: "generalSection", icon: <SectionIcon name="general" />, render: () => <General /> },
  { id: "desk-pet", label: "deskPet", icon: <IconPet />, render: () => <DeskPetPrefs />, alone: true },
];
if (SECTIONS.map((x) => x.id).join() !== CLIENT_SECTIONS.join()) throw new Error("client settings: SECTIONS and CLIENT_SECTIONS differ");

/** An icon as a picture a Space's navigation draws in its text's colour (a `data:` SVG). */
function iconUri(icon: ReactElement): string {
  // Rendered to markup, not into the page: the panel asks for the group while it renders itself.
  let markup = renderToStaticMarkup(icon);
  if (!markup.includes("xmlns=")) markup = markup.replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"');
  // A mask takes the shape only: the strokes are drawn in black, whatever colour they asked for.
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup.replace(/currentColor/g, "#000"))}`;
}
let uris: string[] | undefined;

/** Every section with its name and icon: the new shell's menu lists them (src/main/settings-view.ts), and the window's own page. */
export function clientItems(w: Words, phone = false): SectionItem[] {
  uris ??= SECTIONS.map((x) => iconUri(x.icon));
  return SECTIONS.map((x, i) => ({ id: x.id, title: w.t(x.label), icon: uris![i]! })).filter((x) => hasSection(x.id, phone));
}

/** The one item an older Space's Settings page lists, at the end of the Space's own (src/web/settings-host.ts `HostGroup`). */
export function clientGroup(w: Words): HostGroup {
  const icon = iconUri(
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round">
      <rect x="1.8" y="2.6" width="12.4" height="8.4" rx="1.4" />
      <path d="M5.6 13.6H10.4M8 11V13.6" />
    </svg>,
  );
  return { id: CLIENT_GROUP, title: w.t("clientSettingsGroup"), inline: true, items: [{ id: CLIENT_ITEM, title: w.t("clientSettingsGroup"), icon }] };
}

/** The client's name and version, once: under the last of its general rows. */
function Version() {
  const { s, w } = useShell();
  return (
    <p className="setnote dk-version">
      {s.brand} · {w.t("version", { v: s.version })}
    </p>
  );
}

/** One section as a page of its own: over the new shell's Settings, and in the window's own page. */
export function ClientSectionPage({ entry }: { entry: ClientSectionEntry }) {
  const { w } = useShell();
  return (
    <>
      <h3 className="setpage-title">{w.t(entry.label)}</h3>
      <div className="sethost">
        <div data-client-section={entry.id}>
          {entry.render()}
          {entry.id === "general" && <Version />}
        </div>
      </div>
    </>
  );
}

/**
 * The Desktop Client page in an older Space's Settings: a lead, chips that jump to each card, the
 * cards under their headings. `focus` is scrolled to (a deep link: `client:voice`).
 */
export function ClientPage({ focus }: { focus?: ClientSection | null }) {
  const { w } = useShell();
  const root = useRef<HTMLDivElement>(null);
  const shown = SECTIONS.filter((x) => !x.alone);
  useEffect(() => {
    const el = focus ? root.current?.querySelector<HTMLElement>(`[data-client-section="${focus}"]`) : null;
    if (el) el.scrollIntoView({ block: "start" });
    else if (root.current?.closest(".setbody")) root.current.closest(".setbody")!.scrollTop = 0;
  }, [focus]);
  const jump = (id: ClientSection) => root.current?.querySelector<HTMLElement>(`[data-client-section="${id}"]`)?.scrollIntoView({ block: "start", behavior: "smooth" });
  return (
    <div className="dk-client" ref={root} data-client-page="">
      <p className="setnote dk-lead">{w.t("clientSettingsNote")}</p>
      <nav className="dk-jump" aria-label={w.t("clientSettingsJump")}>
        {shown.map((x) => (
          <button key={x.id} className="dk-chip" data-jump={x.id} onClick={() => jump(x.id)}>
            {w.t(x.label)}
          </button>
        ))}
      </nav>
      {shown.map((x) => (
        <section key={x.id} className="dk-part" data-client-section={x.id} aria-label={w.t(x.label)}>
          <h4 className="dk-part-title">
            <span className="dk-part-icon" aria-hidden="true">{x.icon}</span>
            {w.t(x.label)}
          </h4>
          {x.render()}
        </section>
      ))}
      <Version />
    </div>
  );
}

/** The desk pet's rows under the pet row of the Space's General (a slot of its card): on the desktop or not, its size. */
export function DeskPetRows() {
  const { s, w } = useShell();
  const v = s.features.deskPet as PetPrefsView | undefined;
  if (!v) return null;
  const can = v.support === "full" || v.support === "xwayland";
  const onDesktop = v.place === "desktop" && can;
  const set = (patch: Record<string, string>) => void space.invoke("deskPet.set", patch);
  return (
    <>
      <label className="setrow" data-client-rows="desk-pet">
        {w.t("deskPetShowDesktop")}
        <input type="checkbox" role="switch" disabled={!can} checked={onDesktop} onChange={() => set({ place: onDesktop ? "window" : "desktop" })} />
      </label>
      <p className="setnote">{can ? w.t("deskPetShowDesktopBody") : w.t(v.support === "wayland" ? "petWayland" : "deskPetNoDisplay")}</p>
      {onDesktop && (
        <label className="setrow">
          {w.t("deskPetSize")}
          <select className="setselect" value={v.size} onChange={(e) => set({ size: e.target.value })}>
            <option value="small">{w.t("petSmall")}</option>
            <option value="medium">{w.t("petMedium")}</option>
            <option value="large">{w.t("petLarge")}</option>
          </select>
        </label>
      )}
    </>
  );
}

/**
 * The window's own Settings page, for when no Space can show its own (none saved, signed out, out of
 * reach) or has no place for the client's (an older Server): the shell's Settings with the client's
 * sections alone. The section named by the route, else the one shown last.
 */
export function ClientSettingsPage({ section }: { section: ClientSection | null }) {
  const { s, w } = useShell();
  const entry = SECTIONS.find((x) => x.id === (section ?? s.settings.preferencesSection) && hasSection(x.id, s.phone)) ?? SECTIONS[0]!;
  const beside = s.selected && s.fronts[s.selected] === "shell" && s.status[s.selected]?.kind === "ready";
  const group = useMemo(() => ({ id: CLIENT_GROUP, title: w.t(s.phone ? "clientSettingsPhone" : "clientSettingsGroup"), note: w.t(beside ? "clientSettingsBeside" : "clientSettingsAlone"), items: clientItems(w, s.phone) }), [w, beside, s.phone]);
  return (
    <AloneContext.Provider value={true}>
      <div className="sh dk-settings" role="region" aria-label={w.p("settings.title")}>
        <div className="sh-tool settings">
          <div className="setlayout">
            <SettingsNav sections={[]} current={clientKey(entry.id)} onPick={(key) => void space.invoke("nav.go", `/settings/${clientSectionOfKey(key) ?? ""}`)} t={w.p} groups={[group]} />
            <div className="setbody" key={entry.id}>
              <ClientSectionPage entry={entry} />
            </div>
          </div>
        </div>
      </div>
    </AloneContext.Provider>
  );
}

function General() {
  const { s, w } = useShell();
  const alone = useAlone();
  const set = (patch: Parameters<typeof space.invoke<"settings.set">>[1]) => void space.invoke("settings.set", patch);
  const mac = s.platform === "darwin";
  return (
    <>
      <div className="setcard">
        <label className="setrow">
          {w.t(s.phone ? "keepRunning" : mac ? "menuBarIcon" : "trayIcon")}
          <input type="checkbox" role="switch" checked={s.settings.menuBar} onChange={() => set({ menuBar: !s.settings.menuBar })} />
        </label>
        <p className="setnote">{w.t(s.phone ? "keepRunningBody" : "menuBarIconBody")}</p>
        <label className="setrow">
          {w.t("startAtLogin")}
          <input type="checkbox" role="switch" checked={s.settings.launchAtLogin} onChange={() => set({ launchAtLogin: !s.settings.launchAtLogin })} />
        </label>
        <p className="setnote">
          {w.t(s.phone ? "startAtLoginPhone" : "startAtLoginBody")}
          {s.loginDry ? ` ${w.t("startAtLoginDev")}` : ""}
        </p>
      </div>
      {/* Next to a Space's Settings these are its General › Language and its Appearance, which the client follows. */}
      {alone && (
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
      )}
      <UpdatePrefs />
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
  return (
    <div className="overlay dk-overlay" onClick={onClose} onKeyDown={(e) => e.key === "Escape" && onClose()}>
      <div className="modal" role="alertdialog" aria-label={w.t("removeSpaceTitle", { name: conn.name })} onClick={(e) => e.stopPropagation()}>
        <h3>{w.t("removeSpaceTitle", { name: conn.name })}</h3>
        <p className="dk-card-body">{w.t(conn.paired ? "removePairedBody" : "removeSpaceBody")}</p>
        <div className="actions">
          <button className="btn2" autoFocus onClick={onClose}>
            {w.p("common.cancel")}
          </button>
          <button
            className="btn2 danger"
            onClick={() => {
              void space.invoke("connections.remove", conn.id).then(onClose);
            }}
          >
            {w.t("removeConfirm")}
          </button>
        </div>
      </div>
    </div>
  );
}
