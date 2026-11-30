/**
 * The first launch (no saved Space, src/main/first-launch.ts): the Space on this computer, found
 * or installed first behind one progress bar, or a remote one by its address (checked before it is
 * saved). In the panel's look: its ground and aurora, its cards, fields and buttons.
 */
import { type FormEvent, useEffect, useState } from "react";
import type { Key } from "../../shared/i18n.ts";
import { space, useShell } from "./bridge.ts";
import { IconComputer, IconGlobe } from "./icons.tsx";

export function Welcome() {
  const { s, w } = useShell();
  const [remote, setRemote] = useState(false);
  const fl = s.firstLaunch;
  useEffect(() => {
    void space.invoke("firstLaunch.look");
  }, []);

  let body;
  if (remote) body = <RemoteForm onBack={() => setRemote(false)} />;
  else if (fl.phase === "connecting") body = <Progress title={w.t("connectingLocal")} />;
  else if (fl.phase === "installing") body = <Progress title={w.t("installTitle")} body={w.t("installBody")} value={fl.progress} />;
  else if (fl.phase === "failed") {
    const reasons: Record<typeof fl.reason, Key> = { payload: "installPayload", failed: "installFailed", silent: "installSilent", source: "installSource", unknown: "installUnknown", start: "installStartFailed" };
    const reason = reasons[fl.reason];
    body = (
      <div className="setcard dk-welcome-card">
        <div className="dk-welcome-msg">
          <b>{w.t(reason, { code: fl.code ?? "?", detail: fl.detail ?? "" })}</b>
          {fl.tail.length > 0 && (
            <details>
              <summary>{w.t("details")}</summary>
              <pre className="dk-tail">{fl.tail.join("\n")}</pre>
            </details>
          )}
          <div className="actions">
            <button className="btn2" onClick={() => setRemote(true)}>
              {w.t("connectRemote")}
            </button>
            <button className="btn2 primary" onClick={() => void space.invoke("firstLaunch.connectLocal")}>
              {w.t("tryAgain")}
            </button>
          </div>
        </div>
      </div>
    );
  } else
    body = (
      <div className="setcard dk-welcome-card">
        <button className="setrow setlink dk-choice" onClick={() => void space.invoke("firstLaunch.connectLocal")} disabled={fl.phase === "looking"}>
          <IconComputer />
          <span className="dk-choice-text">
            <b>{w.t("connectLocal")}</b>
            <small>{w.t(localHint(fl))}</small>
          </span>
          <span aria-hidden="true">›</span>
        </button>
        <button className="setrow setlink dk-choice" onClick={() => setRemote(true)}>
          <IconGlobe />
          <span className="dk-choice-text">
            <b>{w.t("connectRemote")}</b>
            <small>{w.t("welcomeRemoteHint")}</small>
          </span>
          <span aria-hidden="true">›</span>
        </button>
      </div>
    );

  return (
    <div className="dk-welcome">
      <div className="aurora" aria-hidden="true">
        <i />
        <i />
        <i />
      </div>
      <div className="dk-welcome-inner">
        <img className="dk-logo" src="./logo.svg" alt="" />
        <h2>{w.t("welcomeTitle")}</h2>
        <p className="dk-welcome-sub">{w.t("welcomeSubtitle")}</p>
        {body}
      </div>
    </div>
  );
}

/** What a click on Connect to Local will do, from the last look. */
function localHint(fl: ReturnType<typeof useShell>["s"]["firstLaunch"]): Key {
  if (fl.phase !== "choose") return "lookingLocal";
  if (fl.found) return "localFound";
  if (fl.local === "managed") return "localStopped";
  if (fl.local === "source") return "localSource";
  if (fl.local === "unknown") return "localUnknown";
  return fl.bundled === false ? "localNoPayload" : "localAbsent";
}

function Progress({ title, body, value }: { title: string; body?: string; value?: number }) {
  return (
    <div className="setcard dk-welcome-card">
      <div className="dk-welcome-msg">
        <b>{title}</b>
        {body && <p className="setnote">{body}</p>}
        <div className={`dk-progress${value === undefined ? " busy" : ""}`}>
          <i style={value === undefined ? {} : { width: `${Math.round(Math.max(0.03, Math.min(1, value)) * 100)}%` }} />
        </div>
      </div>
    </div>
  );
}

/** A Space by its address: checked (an ai-space, or one behind a sign-in), then saved and shown. */
export function RemoteForm({ onBack, onDone, initial, id }: { onBack: () => void; onDone?: () => void; initial?: { name: string; url: string }; id?: string }) {
  const { w } = useShell();
  const [url, setUrl] = useState(initial?.url ?? "");
  const [name, setName] = useState(initial?.name ?? "");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const explain = (e: string) => {
    if (e.startsWith("url.")) return w.t(e as Key);
    if (e.startsWith("unreachable: ")) return w.t("cannotReach", { detail: e.slice(13) });
    if (e.startsWith("incompatible: ")) return w.t("notASpace", { detail: e.slice(14) });
    return e;
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    const check = await space.invoke("connections.check", url);
    if (!check.ok) {
      setBusy(false);
      return setErr(explain(check.error));
    }
    const input = { name: name.trim() || check.data.name || "", url: check.data.url };
    const r = id ? await space.invoke("connections.update", id, input) : await space.invoke("connections.add", input);
    setBusy(false);
    if (!r.ok) return setErr(explain(r.error));
    onDone?.();
  };
  return (
    <form className="setcard dk-welcome-card dk-form" onSubmit={(e) => void submit(e)}>
      <div className="dk-welcome-msg">
        <b>{id ? w.t("editSpaceTitle") : w.t("remoteTitle")}</b>
        <p className="setnote">{w.t("remoteBody")}</p>
        <div className="field">
          <label htmlFor="dk-url">{w.t("spaceUrl")}</label>
          <input id="dk-url" autoFocus value={url} placeholder={w.t("remotePlaceholder")} onChange={(e) => setUrl(e.target.value)} spellCheck={false} autoCapitalize="off" />
        </div>
        <div className="field">
          <label htmlFor="dk-name">{w.t("spaceName")}</label>
          <input id="dk-name" value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        {err && (
          <div className="form-err" role="alert">
            {err}
          </div>
        )}
        <div className="actions">
          <button type="button" className="btn2" onClick={onBack}>
            {w.t("back2")}
          </button>
          <button type="submit" className="btn2 primary" disabled={busy || !url.trim()}>
            {busy ? w.t("checking") : id ? w.p("common.save") : w.t("connect")}
          </button>
        </div>
      </div>
    </form>
  );
}
