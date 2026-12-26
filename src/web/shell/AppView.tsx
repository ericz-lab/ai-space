/**
 * An app inside the shell (docs/unified-shell.md): its page in a frame under one quiet head. An app
 * that cannot be framed says so and offers a tab; one with no page shows its conversation. `bare`
 * is the frame alone, for the right pane, which has a head of its own and gives the app a `slot` in it.
 */
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { type AppInfo, recordOpen } from "../api.ts";
import { Glyph } from "../Glyph.tsx";
import { barFrameName } from "../../space/app-bar.ts";
import { readTalk, talkOpened } from "../../space/talks/types.ts";
import { localized, useLang } from "../i18n.ts";
import { EmptyState, Loading } from "../States.tsx";
import { useAppearance } from "../theme.ts";
import { IconButton } from "../Window.tsx";
import { BarItems, useAppBar } from "./AppBar.tsx";
import { type AppMic, useAppMic } from "./AppMic.tsx";
import AppFrame, { type NoFrame } from "./AppFrame.tsx";
import { useShell } from "./context.ts";
import { EntryIcon, appAgent, appEntry } from "./entries.tsx";
import { canFrame, isPackage } from "./shell-rules.ts";
import Talk from "./Talk.tsx";

/** What a source app may ask the browser for from inside its frame; a package gets less (AppFrame.tsx). The browser asks in this page's name, so only the person's own apps are framed (`canFrame`). */
const ALLOW = "clipboard-read; clipboard-write; microphone; camera; fullscreen; autoplay; geolocation; display-capture; web-share";

/** How long a list read again may take before an app missing from it is called gone. */
const LATE_MS = 2500;

export default function AppView({ id, bare, slot, onTalk }: { id: string; bare?: boolean; /** Where the app's controls go while the pane shows it. */ slot?: HTMLElement | null; /** Opens a conversation with the app's own agent beside it. */ onTalk?: (app: AppInfo) => void }) {
  const { lang, t } = useLang();
  const { apps, loaded, appUrl, reload, openTab } = useShell();
  const { scheme } = useAppearance();
  const frame = useRef<HTMLIFrameElement>(null);
  const lends = useRef<AppMic | null>(null);
  const bar = useAppBar(frame, true, lends);
  const app = apps.find((a) => a.id === id);
  // The page shows a conversation its app started (docs/talks.md#on-the-page). Another machine's app names it as that machine does.
  const machine = app?.peer ?? app?.connection;
  useEffect(() => {
    const listen = (e: MessageEvent<unknown>) => {
      if (!e.source || e.source !== frame.current?.contentWindow) return;
      const talk = readTalk(e.data, "open");
      if (!talk) return;
      openTab({ kind: "talk", id: machine ? `${machine}/${talk}` : talk });
      frame.current?.contentWindow?.postMessage(talkOpened(talk), { targetOrigin: e.origin });
    };
    addEventListener("message", listen);
    return () => removeEventListener("message", listen);
  }, [openTab, machine]);
  const url = appUrl(id);
  // The address stays as it first was: a better road found later, or another accent, must not reload what the person is doing.
  // An app whose machine does not answer is not loaded; one already open stays, it may still work.
  const ready = url && !app?.stale ? url : undefined;
  const [shown, setShown] = useState<{ url: string; n: number } | null>(ready ? { url: ready, n: 0 } : null);
  useEffect(() => {
    if (ready && !shown) setShown({ url: ready, n: 0 });
  }, [ready]);
  const mic = useAppMic(app, shown && isPackage(shown.url) ? shown.url : undefined, bar.send, () => frame.current?.focus());
  lends.current = mic;
  // One this page has not heard of may have been installed since the list was read: read it again before saying it is gone.
  const missing = !app && loaded !== false;
  const [asked, setAsked] = useState("");
  useEffect(() => {
    if (!missing || asked === id) return;
    reload();
    const timer = setTimeout(() => setAsked(id), LATE_MS);
    return () => clearTimeout(timer);
  }, [missing, id]);
  const counted = useRef(false);
  useEffect(() => {
    if (!app?.url || counted.current) return;
    counted.current = true;
    recordOpen("app", app.id, "panel");
  }, [app?.url]);
  if (!app) return loaded === false || (loaded === undefined && !apps.length) || (loaded && asked !== id) ? <Loading /> : <EmptyState title={t("shell.app.gone")} />;

  const title = localized(lang, app).title;
  const framed = !!url && canFrame(app, url, location);
  const ownTab = (no?: NoFrame) => (
    <div className="sh-own-tab">
      <EntryIcon entry={appEntry(app, lang)} />
      <p>{t(no && !no.blocked ? "shell.app.notNow" : "shell.app.ownTab", { name: title })}</p>
      <div className="sh-own-acts">
        {no && !no.blocked && (
          <button type="button" className="btn2" onClick={no.again}>
            {t("shell.app.reload")}
          </button>
        )}
        <a className="btn2 primary" href={url} target="_blank" rel="noopener noreferrer">
          {t("shell.app.open")}
        </a>
      </div>
    </div>
  );
  const body = !app.url ? (
    <Talk id={null} {...appStart(app)} />
  ) : app.stale && !shown ? (
    <EmptyState title={t("shell.app.offline", { name: app.peer ?? title })} />
  ) : framed && shown && isPackage(shown.url) ? (
    <AppFrame key={shown.n} className="sh-frame" frameRef={frame} name={barFrameName(scheme)} url={shown.url} title={title} stale={app.stale === true} fallback={ownTab} />
  ) : framed && shown ? (
    <iframe key={shown.n} ref={frame} name={barFrameName(scheme)} className="sh-frame" src={shown.url} title={title} allow={ALLOW} />
  ) : (
    ownTab()
  );
  if (bare) return <>{slot && createPortal(<BarItems {...bar} />, slot)}{mic.view}{body}</>;
  return (
    <div className="sh-app">
      <header className="sh-head">
        <EntryIcon entry={appEntry(app, lang)} />
        <h1>{title}</h1>
        {app.peer && <span className="sh-machine">{app.peer}</span>}
        <BarItems {...bar} />
        <span className="sh-head-actions">
          {app.url && !app.connection && onTalk && (
            <button type="button" className="btn2 sm ghost sh-talk" aria-label={t("shell.app.talkWith", { name: title })} title={t("shell.app.talkWith", { name: title })} onClick={() => onTalk(app)}>
              <Glyph name="topics" size={16} weight={1.3} />
              <span>{t("shell.app.talk")}</span>
            </button>
          )}
          {framed && <IconButton icon="refresh" label={t("shell.app.reload")} onClick={() => url && setShown((s) => ({ url, n: (s?.n ?? 0) + 1 }))} />}
          {framed && <IconButton icon="popout" label={t("shell.openTab")} href={url} />}
        </span>
      </header>
      {mic.view}
      {body}
    </div>
  );
}

const appStart = (app: AppInfo) => {
  const { agent, machine } = appAgent(app);
  return { agent, ...(machine ? { machine } : {}) };
};
