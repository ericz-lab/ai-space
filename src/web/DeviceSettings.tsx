import { useCallback, useEffect, useRef, useState } from "react";
import type { PairingView } from "../space/remote/pairing.ts";
import type { RemoteState, RemoteView } from "../space/remote/service.ts";
import { type RemoteTrouble, troubleOf } from "../space/remote/trouble.ts";
import { getJson, sendJson } from "./api.ts";
import { isUnauthorized, refusedWords } from "./CliSignIn.tsx";
import { useCopied } from "./clipboard.ts";
import { relTime, untilTime } from "./format.ts";
import { type Key, useLang } from "./i18n.ts";
import { Loading } from "./States.tsx";
import { useConfirm } from "./Window.tsx";

/**
 * Settings → Connect a device (docs/remote.md): remote access on or off, one code for a phone to scan or a computer to
 * open as a link, the click that lets it in, and the devices let in so far. Seen from one of those, it only shows them:
 * letting in and taking away is done where the Space runs.
 */

type View = RemoteView & { here: boolean };
type Code = { id: string; url: string; svg: string; expiresAt: string };

const STATE: Partial<Record<RemoteState, Key>> = { connecting: "devices.state.connecting", certificate: "devices.state.certificate", ready: "devices.state.ready" };
const TROUBLE: Record<RemoteTrouble, Key> = {
  offline: "devices.trouble.offline", blocked: "devices.trouble.blocked", "not-allowed": "devices.trouble.notAllowed", barred: "devices.trouble.barred", full: "devices.trouble.full", address: "devices.trouble.address", wait: "devices.trouble.wait", refused: "devices.trouble.refused",
  "rate-limit": "devices.trouble.rateLimit", "none-left": "devices.trouble.noneLeft", authority: "devices.trouble.authority", certificate: "devices.trouble.certificate",
};
/** The command that does the same in a terminal, where this page may not. */
const COMMAND = "space remote pair";

/** What the page shows of a code: nothing any more once it is over, or its device is in or was refused. */
export function pairingShown(p: Pick<PairingView, "state">): "code" | "ask" | "done" | "refused" | "expired" {
  return p.state === "waiting" ? "code" : p.state === "claimed" ? "ask" : p.state === "approved" ? "done" : p.state;
}

/** How far it is, or what keeps it and what to do about that. */
export function Standing({ view, busy, onAgain }: { view: View; busy: boolean; onAgain: () => void }) {
  const { lang, t } = useLang();
  const { copied, copy } = useCopied(2000);
  const trouble = troubleOf(view), state = STATE[view.state];
  if (!trouble) return state ? <p className="setnote" role="status">{t(state)}{view.slowUntil && <> {t("devices.slow", { when: untilTime(view.slowUntil, lang) })}</>}</p> : null;
  const relayRefused = view.state === "refused";
  // A turn and a day's count are only waited for.
  const askable = relayRefused && trouble !== "wait" && trouble !== "address";
  // The authority's own words tell more than ours; the relay's are in ours already where they are not known.
  const said = view.state === "certificate" && trouble !== "none-left" ? view.problem : undefined;
  const again = trouble === "offline" || trouble === "blocked" ? t("devices.again.soon") : trouble === "wait" && view.refusalAt ? t("devices.again.turn", { when: untilTime(view.refusalAt, lang) }) : relayRefused ? t("devices.again.relay") : view.retryAt ? t("devices.again.at", { when: untilTime(view.retryAt, lang) }) : t("devices.again");
  return <div role="status">
    <p className="setnote err">{t(TROUBLE[trouble], { relay: view.relay, reason: view.refusal ?? "" })}</p>
    {trouble === "not-allowed" && view.label && <p className="setnote copyline device-label"><code>{view.label}</code><button className="btn2" onClick={() => void copy(view.label!)}>{t(copied ? "devices.copied" : "devices.copyLabel")}</button></p>}
    <p className="setnote">{again}{said && <><br />{t("devices.said", { words: said })}</>}</p>
    {askable && view.here && <div className="setbtns"><button className="btn2" disabled={busy} onClick={onAgain}>{t("devices.askAgain")}</button></div>}
  </div>;
}

export default function DeviceSettings() {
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
    try { await work(); } catch (e) { setError(refusedWords((e as Error).message, t)); } finally { setBusy(false); }
  };
  // Turned on here for a first device: its code comes by itself once there can be one.
  const first = useRef(false);
  const change = (next: { enabled?: boolean; terminal?: boolean }) => act(async () => {
    if (next.enabled === false) { setCode(null); setPairing(null); }
    if (next.enabled !== undefined) first.current = next.enabled && !view?.devices.length;
    await sendJson("PUT", "/api/remote", next);
    await load();
  });
  /** A Space the relay refused asks it again at once when it begins anew. */
  const again = () => act(async () => {
    for (const enabled of [false, true]) await sendJson("PUT", "/api/remote", { enabled });
    await load();
  });
  const show = () => act(async () => {
    const made = await sendJson<Code>("POST", "/api/remote/pairings", {});
    setPairing({ id: made.id, state: "waiting", expiresAt: made.expiresAt });
    setCode(made);
  });
  const ready = view?.state === "ready";
  useEffect(() => {
    if (!ready || !first.current) return;
    first.current = false;
    void show();
  }, [ready]);
  const decide = (allow: boolean) => act(async () => {
    await sendJson("POST", `/api/remote/pairings/${encodeURIComponent(id!)}`, { allow });
    setCode(null);
    setPairing((p) => p && { ...p, state: allow ? "approved" : "refused" });
    await load();
  });
  const remove = async (d: RemoteView["devices"][number]) => {
    if (await ask({ title: t("devices.removeTitle", { name: d.name }), body: t("devices.removeBody"), confirmLabel: t("devices.remove"), danger: true })) await act(async () => { await sendJson("DELETE", `/api/remote/devices/${d.id}`); await load(); });
  };

  if (!view) {
    if (!unread) return <Loading />;
    return <div className="setcard" role="alert">
      <p className="setnote err">{refusedWords(unread, t)}</p>
      {isUnauthorized(unread) && <>
        <p className="setnote">{t("devices.byCommand")}</p>
        <p className="setnote copyline"><code>{COMMAND}</code><button className="btn2" onClick={() => void copy(COMMAND)}>{t(copied === COMMAND ? "devices.copied" : "devices.copyCommand")}</button></p>
      </>}
    </div>;
  }
  const shown = pairing && pairingShown(pairing);

  return <>
    <div className="setcard">
      <label className="setrow">
        {t("devices.enable")}
        <input type="checkbox" role="switch" checked={view.enabled} disabled={busy || !view.here} onChange={() => void change({ enabled: !view.enabled })} />
      </label>
      <p className="setnote">{t("devices.help")}</p>
      {!view.enabled && <p className="setnote">{t("devices.terms")} <a href="https://letsencrypt.org/repository/" target="_blank" rel="noreferrer">{t("devices.termsLink")}</a></p>}
      {view.enabled && <Standing view={view} busy={busy} onAgain={() => void again()} />}
    </div>

    {view.here && ready && <div className="setcard phone-pair" aria-live="polite">
      {shown === "code" && code && <>
        <div className="device-ways">
          <img className="phone-code" alt={t("devices.codeAlt")} src={`data:image/svg+xml,${encodeURIComponent(code.svg)}`} />
          <dl>
            <dt>{t("devices.phone")}</dt>
            <dd>{t("devices.phoneHow")}</dd>
            <dt>{t("devices.computer")}</dt>
            <dd>{t("devices.computerHow")}</dd>
            <dd><button className="btn2" onClick={() => void copy(code.url).then((ok) => { if (!ok) setError(t("devices.copyFailed")); })}>{t(copied === code.url ? "devices.copied" : "devices.copy")}</button></dd>
          </dl>
        </div>
        <p className="setnote">{t("devices.once")}</p>
      </>}
      {shown === "ask" && <>
        <p className="phone-ask">{t("devices.ask", { name: pairing!.device ?? "" })}</p>
        <output className="phone-number">{pairing!.number}</output>
        <p className="setnote">{t("devices.compare")}</p>
        <div className="setbtns">
          <button className="btn2" disabled={busy} onClick={() => void decide(false)}>{t("devices.refuse")}</button>
          <button className="btn2 primary" disabled={busy} onClick={() => void decide(true)}>{t("devices.allow")}</button>
        </div>
      </>}
      {shown !== "code" && shown !== "ask" && <>
        {shown && <p className="setnote">{t(shown === "done" ? "devices.done" : shown === "refused" ? "devices.refused" : "devices.expired")}</p>}
        <div className="setbtns"><button className="btn2 primary" disabled={busy} onClick={() => void show()}>{t(view.devices.length ? "devices.another" : "devices.show")}</button></div>
      </>}
    </div>}
    {error && <p className="setnote err" role="alert">{error}</p>}

    {view.devices.length > 0 && <div className="setcard">
      <p className="sethead">{t("devices.devices")}</p>
      {view.devices.map((d) => <div key={d.id} className="setrow">
        <span className="auth-session">
          {d.name}
          <small>{d.lastSeenAt ? t("devices.lastSeen", { at: relTime(Date.parse(d.lastSeenAt), lang) }) : t("devices.neverSeen")}</small>
        </span>
        {view.here && <button className="btn2" disabled={busy} onClick={() => void remove(d)}>{t("devices.remove")}</button>}
      </div>)}
      {!view.here && <p className="setnote">{t("devices.atComputer")}</p>}
      {view.here && view.url && <p className="setnote copyline"><span>{t("devices.address")}</span><code>{view.url}</code><button className="btn2" onClick={() => void copy(view.url!)}>{t(copied === view.url ? "devices.copied" : "devices.copyAddress")}</button></p>}
    </div>}

    {view.enabled && <div className="setcard">
      <label className="setrow">
        {t("devices.terminal")}
        <input type="checkbox" role="switch" checked={view.terminal} disabled={busy || !view.here} onChange={() => void change({ terminal: !view.terminal })} />
      </label>
      <p className="setnote">{t("devices.terminalHelp")}</p>
    </div>}
    {dialog}
  </>;
}
