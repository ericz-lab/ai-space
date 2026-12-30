import { useCallback, useEffect, useState } from "react";
import type { PairingView } from "../space/remote/pairing.ts";
import type { RemoteState, RemoteView } from "../space/remote/service.ts";
import { getJson, sendJson } from "./api.ts";
import { useCopied } from "./clipboard.ts";
import { relTime } from "./format.ts";
import { type Key, useLang } from "./i18n.ts";
import { Loading } from "./States.tsx";
import { useConfirm } from "./Window.tsx";

/**
 * Settings → Connect a phone (docs/remote.md): remote access on or off, a QR code for one phone, the click that lets
 * it in, and the phones let in so far. Seen from a phone, it only shows them: letting in and taking away is done at
 * the computer.
 */

type View = RemoteView & { here: boolean };
type Code = { id: string; url: string; svg: string; expiresAt: string };

const STATE: Partial<Record<RemoteState, Key>> = { connecting: "phone.state.connecting", certificate: "phone.state.certificate", ready: "phone.state.ready", refused: "phone.state.refused" };

/** What the page shows of a code: nothing any more once it is over, or its phone is in or was refused. */
export function pairingShown(p: Pick<PairingView, "state">): "code" | "ask" | "done" | "refused" | "expired" {
  return p.state === "waiting" ? "code" : p.state === "claimed" ? "ask" : p.state === "approved" ? "done" : p.state;
}

export default function PhoneSettings() {
  const { lang, t } = useLang();
  const [view, setView] = useState<View | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState<Code | null>(null);
  const [pairing, setPairing] = useState<PairingView | null>(null);
  const { ask, dialog } = useConfirm();
  const { copied, copy } = useCopied(2000);

  const [unread, setUnread] = useState("");
  // A look that fails later says nothing: the page's own notice tells of an outage or a sign-in that ended.
  const load = useCallback(() => getJson<View>("/api/remote").then(setView, (e) => setUnread((e as Error).message)), []);
  const settling = view?.enabled === true && view.state !== "ready";
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), settling ? 2000 : 15_000);
    return () => clearInterval(timer);
  }, [load, settling]);

  const id = code?.id;
  useEffect(() => {
    if (!id) return;
    const look = () => getJson<PairingView>(`/api/remote/pairings/${encodeURIComponent(id)}`).then(setPairing, () => setPairing((p) => (p ? { ...p, state: "expired" } : p)));
    const timer = setInterval(() => void look(), 1000);
    return () => clearInterval(timer);
  }, [id]);

  const act = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try { await work(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const change = (next: { enabled?: boolean; terminal?: boolean }) => act(async () => {
    if (next.enabled === false) { setCode(null); setPairing(null); }
    await sendJson("PUT", "/api/remote", next);
    await load();
  });
  const show = () => act(async () => {
    const made = await sendJson<Code>("POST", "/api/remote/pairings", {});
    setPairing({ id: made.id, state: "waiting", expiresAt: made.expiresAt });
    setCode(made);
  });
  const decide = (allow: boolean) => act(async () => {
    await sendJson("POST", `/api/remote/pairings/${encodeURIComponent(id!)}`, { allow });
    setCode(null);
    setPairing((p) => p && { ...p, state: allow ? "approved" : "refused" });
    await load();
  });
  const remove = async (d: RemoteView["devices"][number]) => {
    if (await ask({ title: t("phone.removeTitle", { name: d.name }), body: t("phone.removeBody"), confirmLabel: t("phone.remove"), danger: true })) await act(async () => { await sendJson("DELETE", `/api/remote/devices/${d.id}`); await load(); });
  };

  if (!view) return unread ? <p className="setnote err" role="alert">{unread}</p> : <Loading />;
  if (view.state === "unsupported") return <div className="setcard"><p className="setnote">{t("phone.unsupported")}</p></div>;
  const shown = pairing && pairingShown(pairing);
  const state = STATE[view.state];

  return <>
    <div className="setcard">
      <label className="setrow">
        {t("phone.enable")}
        <input type="checkbox" role="switch" checked={view.enabled} disabled={busy || !view.here} onChange={() => void change({ enabled: !view.enabled })} />
      </label>
      <p className="setnote">{t("phone.help")}</p>
      {!view.enabled && <p className="setnote">{t("phone.terms")} <a href="https://letsencrypt.org/repository/" target="_blank" rel="noreferrer">{t("phone.termsLink")}</a></p>}
      {view.enabled && <>
        {state && <p className="setnote" role="status">{t(state)}{view.state === "ready" ? "" : ` (${view.relay})`}</p>}
        {view.state === "refused" && view.label && <p className="setnote">{t("phone.label")} <code>{view.label}</code></p>}
        {view.state !== "ready" && view.problem && <p className="setnote err">{view.problem}</p>}
        <label className="setrow">
          {t("phone.terminal")}
          <input type="checkbox" role="switch" checked={view.terminal} disabled={busy || !view.here} onChange={() => void change({ terminal: !view.terminal })} />
        </label>
        <p className="setnote">{t("phone.terminalHelp")}</p>
      </>}
    </div>

    {view.here && view.state === "ready" && <div className="setcard phone-pair" aria-live="polite">
      {shown === "code" && code && <>
        <img className="phone-code" alt={t("phone.codeAlt")} src={`data:image/svg+xml,${encodeURIComponent(code.svg)}`} />
        <p className="setnote">{t("phone.scan")}</p>
        <div className="setbtns"><button className="btn2" onClick={() => void copy(code.url).then((ok) => { if (!ok) setError(t("phone.copyFailed")); })}>{t(copied === code.url ? "phone.copied" : "phone.copy")}</button></div>
      </>}
      {shown === "ask" && <>
        <p className="phone-ask">{t("phone.ask", { name: pairing!.device ?? "" })}</p>
        <output className="phone-number">{pairing!.number}</output>
        <p className="setnote">{t("phone.compare")}</p>
        <div className="setbtns">
          <button className="btn2" disabled={busy} onClick={() => void decide(false)}>{t("phone.refuse")}</button>
          <button className="btn2 primary" disabled={busy} onClick={() => void decide(true)}>{t("phone.allow")}</button>
        </div>
      </>}
      {shown !== "code" && shown !== "ask" && <>
        {shown && <p className="setnote">{t(shown === "done" ? "phone.done" : shown === "refused" ? "phone.refused" : "phone.expired")}</p>}
        <div className="setbtns"><button className="btn2 primary" disabled={busy} onClick={() => void show()}>{t("phone.show")}</button></div>
      </>}
    </div>}
    {error && <p className="setnote err" role="alert">{error}</p>}

    {view.devices.length > 0 && <div className="setcard">
      <p className="sethead">{t("phone.devices")}</p>
      {view.devices.map((d) => <div key={d.id} className="setrow">
        <span className="auth-session">
          {d.name}
          <small>{d.lastSeenAt ? t("phone.lastSeen", { at: relTime(Date.parse(d.lastSeenAt), lang) }) : t("phone.neverSeen")}</small>
        </span>
        {view.here && <button className="btn2" disabled={busy} onClick={() => void remove(d)}>{t("phone.remove")}</button>}
      </div>)}
      {!view.here && <p className="setnote">{t("phone.atComputer")}</p>}
    </div>}
    {dialog}
  </>;
}
