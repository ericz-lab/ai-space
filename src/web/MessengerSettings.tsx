import { type FormEvent, useCallback, useEffect, useState } from "react";
import type { ConnectionState, Ignored, MessengerView, MessengersView, PersonView } from "../space/messengers/types.ts";
import { getJson, sendJson } from "./api.ts";
import Fold from "./Fold.tsx";
import { relTime } from "./format.ts";
import { CopyLine } from "./HookSettings.tsx";
import { type Key, useLang } from "./i18n.ts";
import { Loading } from "./States.tsx";
import { useConfirm } from "./Window.tsx";

/**
 * Settings → Chat apps (docs/messengers.md): the Feishu app this Space listens to, and the people who may talk to an
 * agent through it. Through remote access it only shows them.
 */

type Agents = MessengersView["agents"];
type Code = { name: string; code: string; expiresAt: string };

const APP = "/api/messengers/feishu";
const personAt = (name: string) => `${APP}/people/${encodeURIComponent(name)}`;
const CONSOLE = "https://open.feishu.cn/app";
const STATE: Record<ConnectionState, Key> = { off: "chatapps.state.off", connecting: "chatapps.state.connecting", ready: "chatapps.state.ready", refused: "chatapps.state.refused", offline: "chatapps.state.offline" };
const IGNORED: Record<Ignored, Key> = { stranger: "chatapps.ignored.stranger", group: "chatapps.ignored.group", bot: "chatapps.ignored.bot" };
const STEPS: Key[] = ["chatapps.step.create", "chatapps.step.key", "chatapps.step.bot", "chatapps.step.scopes", "chatapps.step.event", "chatapps.step.publish", "chatapps.step.bind"];

function Steps() {
  const { t } = useLang();
  return <>
    <ol className="chatapps-steps">{STEPS.map((k) => <li key={k}>{t(k)}</li>)}</ol>
    <p className="setnote"><a className="chatapps-link" href={CONSOLE} target="_blank" rel="noreferrer">{t("chatapps.console")}</a></p>
  </>;
}

function AgentSelect({ agents, value, disabled, onChange }: { agents: Agents; value: string; disabled?: boolean; onChange: (id: string) => void }) {
  return (
    <select className="setselect" value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
      {!agents.some((a) => a.id === value) && <option value={value}>{value}</option>}
      {agents.map((a) => <option key={a.id} value={a.id}>{a.title}</option>)}
    </select>
  );
}

function Person({ person, agents, busy, here, onChange, onRemove }: { person: PersonView; agents: Agents; busy: boolean; here: boolean; onChange: (patch: { agent?: string; approve?: boolean }) => void; onRemove: () => void }) {
  const { t } = useLang();
  const off = busy || !here;
  return <>
    <label className="setrow">{t("chatapps.agent")}<AgentSelect agents={agents} value={person.agent} disabled={off} onChange={(agent) => onChange({ agent })} /></label>
    <label className="setrow">{t("chatapps.approve")}<input type="checkbox" role="switch" checked={person.approve} disabled={off} onChange={() => onChange({ approve: !person.approve })} /></label>
    <p className="setnote">{t("chatapps.approveHelp")}</p>
    {person.conversation && <p className="setnote"><a className="chatapps-link" href={person.conversation}>{t("chatapps.conversation")}</a></p>}
    {here && <div className="setbtns"><button className="btn2 danger" disabled={busy} onClick={onRemove}>{t("chatapps.remove")}</button></div>}
  </>;
}

export default function MessengerSettings() {
  const { lang, t } = useLang();
  const [view, setView] = useState<MessengersView | null>(null);
  const [unread, setUnread] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [appId, setAppId] = useState("");
  const [secret, setSecret] = useState("");
  const [name, setName] = useState("");
  const [agent, setAgent] = useState("space/assistant");
  const [code, setCode] = useState<Code | null>(null);
  const { ask, dialog } = useConfirm();

  const load = useCallback(() => getJson<MessengersView>("/api/messengers").then(setView, (e) => setUnread((e as Error).message)), []);
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 3000);
    return () => clearInterval(timer);
  }, [load]);

  const act = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try { await work(); await load(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const connect = (e: FormEvent) => {
    e.preventDefault();
    void act(async () => {
      await sendJson("POST", APP, { appId: appId.trim(), appSecret: secret.trim() });
      setAppId("");
      setSecret("");
    });
  };
  const disconnect = async () => {
    if (await ask({ title: t("chatapps.disconnectTitle"), body: t("chatapps.disconnectBody"), confirmLabel: t("chatapps.disconnect"), danger: true })) await act(() => sendJson("DELETE", APP));
  };
  const add = (e: FormEvent) => {
    e.preventDefault();
    void act(async () => {
      const made = await sendJson<{ code: string; expiresAt: string }>("POST", `${APP}/people`, { name: name.trim(), agent });
      setCode({ name: name.trim(), code: made.code, expiresAt: made.expiresAt });
      setName("");
    });
  };
  const remove = async (p: PersonView) => {
    if (await ask({ title: t("chatapps.removeTitle", { name: p.name }), body: t("chatapps.removeBody"), confirmLabel: t("chatapps.remove"), danger: true })) await act(() => sendJson("DELETE", personAt(p.name)));
  };

  const m: MessengerView | undefined = view?.messengers[0];
  if (!view || !m) return unread ? <p className="setnote err" role="alert">{t("common.loadFailed", { error: unread })}</p> : <Loading />;
  // The code is over once its person is there, or its time.
  const open = code && m.waiting.some((w) => w.name === code.name) ? code : null;
  const troubled = m.connection.state === "refused" || m.connection.state === "offline";
  return <>
    <div className="setcard">
      <p className="setnote hook-intro">{t("chatapps.help")}</p>
      {m.appId ? <Fold title={t("chatapps.feishu")} warn={troubled} value={t(STATE[m.connection.state])}>
        {m.connection.problem && <p className="setnote warn" role="status">{t("chatapps.problem", { problem: m.connection.problem })}</p>}
        <p className="setnote">App ID <code>{m.appId}</code></p>
        {m.fixed && <p className="setnote">{t("chatapps.fixed")}</p>}
        {view.here && !m.fixed && <div className="setbtns"><button className="btn2 danger" disabled={busy} onClick={() => void disconnect()}>{t("chatapps.disconnect")}</button></div>}
      </Fold> : <p className="setnote">{t("chatapps.none")}</p>}
      <Fold title={t("chatapps.steps")} value=""><Steps /></Fold>
    </div>
    {!m.appId && view.here && <form className="setcard" onSubmit={connect}>
      <p className="sethead">{t("chatapps.connectTitle")}</p>
      <div className="hook-form">
        <label className="gw-field">App ID<input className="field" value={appId} onChange={(e) => setAppId(e.target.value)} placeholder="cli_…" autoCapitalize="none" autoComplete="off" spellCheck={false} /></label>
        <label className="gw-field">App Secret<input className="field" type="password" value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="off" /></label>
      </div>
      <div className="setbtns"><button type="submit" className="btn2 primary" disabled={busy || !appId.trim() || !secret.trim()}>{t("chatapps.connect")}</button></div>
    </form>}
    {m.appId && <div className="setcard">
      <p className="sethead">{t("chatapps.people")}</p>
      {m.people.map((p) => (
        <Fold key={p.name} title={p.name} value={p.lastAt ? t("chatapps.last", { time: relTime(Date.parse(p.lastAt), lang) }) : t("chatapps.never")}>
          <Person person={p} agents={view.agents} busy={busy} here={view.here} onChange={(patch) => void act(() => sendJson("PATCH", personAt(p.name), patch))} onRemove={() => void remove(p)} />
        </Fold>
      ))}
      {m.people.length === 0 && <p className="setnote">{t("chatapps.nobody")}</p>}
      {m.ignored.length > 0 && <p className="setnote">{t("chatapps.ignored")} {m.ignored.map((i) => t(IGNORED[i.reason], { n: i.count })).join(" · ")}</p>}
    </div>}
    {open && <div className="setcard" role="status">
      <p className="sethead">{t("chatapps.codeTitle", { name: open.name })}</p>
      <div className="hook-made">
        <CopyLine label={t("chatapps.code")} value={open.code} />
        <p className="setnote">{t("chatapps.codeHelp")}</p>
      </div>
    </div>}
    {m.appId && view.here && !open && <form className="setcard" onSubmit={add}>
      <p className="sethead">{t("chatapps.add")}</p>
      <div className="hook-form">
        <label className="gw-field">{t("chatapps.name")}<input className="field" value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" /></label>
        <label className="gw-field">{t("chatapps.agent")}<AgentSelect agents={view.agents} value={agent} onChange={setAgent} /></label>
        <p className="setnote">{t("chatapps.addHelp")}</p>
      </div>
      <div className="setbtns"><button type="submit" className="btn2 primary" disabled={busy || !name.trim()}>{t("chatapps.getCode")}</button></div>
    </form>}
    {!view.here && <p className="setnote">{t("chatapps.atComputer")}</p>}
    {error && <p className="setnote err" role="alert">{error}</p>}
    {dialog}
  </>;
}
