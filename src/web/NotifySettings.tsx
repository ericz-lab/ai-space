import { useCallback, useEffect, useRef, useState } from "react";
import type { NotifySetting } from "../space/develop/store.ts";
import { type AppInfo, getJson, sendJson } from "./api.ts";
import { loadSettings, saveSettings } from "./develop/develop-api.ts";
import { relTime } from "./format.ts";
import { type Key, localized, useLang } from "./i18n.ts";
import { Loading } from "./States.tsx";

/**
 * Settings → Notifications: when a conversation tells the person (docs/notify.md#conversations; one
 * setting with the Develop page's own), whether the message says what is asked, and (docs/notify.md#inbox) for each app that has sent something, what of it
 * reaches the inbox, and with it the badges and the desktop client's system notifications, which
 * read the inbox: everything, its alerts and warnings only, or nothing. Hidden notifications stay
 * stored and are listed when that app is picked in the inbox; chat channels deliver as before.
 */

export type AppMode = "all" | "alerts" | "off";
export type NotifyApp = { app: string; mode: AppMode; count: number; lastAt: number | null };

const MODES: { id: AppMode; key: Key }[] = [
  { id: "all", key: "notifySettings.mode.all" },
  { id: "alerts", key: "notifySettings.mode.alerts" },
  { id: "off", key: "notifySettings.mode.off" },
];

const TALKS: readonly NotifySetting[] = ["needs-you", "all", "off"];

/** The list with one app's mode changed, as the page shows it before the Server answers. */
export const withMode = (apps: NotifyApp[], app: string, mode: AppMode): NotifyApp[] => apps.map((a) => (a.app === app ? { ...a, mode } : a));

export default function NotifySettings() {
  const { lang, t } = useLang();
  const [apps, setApps] = useState<NotifyApp[] | null>(null);
  const [labels, setLabels] = useState<Record<string, { title: string; i18n?: AppInfo["i18n"] }>>({});
  const [error, setError] = useState("");
  const load = useCallback(() => {
    getJson<{ apps: NotifyApp[] }>("/api/inbox/apps")
      .then((d) => setApps(d.apps || []))
      .catch((e) => setError((e as Error).message));
  }, []);
  useEffect(() => {
    load();
    getJson<{ apps: AppInfo[] }>("/api/apps?all=1")
      .then((d) => setLabels(Object.fromEntries((d.apps || []).map((a) => [a.id || a.name, { title: a.title, ...(a.i18n ? { i18n: a.i18n } : {}) }]))))
      .catch(() => {});
  }, [load]);
  const [talks, setTalks] = useState<NotifySetting | null>(null);
  useEffect(() => {
    // A Space without the Develop routes has no such setting: no row.
    loadSettings().then((d) => setTalks(d.notify), () => {});
  }, []);
  const saveTalks = (next: NotifySetting) => {
    setError("");
    setTalks(next);
    saveSettings(next).then((d) => setTalks(d.notify), (e: Error) => (setTalks(talks), setError(e.message)));
  };
  const [asked, setAsked] = useState<boolean | null>(null);
  useEffect(() => {
    getJson<{ on: boolean }>("/api/inbox/asked-text").then((d) => setAsked(d.on), () => {});
  }, []);
  const saveAsked = (on: boolean) => {
    setError("");
    setAsked(on);
    sendJson<{ on: boolean }>("POST", "/api/inbox/asked-text", { on }).then((d) => setAsked(d.on), (e: Error) => (setAsked(!on), setError(e.message)));
  };
  const appTitle = (id: string) => (labels[id] ? localized(lang, labels[id]!).title : id);

  // The menu shows its new value at once; only the newest save's failure reloads the list.
  const saves = useRef(0);
  const save = async (app: string, mode: AppMode) => {
    const n = ++saves.current;
    setError("");
    setApps((list) => (list ? withMode(list, app, mode) : list));
    try {
      await sendJson("POST", "/api/inbox/mode", { app, mode });
    } catch (e) {
      if (n !== saves.current) return;
      setError((e as Error).message);
      load();
    }
  };

  if (!apps) return <div className="setcard">{error ? <p className="setnote err" role="alert">{t("common.loadFailed", { error })}</p> : <Loading small />}</div>;
  return (
    <>
      {(talks || asked !== null) && (
        <div className="setcard">
          {talks && <>
          <label className="setrow">
            <span>{t("notifySettings.talks")}</span>
            <select className="setselect" value={talks} onChange={(e) => saveTalks(TALKS.find((v) => v === e.target.value) ?? talks)}>
              {TALKS.map((v) => (
                <option key={v} value={v}>
                  {t(`develop.notify.${v}`)}
                </option>
              ))}
            </select>
          </label>
          <p className="setnote">{t("notifySettings.talksHelp")}</p>
          </>}
          {asked !== null && <>
          <label className="setrow">
            {t("notifySettings.askedText")}
            <input type="checkbox" role="switch" checked={asked} onChange={() => saveAsked(!asked)} />
          </label>
          <p className="setnote">{t("notifySettings.askedTextHelp")}</p>
          </>}
        </div>
      )}
      <div className="setcard">
        <p className="sethead">{t("notifySettings.apps")}</p>
        {apps.length === 0 && <p className="setnote">{t("notifySettings.none")}</p>}
        {apps.map((a) => (
          <label className="setrow" key={a.app}>
            <span>
              {appTitle(a.app)}
              <small className="setsub">
                {t("notifySettings.count", { n: a.count })}
                {a.lastAt ? ` · ${relTime(a.lastAt, lang)}` : ""}
              </small>
            </span>
            <select className="setselect" value={a.mode} onChange={(e) => void save(a.app, e.target.value as AppMode)}>
              {MODES.map((m) => (
                <option key={m.id} value={m.id}>
                  {t(m.key)}
                </option>
              ))}
            </select>
          </label>
        ))}
        <p className="setnote">{t("notifySettings.help")}</p>
      </div>
      {error && <p className="setnote err" role="alert">{error}</p>}
    </>
  );
}
