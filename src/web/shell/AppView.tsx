/**
 * An app inside the shell (docs/unified-shell.md): its page in a frame under one quiet head. An app
 * that cannot be framed says so and offers a tab; one with no page shows its conversation. `bare`
 * is the frame alone, for the right pane and a dashboard's card, which draw heads of their own.
 */
import { useEffect, useRef, useState } from "react";
import { type AppInfo, recordOpen } from "../api.ts";
import { Glyph } from "../Glyph.tsx";
import { localized, useLang } from "../i18n.ts";
import { EmptyState, Loading } from "../States.tsx";
import { IconButton } from "../Window.tsx";
import AppFrame, { type NoFrame } from "./AppFrame.tsx";
import { useShell } from "./context.ts";
import { EntryIcon, appAgent, appEntry } from "./entries.tsx";
import { canFrame, isPackage } from "./shell-rules.ts";
import Talk from "./Talk.tsx";

/** What a source app may ask the browser for from inside its frame; a package gets less (AppFrame.tsx). The browser asks in this page's name, so only the person's own apps are framed (`canFrame`). */
const ALLOW = "clipboard-read; clipboard-write; microphone; camera; fullscreen; autoplay; geolocation; display-capture; web-share";

export default function AppView({ id, bare, onTalk }: { id: string; bare?: boolean; /** Opens a conversation with the app's own agent beside it. */ onTalk?: (app: AppInfo) => void }) {
  const { lang, t } = useLang();
  const { apps, loaded, appUrl } = useShell();
  const app = apps.find((a) => a.id === id);
  const url = appUrl(id);
  // The address stays as it first was: a better road found later, or another accent, must not reload what the person is doing.
  // An app whose machine does not answer is not loaded; one already open stays, it may still work.
  const ready = url && !app?.stale ? url : undefined;
  const [shown, setShown] = useState<{ url: string; n: number } | null>(ready ? { url: ready, n: 0 } : null);
  useEffect(() => {
    if (ready && !shown) setShown({ url: ready, n: 0 });
  }, [ready]);
  const counted = useRef(false);
  useEffect(() => {
    if (!app?.url || counted.current) return;
    counted.current = true;
    recordOpen("app", app.id, "panel");
  }, [app?.url]);
  if (!app) return loaded === false || (loaded === undefined && !apps.length) ? <Loading /> : <EmptyState title={t("shell.app.gone")} />;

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
    <AppFrame key={shown.n} className="sh-frame" url={shown.url} title={title} stale={app.stale === true} fallback={ownTab} />
  ) : framed && shown ? (
    <iframe key={shown.n} className="sh-frame" src={shown.url} title={title} allow={ALLOW} />
  ) : (
    ownTab()
  );
  if (bare) return body;
  return (
    <div className="sh-app">
      <header className="sh-head">
        <EntryIcon entry={appEntry(app, lang)} />
        <h1>{title}</h1>
        {app.peer && <span className="sh-machine">{app.peer}</span>}
        <span className="sh-head-actions">
          {app.url && !app.connection && onTalk && (
            <button type="button" className="btn2 sm ghost sh-talk" aria-label={t("shell.app.talk")} title={t("shell.app.talk")} onClick={() => onTalk(app)}>
              <Glyph name="topics" size={16} weight={1.3} />
              <span>{t("shell.app.talk")}</span>
            </button>
          )}
          {framed && <IconButton icon="refresh" label={t("shell.app.reload")} onClick={() => url && setShown((s) => ({ url, n: (s?.n ?? 0) + 1 }))} />}
          {framed && <IconButton icon="popout" label={t("shell.openTab")} href={url} />}
        </span>
      </header>
      {body}
    </div>
  );
}

const appStart = (app: AppInfo) => {
  const { agent, machine } = appAgent(app);
  return { agent, ...(machine ? { machine } : {}) };
};
