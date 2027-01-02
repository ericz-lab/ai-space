import { type ReactNode, useEffect, useRef, useState } from "react";
import MachineClis from "./MachineClis.tsx";
import GatewaySettings from "./GatewaySettings.tsx";
import ModelPreference from "./ModelPreference.tsx";
import { AccountSettings, loadAuth } from "./Auth.tsx";
import { CLASSIC, FRONT, PANEL_PATH, SHELL_PATH } from "./front.ts";
import { pageSection } from "./panel-link.ts";
import { HOST_EVENT, type HostGroup, type HostSlot, hostGroups, hostItem, hostSlots, shownSection, slotKey } from "./settings-host.ts";
import PetField from "./PetField.tsx";
import Tasks from "./Tasks.tsx";
import Usage from "./Usage.tsx";
import Activity from "./Activity.tsx";
import AppModels from "./AppModels.tsx";
import Events from "./Events.tsx";
import { BackRow } from "./Store.tsx";
import { Window } from "./Window.tsx";
import type { UsageKind } from "./api.ts";
import { LANGS, type Lang, saveLang, useLang } from "./i18n.ts";
import { VoiceCorrections, VoiceLength } from "./VoiceLength.tsx";
import { loadVoiceLanguage, saveVoiceLanguage, VOICE_LANGUAGES, type VoiceLanguageSetting } from "./voice.ts";
import OpsStatus from "./OpsStatus.tsx";
import SettingsStatus from "./SettingsStatus.tsx";
import { SECTION_LABEL, type SettingsSection, SettingsNav, saveSection, savedSection } from "./SettingsNav.tsx";
import Packages from "./Packages.tsx";
import FeedbackSettings from "./FeedbackSettings.tsx";
import BackupSettings from "./BackupSettings.tsx";
import MemorySettings from "./MemorySettings.tsx";
import NotifySettings from "./NotifySettings.tsx";
import MessengerSettings from "./MessengerSettings.tsx";
import DeviceSettings from "./DeviceSettings.tsx";
import Permissions from "./shell/Permissions.tsx";
import { useClientWindow } from "./shell/client-window.ts";
import { previewAppearance } from "./theme.ts";
import { hostDirect, saveDirectOpen, saveMeshOpen } from "./direct.ts";
import HookSettings from "./HookSettings.tsx";
import ThemeSettings from "./ThemeSettings.tsx";

// The Settings window (docs/panel.md#settings): the section list on the left, one section's cards
// on the right, and a section's sub-page (an app's models, the tasks, the events, usage) in place of
// them with a back row. The launcher (App.tsx) owns what the rows change; this file owns the window
// and which section and sub-page it shows.

/** `petBuiltin` is the chosen pet, a name in Pet.tsx `BUILTIN`. */
export type Prefs = { noPop?: boolean; noPet?: boolean; noWidget?: boolean; petBuiltin?: string };

/** How long the section before stays when the client has not drawn its own: longer than its first load. */
const CLIENT_LATE_MS = 1_500;

type SettingsPage = "appModels" | "tasks" | "events" | "hooks" | "usage" | "activity";

/**
 * A section a host draws (settings-host.ts): an empty element handed to the host while it is
 * shown, taken back when it goes. The panel puts nothing in it.
 */
function HostSection({ section, asked, className = "sethost" }: { section: string; asked?: string; className?: string }) {
  const el = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = window.__panelHost?.settings;
    const node = el.current;
    if (!host || !node) return;
    try {
      host.mount(node, section, asked && asked !== section ? asked : undefined);
    } catch { /* the host's own failure leaves the section empty */ }
    return () => {
      try {
        host.unmount(node);
      } catch { /* as above */ }
    };
  }, [section, asked]);
  return <div ref={el} className={className} data-section={section} />;
}

/** A host's rows in a place of a Space's own section (settings-host.ts `slots`), nothing when it fills none. */
const HostRows = ({ slot, slots }: { slot: HostSlot; slots: HostSlot[] }) => (slots.includes(slot) ? <HostSection key={slot} section={slotKey(slot)} className="sethost-rows" /> : null);

/**
 * Which section and sub-page Settings shows, kept by the launcher once for every place the window
 * is drawn (over the launcher, a browser's tab of its own, a host's page), so they all agree.
 * `open` is whether any of them is: an appearance draft is previewed only then, and the account
 * section is looked for each time they open. `pick` shows a section, as the navigation does.
 * `client` is the desktop client's own group, which the shell reads (shell/client-settings.ts).
 */
export function useSettings(open: boolean, client?: HostGroup) {
  // An appearance draft is previewed while the settings are open, whichever section is shown, and dropped when they close.
  useEffect(() => {
    if (!open) previewAppearance(null);
  }, [open]);
  // The account section exists only under built-in sign-in (docs/auth.md).
  const [hasAccount, setHasAccount] = useState(false);
  useEffect(() => {
    if (open) void loadAuth().then((s) => setHasAccount(s.mode === "builtin" && !!s.signedIn)).catch(() => {});
  }, [open]);
  const sections: SettingsSection[] = ["general", "appearance", "permissions", "devices", "models", "gateway", "automation", "feedback", "notifications", "chatapps", "memory", "backups", "usage", "status", "packages", ...(hasAccount ? ["account" as const] : [])];
  // What a host adds to the navigation (settings-host.ts; the desktop client's own sections), none in a browser.
  const [hosts, setHostSets] = useState(hostGroups);
  const hostSets = client ? [...hosts, client] : hosts;
  const [hostRows, setHostRows] = useState(hostSlots);
  useEffect(() => {
    const read = () => {
      setHostSets(hostGroups());
      setHostRows(hostSlots());
    };
    window.addEventListener(HOST_EVENT, read);
    read();
    return () => window.removeEventListener(HOST_EVENT, read);
  }, []);
  // The section asked for: the page's address (`?section=`, read once and dropped from it, so a
  // reload shows the section shown last), else the one shown last; shown as `shownSection` decides.
  const [picked, setPicked] = useState<string>(() => {
    const asked = pageSection(location.search);
    if (asked) {
      const q = new URLSearchParams(location.search);
      q.delete("section");
      history.replaceState(history.state, "", `${location.pathname}?${q.toString()}${location.hash}`);
    }
    return asked ?? savedSection() ?? "general";
  });
  const [page, setPageRaw] = useState<SettingsPage | null>(null);
  // The app whose model page Settings shows: the Models section lists the apps itself, and a click
  // opens that app's page as the section's sub-page, so back returns to the list.
  const [appModelsApp, setAppModelsApp] = useState<string | null>(null);
  // The app whose tasks Settings shows, one level under the tasks page: back returns to the list of apps.
  const [tasksApp, setTasksApp] = useState<string | null>(null);
  const setPage = (p: SettingsPage | null) => {
    setAppModelsApp(null);
    setTasksApp(null);
    setPageRaw(p);
  };
  const openAppModel = (app: string | null) => {
    setAppModelsApp(app);
    setPageRaw(app ? "appModels" : null);
  };
  const pick = (s: string) => {
    setPage(null);
    setPicked(s);
    saveSection(s);
  };
  return { sections, hostSets, hostRows, picked, page, setPage, appModelsApp, openAppModel, tasksApp, setTasksApp, pick };
}

export type SettingsState = ReturnType<typeof useSettings>;

/** The way to the other front end (front.ts): none in a host whose `/` is the old panel. */
const OTHER_FRONT = SHELL_PATH !== "/" ? null : FRONT === "shell" ? ({ href: CLASSIC, label: "settings.classicPanel" } as const) : PANEL_PATH === CLASSIC ? ({ href: SHELL_PATH, label: "settings.newPanel" } as const) : null;

/** The Settings window: over the launcher, the whole page in a browser's tab of its own, or a host's page (`open` while in front). */
export default function Settings(props: {
  state: SettingsState;
  open: boolean;
  onClose: () => void;
  /** `onLang` changes the language of the whole page; the root (main.tsx) owns the value. */
  onLang: (lang: Lang) => void;
  prefs: Prefs;
  /** The shell on a phone: nothing hovers there, and the desk pet has no room (shell/ShellPet.tsx). */
  phone?: boolean;
  onTogglePref: (k: "noPop" | "noPet" | "noWidget") => void;
  pet: string;
  onPet: (name: string) => void;
  hiddenWidgets: string[];
  onShowHiddenWidgets: () => void;
  directOpen: boolean;
  onDirectOpen: (on: boolean) => void;
  /** The host checks the direct origin itself (`__panelHost.direct`), so there is no switch; read from the page when unset. */
  directByHost?: boolean;
  meshOpen: boolean;
  onMeshOpen: (on: boolean) => void;
  /** The default model was saved: the agents' list is read again for their models. */
  onModelSaved: () => void;
  /** A package was installed or removed. */
  onPackagesChange: () => void;
  /** Opens a new conversation with an agent, the words in its box; the classic panel gives none. */
  onAsk?: (agent: string, text: string) => void;
  /** The shell's rows under Appearance (docs/interface.md), and how a theme set for the whole Space is changed there. */
  interface?: ReactNode;
  onSpaceTheme?: (theme: string | null) => void;
  /**
   * A section of the desktop client, which the client draws over this page (shell/ClientPlace.tsx): `draw` keeps its place, `shown`
   * is the section that is there by now. `awaited`: one was asked for that the client has yet to name.
   */
  client?: { draw: (item: string, title: string) => ReactNode; shown: string | null; awaited: boolean };
  /** An entry's title for the App usage page. */
  nameOf: (kind: UsageKind, key: string) => string;
}) {
  const { state: s, open, onClose, prefs, onTogglePref, ...p } = props;
  const { lang, t } = useLang();
  const onPhone = useClientWindow()?.phone || p.phone;
  const [voiceLanguage, setVoiceLanguage] = useState<VoiceLanguageSetting>(loadVoiceLanguage);
  const section = p.client?.awaited ? "" : shownSection(s.picked, s.sections, s.hostSets);
  const hostShown = hostItem(s.hostSets, section);
  const ownSection = (hostShown ? "general" : section) as SettingsSection;
  const pickLang = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const next = e.target.value as Lang;
    saveLang(next);
    p.onLang(next);
  };
  // A Settings page steps back to its section (an app's tasks to the task list first).
  const back = () => (s.page === "tasks" && s.tasksApp ? s.setTasksApp(null) : s.setPage(null));
  const placed = hostShown && p.client && open ? hostShown.item : null;
  const body = section === "" || placed ? null : (
        <div className="setbody" key={s.page ?? section}>
          {s.page ? <>
            <BackRow label={s.page === "tasks" && s.tasksApp ? t("tasks.title") : t(SECTION_LABEL[ownSection])} onBack={back} />
            {s.page === "usage" && <Usage />}
            {s.page === "activity" && <Activity nameOf={p.nameOf} />}
            {s.page === "appModels" && <AppModels selected={s.appModelsApp} onSelect={s.openAppModel} />}
            {s.page === "tasks" && <Tasks open embedded onClose={onClose} selected={s.tasksApp} onSelect={s.setTasksApp} />}
            {s.page === "events" && <Events />}
            {s.page === "hooks" && <><h3 className="setpage-title">{t("settings.hooks")}</h3><HookSettings /></>}
          </> : <>
          <h3 className="setpage-title">{hostShown ? hostShown.item.title : t(SECTION_LABEL[ownSection])}</h3>
          {hostShown && <HostSection key={section} section={section} asked={s.picked} />}
          {section === "general" && (
            <div className="setcard">
              {!onPhone && (
                <label className="setrow">
                  {t("settings.hover")}
                  <input type="checkbox" role="switch" checked={!prefs.noPop} onChange={() => onTogglePref("noPop")} />
                </label>
              )}
              {!p.phone && (
                <label className="setrow">
                  {t("settings.pet")}
                  <input type="checkbox" role="switch" checked={!prefs.noPet} onChange={() => onTogglePref("noPet")} />
                </label>
              )}
              {!p.phone && !prefs.noPet && <PetField pet={p.pet} onPet={p.onPet} />}
              <HostRows slot="general/pet" slots={s.hostRows} />
              <label className="setrow">
                {t("settings.widgets")}
                <input type="checkbox" role="switch" checked={!prefs.noWidget} onChange={() => onTogglePref("noWidget")} />
              </label>
              {p.hiddenWidgets.length > 0 && (
                <button className="setrow setlink" onClick={p.onShowHiddenWidgets}>
                  {t("settings.hiddenWidgets", { n: p.hiddenWidgets.length })}
                  <span>{t("settings.showAgain")}</span>
                </button>
              )}
              {!(p.directByHost ?? Boolean(hostDirect())) && (
                <>
                  <label className="setrow">
                    {t("settings.directOpen")}
                    <input type="checkbox" role="switch" checked={p.directOpen} onChange={() => { saveDirectOpen(!p.directOpen); p.onDirectOpen(!p.directOpen); }} />
                  </label>
                  <p className="setnote">{t("settings.directOpenHelp")}</p>
                </>
              )}
              <label className="setrow">
                {t("settings.meshOpen")}
                <input type="checkbox" role="switch" checked={p.meshOpen} onChange={() => { saveMeshOpen(!p.meshOpen); p.onMeshOpen(!p.meshOpen); }} />
              </label>
              <p className="setnote">{t("settings.meshOpenHelp")}</p>
              <label className="setrow">
                {t("settings.language")}
                <select className="setselect" value={lang} onChange={pickLang}>
                  {LANGS.map((l) => (
                    <option key={l.code} value={l.code}>
                      {l.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="setrow">
                {t("settings.voiceLanguage")}
                <select
                  className="setselect"
                  value={voiceLanguage}
                  onChange={(e) => {
                    const next = e.target.value as VoiceLanguageSetting;
                    saveVoiceLanguage(next);
                    setVoiceLanguage(next);
                  }}
                >
                  <option value="">{t("settings.voiceLanguage.same")}</option>
                  <option value="auto">{t("settings.voiceLanguage.auto")}</option>
                  {VOICE_LANGUAGES.map((l) => (
                    <option key={l.code} value={l.code}>
                      {l.label}
                    </option>
                  ))}
                </select>
              </label>
              <VoiceLength />
              <VoiceCorrections />
              {OTHER_FRONT && (
                <a className="setrow setlink" href={OTHER_FRONT.href}>
                  {t(OTHER_FRONT.label)}
                  <span aria-hidden="true">›</span>
                </a>
              )}
              <HostRows slot="general" slots={s.hostRows} />
            </div>
          )}
          {section === "appearance" && (
            <>
              <div className="setcard">
                <ThemeSettings {...(p.onSpaceTheme ? { onSpace: p.onSpaceTheme } : {})} />
              </div>
              {p.interface}
            </>
          )}
          {section === "permissions" && <Permissions />}
          {section === "devices" && <DeviceSettings />}
          {section === "models" && (
            <>
              <div className="setcard">
                <ModelPreference onSaved={p.onModelSaved} />
              </div>
              <MachineClis onGateway={() => s.pick("gateway")} />
              <AppModels selected={null} onSelect={s.openAppModel} />
            </>
          )}
          {section === "gateway" && <GatewaySettings onModels={() => s.pick("models")} />}
          {section === "automation" && (
            <div className="setcard">
              <button className="setrow setlink" onClick={() => s.setPage("tasks")}>
                {t("settings.tasks")}
                <span>›</span>
              </button>
              <button className="setrow setlink" onClick={() => s.setPage("events")}>
                {t("settings.events")}
                <span>›</span>
              </button>
              <button className="setrow setlink" onClick={() => s.setPage("hooks")}>
                {t("settings.hooks")}
                <span>›</span>
              </button>
            </div>
          )}
          {section === "usage" && (
            <div className="setcard">
              <button className="setrow setlink" onClick={() => s.setPage("usage")}>
                {t("settings.usage")}
                <span>›</span>
              </button>
              <button className="setrow setlink" onClick={() => s.setPage("activity")}>
                {t("settings.activity")}
                <span>›</span>
              </button>
            </div>
          )}
          {section === "feedback" && <FeedbackSettings />}
          {section === "notifications" && <NotifySettings />}
          {section === "chatapps" && <MessengerSettings />}
          {section === "memory" && <MemorySettings />}
          {section === "backups" && <BackupSettings />}
          {section === "status" && (
            <div className="setcard">
              <OpsStatus {...(p.onAsk ? { onAsk: p.onAsk } : {})} />
              <SettingsStatus />
            </div>
          )}
          {section === "packages" && (
            <div className="setcard">
              <Packages onChange={p.onPackagesChange} />
            </div>
          )}
          {section === "account" && (
            <div className="setcard">
              <AccountSettings />
            </div>
          )}
          </>}
        </div>
  );
  // What was here stays until the client's section stands over it, so there is no empty moment between the two.
  const kept = useRef<ReactNode>(null);
  if (!placed) kept.current = body;
  else if (p.client?.shown) kept.current = null;
  const [late, setLate] = useState(false);
  useEffect(() => {
    setLate(false);
    if (!placed) return;
    const timer = setTimeout(() => setLate(true), CLIENT_LATE_MS);
    return () => clearTimeout(timer);
  }, [!!placed]);
  return (
    <Window open={open} onClose={onClose} keepMounted size="l" className="panel settings" title={t("settings.title")} onEscape={() => (s.page ? (back(), true) : false)}>
      <div className="setlayout">
        <SettingsNav sections={s.sections} current={section} onPick={s.pick} t={t} groups={s.hostSets} />
        {placed ? (late ? null : kept.current) : body}
        {placed && p.client?.draw(placed.id, placed.title)}
      </div>
    </Window>
  );
}
