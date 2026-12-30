/**
 * The first launch (no saved Space, src/main/first-launch.ts). The client looks at this computer
 * first and opens the Space it finds, so this page asks nothing it can find out: while that goes on
 * it says what happens; with no Space here it has one button, which installs the one the client
 * carries. On every page, also while something is under way, a link opens the form for a Space on another computer, by its address (checked before it
 * is saved), or by the link that connects a device. What each state shows is `welcomeScreen` (src/shared/welcome.ts).
 */
import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import type { Key } from "../../shared/i18n.ts";
import { welcomeScreen } from "../../shared/welcome.ts";
import { meantAsPairing } from "../../core/pairing.ts";
import { space, useShell } from "./bridge.ts";
import { PairingSteps, usePairing } from "./Pairing.tsx";
import { Progress } from "./Progress.tsx";

export function Welcome() {
  const { s, w } = useShell();
  const [remote, setRemote] = useState(false);
  useEffect(() => {
    if (!remote) return;
    void space.invoke("firstLaunch.elsewhere", true);
    return () => void space.invoke("firstLaunch.elsewhere", false);
  }, [remote]);
  const scr = welcomeScreen(s.firstLaunch);
  const local = () => void space.invoke("firstLaunch.connectLocal");
  const other = (
    <button className="dk-link dk-welcome-other" onClick={() => setRemote(true)}>
      {w.t("welcomeRemoteLink")}
    </button>
  );

  let title: Key = "welcomeTitle";
  let sub: Key | null = null;
  let body: ReactNode;
  if (remote) {
    body = <RemoteForm onBack={() => setRemote(false)} />;
  } else if (scr.kind === "busy") {
    title = "preparingTitle";
    body = (
      <div className="dk-welcome-busy" role="status">
        <Progress value={scr.value} />
        <p className="dk-welcome-note">{w.t(scr.say)}</p>
      </div>
    );
  } else if (scr.kind === "start") {
    sub = "welcomeSubtitle";
    body = (
      <>
        <button className="btn2 primary dk-start" onClick={local}>
          {w.t("getStarted")}
        </button>
        <p className="dk-welcome-note">{w.t(scr.note)}</p>
      </>
    );
  } else if (scr.kind === "blocked") {
    title = scr.title;
    sub = scr.body;
    body = (
      <>
        {scr.path && <p className="dk-welcome-note dk-welcome-path">{w.t("hereWhere", { path: scr.path })}</p>}
        {scr.act === "remote" ? (
          <button className="btn2 primary dk-start" onClick={() => setRemote(true)}>
            {w.t("connectOther")}
          </button>
        ) : (
          <button className="btn2 primary dk-start" onClick={() => void space.invoke("firstLaunch.again")}>
            {w.t("checkAgain")}
          </button>
        )}
      </>
    );
  } else {
    title = scr.title;
    const lines = [...(scr.code !== undefined ? [w.t("exitCode", { code: scr.code })] : []), ...scr.tail];
    body = (
      <>
        <button className="btn2 primary dk-start" onClick={local}>
          {w.t(scr.act)}
        </button>
        {lines.length > 0 && (
          <details className="dk-welcome-details">
            <summary>{w.t("viewDetails")}</summary>
            <pre className="dk-tail">{lines.join("\n")}</pre>
          </details>
        )}
      </>
    );
  }

  return (
    <div className="dk-welcome">
      <div className="aurora" aria-hidden="true">
        <i />
        <i />
        <i />
      </div>
      <div className="dk-welcome-inner">
        <img className="dk-logo" src="./logo.svg" alt="" />
        <h2>{w.t(title)}</h2>
        {sub && <p className="dk-welcome-sub">{w.t(sub)}</p>}
        {body}
        {!remote && !(scr.kind === "blocked" && scr.act === "remote") && other}
      </div>
    </div>
  );
}

/**
 * A Space by its address: checked (an ai-space, or one behind a sign-in), then saved and shown. The link of
 * its Settings › Connect a device goes into the same field: it is recognised, and the card shows its steps
 * (Pairing.tsx).
 */
export function RemoteForm({ onBack, onDone, initial, id }: { onBack: () => void; onDone?: () => void; initial?: { name: string; url: string }; id?: string }) {
  const { w } = useShell();
  const [url, setUrl] = useState(initial?.url ?? "");
  const [name, setName] = useState(initial?.name ?? "");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const pairing = usePairing();
  const paired = pairing.view?.state.kind === "done";
  useEffect(() => {
    if (paired) onDone?.();
  }, [paired]);
  const explain = (e: string) => {
    if (e.startsWith("url.")) return w.t(e as Key);
    if (e.startsWith("unreachable: ")) return w.t("cannotReach", { detail: e.slice(13) });
    if (e.startsWith("unpaired: ")) return w.t("pair.needed");
    if (e.startsWith("incompatible: ")) return w.t("notASpace", { detail: e.slice(14) });
    return e;
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    if (meantAsPairing(url)) {
      // The name filled in is the edited Space's own: kept, unless another was typed.
      const why = await pairing.start(url, { ...(name.trim() && name !== initial?.name ? { name } : {}), ...(id ? { id } : {}) });
      setBusy(false);
      return setErr(why && w.t(why));
    }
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
  if (pairing.view)
    return (
      <PairingSteps
        view={pairing.view}
        onBack={() => {
          setUrl("");
          pairing.stop();
        }}
      />
    );
  return (
    <form className="setcard dk-welcome-card dk-form" onSubmit={(e) => void submit(e)}>
      <div className="dk-welcome-msg">
        <b>{id ? w.t("editSpaceTitle") : w.t("remoteTitle")}</b>
        <p className="setnote">{w.t("remoteBody")}</p>
        <div className="field">
          <label htmlFor="dk-url">{w.t("spaceUrl")}</label>
          <input id="dk-url" autoFocus value={url} placeholder={w.t("remotePlaceholder")} onChange={(e) => setUrl(e.target.value)} spellCheck={false} autoCapitalize="off" autoComplete="off" />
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
