import { type FormEvent, useCallback, useEffect, useState } from "react";
import type { HookDelivery, HookForm, HookOutcome, HookView } from "../space/hooks/types.ts";
import { getJson, sendJson } from "./api.ts";
import { useCopied } from "./clipboard.ts";
import Fold from "./Fold.tsx";
import { dateTime, relTime } from "./format.ts";
import { type Key, useLang } from "./i18n.ts";
import { Loading } from "./States.tsx";
import { useConfirm } from "./Window.tsx";

/**
 * Settings → Automation → Webhooks (docs/hooks.md): the addresses outside programs may call, the tasks each starts,
 * what came in, and the secret, seen once. Through remote access it only shows them.
 */

type View = { hooks: HookView[]; here: boolean };
type Made = { hook: HookView; secret: string };

const OUTCOME: Record<HookOutcome, Key> = {
  accepted: "hooks.outcome.accepted", repeated: "hooks.outcome.repeated", signature: "hooks.outcome.signature", time: "hooks.outcome.time", size: "hooks.outcome.size", rate: "hooks.outcome.rate", body: "hooks.outcome.body",
};
const isRefused = (o: HookOutcome) => o !== "accepted" && o !== "repeated";
const hookPath = (name: string) => `/api/hooks/${encodeURIComponent(name)}`;
/** The address as this page reaches the Server; a sender may need another name in front (the note under it says so). */
const addressOf = (h: HookView) => `${location.origin}${h.path}`;

/** A value to take elsewhere, with its copy button. */
export function CopyLine({ label, value }: { label: string; value: string }) {
  const { t } = useLang();
  const { copied, copy } = useCopied(1500);
  return (
    <div className="copyline">
      <span>{label}</span>
      <code>{value}</code>
      <button type="button" className="btn2" onClick={() => void copy(value)}>{t(copied === null ? "hooks.copy" : "hooks.copied")}</button>
    </div>
  );
}

function Details({ hook, busy, here, onRotate, onRemove }: { hook: HookView; busy: boolean; here: boolean; onRotate: () => void; onRemove: () => void }) {
  const { lang, t } = useLang();
  const [rows, setRows] = useState<HookDelivery[] | null>(null);
  const last = hook.last?.at;
  // Read again when a newer request came in; the list shown stays until then.
  useEffect(() => {
    let on = true;
    getJson<{ deliveries: HookDelivery[] }>(`${hookPath(hook.name)}/deliveries?limit=20`).then((d) => on && setRows(d.deliveries), () => {});
    return () => { on = false; };
  }, [hook.name, last]);
  return <>
    <CopyLine label={t("hooks.address")} value={addressOf(hook)} />
    <p className="setnote">{t("hooks.addressHelp")}</p>
    <p className="setnote">{t("hooks.publishes")} <code>{hook.event}</code></p>
    {hook.tasks.length === 0 ? <p className="setnote">{t("hooks.noTasks")}</p> : <ul className="hook-rows">
      {hook.tasks.map((x) => <li key={x.id}>
        <span>{x.app}/{x.name}</span>
        <small>{[...(x.enabled ? [] : [t("hooks.taskOff")]), ...(x.filtered ? [t("hooks.taskFiltered")] : [])].join(" · ")}</small>
      </li>)}
    </ul>}
    {hook.tasks.some((x) => x.acts) && <p className="setnote warn">{t("hooks.acts", { tasks: hook.tasks.filter((x) => x.acts).map((x) => `${x.app}/${x.name}`).join(", ") })}</p>}
    {rows && rows.length > 0 && <ul className="hook-rows" aria-label={t("hooks.deliveries")}>
      {rows.map((d) => <li key={d.id} className={isRefused(d.outcome) ? "refused" : undefined}>
        <span>{t(OUTCOME[d.outcome])}{d.outcome === "accepted" && ` · ${t("hooks.started", { n: d.tasks ?? 0 })}`}</span>
        <small title={dateTime(d.at, lang)}>{relTime(Date.parse(d.at), lang)}</small>
      </li>)}
    </ul>}
    {rows?.length === 0 && <p className="setnote">{t("hooks.noDeliveries")}</p>}
    {here && <div className="setbtns">
      <button className="btn2" disabled={busy} onClick={onRotate}>{t("hooks.rotate")}</button>
      <button className="btn2 danger" disabled={busy} onClick={onRemove}>{t("hooks.remove")}</button>
    </div>}
  </>;
}

export default function HookSettings() {
  const { lang, t } = useLang();
  const [view, setView] = useState<View | null>(null);
  const [unread, setUnread] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<Made | null>(null);
  const [name, setName] = useState("");
  const [event, setEvent] = useState("");
  const [form, setForm] = useState<HookForm>("github");
  const { ask, dialog } = useConfirm();

  const load = useCallback(() => getJson<View>("/api/hooks").then(setView, (e) => setUnread((e as Error).message)), []);
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 5000);
    return () => clearInterval(timer);
  }, [load]);

  const act = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try { await work(); await load(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const add = (e: FormEvent) => {
    e.preventDefault();
    void act(async () => {
      setMade(await sendJson<Made>("POST", "/api/hooks", { name: name.trim(), form, ...(event.trim() ? { event: event.trim() } : {}) }));
      setName("");
      setEvent("");
    });
  };
  const rotate = async (h: HookView) => {
    if (await ask({ title: t("hooks.rotateTitle", { name: h.name }), body: t("hooks.rotateBody"), confirmLabel: t("hooks.rotate"), danger: true })) await act(async () => setMade(await sendJson<Made>("POST", `${hookPath(h.name)}/rotate`)));
  };
  const remove = async (h: HookView) => {
    if (!(await ask({ title: t("hooks.removeTitle", { name: h.name }), body: t("hooks.removeBody"), confirmLabel: t("hooks.remove"), danger: true }))) return;
    await act(() => sendJson("DELETE", hookPath(h.name)));
    setMade((m) => (m?.hook.name === h.name ? null : m));
  };

  if (!view) return unread ? <p className="setnote err" role="alert">{t("common.loadFailed", { error: unread })}</p> : <Loading />;
  return <>
    {made && <div className="setcard" role="status">
      <p className="sethead">{t("hooks.madeTitle", { name: made.hook.name })}</p>
      <div className="hook-made">
        <CopyLine label={t("hooks.address")} value={addressOf(made.hook)} />
        <CopyLine label={t("hooks.secret")} value={made.secret} />
        <p className="setnote">{t(made.hook.form === "github" ? "hooks.madeGithub" : "hooks.madeStandard")}</p>
      </div>
      <div className="setbtns"><button className="btn2 primary" onClick={() => setMade(null)}>{t("hooks.stored")}</button></div>
    </div>}
    <div className="setcard">
      <p className="setnote hook-intro">{t("hooks.help")}</p>
      {view.hooks.map((h) => (
        <Fold key={h.name} title={h.name} warn={h.last !== undefined && isRefused(h.last.outcome)} value={h.last ? `${t(OUTCOME[h.last.outcome])} · ${relTime(Date.parse(h.last.at), lang)}` : t("hooks.never")}>
          <Details hook={h} busy={busy} here={view.here} onRotate={() => void rotate(h)} onRemove={() => void remove(h)} />
        </Fold>
      ))}
      {view.hooks.length === 0 && <p className="setnote">{t("hooks.none")}</p>}
    </div>
    {view.here ? <form className="setcard" onSubmit={add}>
      <p className="sethead">{t("hooks.new")}</p>
      <div className="hook-form">
        <label className="gw-field">{t("hooks.name")}<input className="field" value={name} onChange={(e) => setName(e.target.value)} placeholder="my-repo" autoCapitalize="none" autoComplete="off" spellCheck={false} /></label>
        <label className="gw-field">{t("hooks.sender")}<select className="setselect" value={form} onChange={(e) => setForm(e.target.value === "github" ? "github" : "standard")}>
          <option value="github">GitHub</option>
          <option value="standard">{t("hooks.senderOther")}</option>
        </select></label>
        <label className="gw-field">{t("hooks.event")}<input className="field" value={event} onChange={(e) => setEvent(e.target.value)} placeholder={`hooks/${name.trim() || "my-repo"}`} autoCapitalize="none" autoComplete="off" spellCheck={false} /></label>
        <p className="setnote">{t("hooks.eventHelp")}</p>
      </div>
      <div className="setbtns"><button type="submit" className="btn2 primary" disabled={busy || !name.trim()}>{t("hooks.create")}</button></div>
    </form> : <p className="setnote">{t("hooks.atComputer")}</p>}
    {error && <p className="setnote err" role="alert">{error}</p>}
    {dialog}
  </>;
}
