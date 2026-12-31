import { dateTime } from "./format.ts";
import { useCallback, useEffect, useState } from "react";
import { getJson, sendJson } from "./api.ts";
import { useDirectHref } from "./direct.ts";
import { useLang } from "./i18n.ts";
import { pollWhileVisible } from "./poll.ts";
import { requestId } from "./request-id.ts";
import { Loading } from "./States.tsx";
import { stored } from "./storage.ts";
import { useConfirm } from "./Window.tsx";

type Runtime = { state: string; kind: string; mode?: string; declaredMode?: string; unit?: string; pid?: number; startedAt?: string; error?: string };
type App = { app: string; title: string; version: string; url: string; page?: boolean; state?: string; runtime?: Runtime; offline?: { features: string[]; online: string[] }; sourceIncluded?: boolean };
/** `shareable`: what a grant can name here, installed packages and spec-1 apps with a service (`page: false`, API only). */
type Catalogue = { spaceId: string; apps: App[]; shareable?: { app: string; title: string; page: boolean }[]; remotes: { connectionId: string; spaceId: string; available: boolean; apps: App[] }[] };
/** What this Space lets the other do through its peer API (docs/app-packages.md#peer-scopes); kept in this order, as the server does. */
const SCOPES = ["panel", "agents", "events", "model", "tasks", "terminal", "desktop", "browser", "apps", "memory", "pages", "manage"] as const;
type PeerState = "peer" | "no-panel" | "shadowed" | "reserved" | "invalid-name";
type Connection = {
  id: string; remoteSpaceId: string; direction: string; apps: string[]; enabled: boolean; connected: boolean;
  scopes?: string[]; fullTrust?: boolean; alias?: string | null; remoteName?: string | null;
  /** Same-app access: the other Space's copies of this Space's apps reach them on their counterpart paths (docs/cross-machine.md#apps-that-find-themselves). */
  sameApp?: boolean;
  /** Whether the other Space shows here as a peer, from the connections list. */
  peer?: { name: string; state: PeerState };
  /** Set when the endpoint is a node of the mesh (docs/mesh.md#connections-over-the-mesh); `path` when the client knows it. */
  mesh?: { node: string; path?: "direct" | "relay" | "idle" };
  /** An outgoing connection's fallback endpoint, and which of the two its channel is on while it is up. */
  fallback?: string | null; via?: "endpoint" | "fallback";
};
type Operation = { id: string; app: string; version: string; state: string };

/** Another Space by the name people gave it, then its own, then the peer's; its id only as the last resort. */
const spaceName = (c: Connection | undefined, id: string) => c?.alias || c?.remoteName || c?.peer?.name || id.slice(0, 8);

export default function Packages({ onChange }: { onChange?: () => void }) {
  const { lang, t } = useLang();
  const direct = useDirectHref();
  // Every "are you sure" is the panel's own dialog, never the browser's confirm().
  const { ask, dialog } = useConfirm();
  /** Runs `work` once the person said yes. */
  const sure = (q: Parameters<typeof ask>[0], work: () => unknown) => void ask(q).then((ok) => { if (ok) void work(); });
  // The section has a page of its own, so its rows start shown (as the Status section's do).
  const [open, setOpen] = useState(true), [data, setData] = useState<Catalogue | null>(null);
  const [connections, setConnections] = useState<Connection[]>([]), [operations, setOperations] = useState<Operation[]>([]);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [file, setFile] = useState<File | null>(null), [unsigned, setUnsigned] = useState(false), [upgrade, setUpgrade] = useState(false);
  const [direction, setDirection] = useState("outgoing"), [remote, setRemote] = useState(""), [endpoint, setEndpoint] = useState(""), [credential, setCredential] = useState("");
  const [invite, setInvite] = useState("");
  const [pending, setPending] = useState<{ id: string; upgrade: boolean } | null>(() => {
    const saved = stored.getJson("package-operation");
    return saved && typeof saved === "object" ? (saved as { id: string; upgrade: boolean }) : null;
  });
  const [progress, setProgress] = useState("");
  const remember = (operation: { id: string; upgrade: boolean } | null) => {
    setPending(operation);
    if (operation) stored.setJson("package-operation", operation); else stored.remove("package-operation");
  };
  const load = useCallback(async () => {
    const [catalogue, peers, packages] = await Promise.all([
      getJson<Catalogue>("/api/panel/package-catalogue"),
      getJson<{ connections: Connection[] }>("/api/panel/connections"),
      getJson<{ operations: Operation[] }>("/api/panel/packages"),
    ]);
    setData(catalogue); setConnections(peers.connections); setOperations(packages.operations);
  }, []);
  useEffect(() => { if (open) void load().catch((e: Error) => setError(e.message)); }, [open, load]);
  useEffect(() => {
    if (!open || !pending || busy) return;
    let active = true;
    const check = async () => {
      try {
        const rows = pending.upgrade ? (await getJson<{ changes: { id: string; state: string }[] }>("/api/panel/packages/changes")).changes : (await getJson<{ operations: Operation[] }>("/api/panel/packages")).operations;
        if (!active) return;
        const operation = rows.find((o) => o.id === pending.id);
        setProgress(operation ? t(`packages.state.${operation.state}` as Parameters<typeof t>[0]) : t("packages.notRecorded"));
        if (operation && !["pending", "installing"].includes(operation.state)) { remember(null); await load(); }
      } catch (e) { if (active) setError((e as Error).message); }
    };
    void check(); const stop = pollWhileVisible(check, 3000);
    return () => { active = false; stop(); };
  }, [open, pending, busy, load, t]);
  const act = async (work: () => Promise<unknown>) => {
    setBusy(true); setError("");
    try { await work(); await load(); onChange?.(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  const upload = async () => {
    if (!file || pending) return;
    const operation = { id: requestId(), upgrade }; remember(operation);
    setProgress(t("packages.working"));
    const response = await fetch("/api/panel/packages", { method: "POST", body: file, headers: { "content-type": "application/octet-stream", "idempotency-key": operation.id, ...(unsigned ? { "x-space-allow-unsigned": "true" } : {}), ...(upgrade ? { "x-space-upgrade": "true" } : {}) } });
    const result = await response.json() as { ok: boolean; error?: string; change?: { error?: string; state?: string }; operation?: { error?: string; state?: string } };
    const state = result.change?.state ?? result.operation?.state;
    if (state && !["pending", "installing"].includes(state)) remember(null);
    setProgress("");
    if (!response.ok || !result.ok) throw new Error(result.error ?? result.change?.error ?? result.operation?.error ?? t("packages.failed"));
    setFile(null);
  };
  const cards = (apps: App[], local: boolean) => apps.map((a) => (
    <div className="package-card" key={a.app}>
      <div className="package-line"><b>{a.title}</b><span>{a.version}</span>{a.page !== false && <a href={a.url ? direct(a.url) : a.url} target="_blank" rel="noopener noreferrer">{t("packages.open")}</a>}</div>
      {a.offline && <p className="setnote">{t("packages.offline")}: {a.offline.features.join(" · ") || t("packages.none")}<br />{t("packages.online")}: {a.offline.online.join(" · ") || t("packages.none")}</p>}
      {local && <>
        <p className="setnote">{t(`packages.runtime.${a.state ?? "unavailable"}` as Parameters<typeof t>[0])}
          {a.runtime?.pid ? <> · {t("packages.runtime.pid")} {a.runtime.pid}</> : null}
          {a.runtime?.startedAt ? <> · {t("packages.runtime.since")} {dateTime(a.runtime.startedAt, lang)}</> : null}
          {a.runtime?.unit ? <><br />{t("packages.runtime.unit")}: {a.runtime.unit}</> : null}
          {a.runtime?.error && a.state !== "running" ? <><br />{a.runtime.error}</> : null}</p>
        {a.runtime?.kind === "process" && <div className="package-line">
          {a.state === "running" || a.state === "starting"
            ? <button className="btn2 sm" disabled={busy} onClick={() => sure({ title: t("packages.stopTitle"), body: t("packages.stopConfirm"), confirmLabel: t("packages.stop"), danger: true }, () => act(() => sendJson("POST", `/api/panel/packages/apps/${a.app}/runtime`, { action: "stop" })))}>{t("packages.stop")}</button>
            : <button className="btn2 sm" disabled={busy || a.state === "paused" || a.state === "archived"} onClick={() => void act(() => sendJson("POST", `/api/panel/packages/apps/${a.app}/runtime`, { action: "start" }))}>{t("packages.start")}</button>}
          <button className="btn2 sm" disabled={busy || a.state === "paused" || a.state === "archived"} onClick={() => void act(() => sendJson("POST", `/api/panel/packages/apps/${a.app}/runtime`, { action: "restart" }))}>{t("packages.restart")}</button>
          <select className="setselect" aria-label={t("packages.mode")} disabled={busy} value={a.runtime.mode} onChange={(e) => {
            const mode = e.target.value === a.runtime!.declaredMode ? "default" : e.target.value;
            void act(() => sendJson("POST", `/api/panel/packages/apps/${a.app}/runtime`, { mode }));
          }}>
            {(["on-demand", "background", "standalone"] as const).map((m) => <option key={m} value={m}>{t(`packages.mode.${m}`)}{m === a.runtime!.declaredMode ? ` (${t("packages.mode.declared")})` : ""}</option>)}
          </select>
        </div>}
        <p className="setnote">{t(a.sourceIncluded ? "packages.sourceYes" : "packages.sourceNo")}</p>
        <div className="package-line">
          <select className="setselect" aria-label={t("packages.rollback")} disabled={busy} defaultValue="" onChange={(e) => {
            const operationId = e.target.value; e.target.value = "";
            if (operationId) sure({ title: t("packages.rollbackTitle"), body: t("packages.rollbackConfirm"), confirmLabel: t("packages.rollback") }, () => act(() => sendJson("POST", `/api/panel/packages/apps/${a.app}/rollback`, { operationId })));
          }}>
            <option value="">{t("packages.rollback")}</option>
            {operations.filter((o) => o.app === a.app && o.state === "retired").map((o) => <option key={o.id} value={o.id}>{o.version} · {o.id.slice(0, 8)}</option>)}
          </select>
          <button className="btn2 sm" disabled={busy} onClick={() => sure({ title: t("packages.removeTitle"), body: t("packages.removeConfirm"), confirmLabel: t("packages.remove"), danger: true }, () => act(() => sendJson("DELETE", `/api/panel/packages/apps/${a.app}`)))}>{t("packages.remove")}</button>
        </div>
      </>}
    </div>
  ));
  return <>
    <button className="setrow setlink" aria-expanded={open} onClick={() => setOpen(!open)}><span>{t("packages.manage")}</span><span className={`setchev${open ? " open" : ""}`}>›</span></button>
    {open && <div className="package-settings">
      {error && <p role="alert" className="setnote err">{error}</p>}
      {pending && <div className="package-card"><p className="setnote" title={pending.id}>{progress || t("packages.uncertain")}</p><button className="btn2 sm" disabled={busy} onClick={() => void act(async () => {
        const list = pending.upgrade ? (await getJson<{ changes: { id: string; state: string }[] }>("/api/panel/packages/changes")).changes : (await getJson<{ operations: Operation[] }>("/api/panel/packages")).operations;
        const operation = list.find((o) => o.id === pending.id);
        if (!operation) { setProgress(t("packages.notRecorded")); return; }
        setProgress(t(`packages.state.${operation.state}` as Parameters<typeof t>[0]));
        if (!["installing", "pending"].includes(operation.state)) remember(null);
      })}>{t("packages.checkOperation")}</button><button className="btn2 sm" disabled={busy} onClick={() => sure({ title: t("packages.dismissTitle"), body: t("packages.dismissConfirm"), confirmLabel: t("packages.dismiss") }, () => remember(null))}>{t("packages.dismiss")}</button></div>}
      <form onSubmit={(e) => { e.preventDefault(); void act(upload); }}>
        <label>{t("packages.file")}<input type="file" accept=".spaceapp" disabled={busy} onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></label>
        <label><input type="checkbox" checked={upgrade} onChange={(e) => setUpgrade(e.target.checked)} />{t("packages.upgrade")}</label>
        <label><input type="checkbox" checked={unsigned} onChange={(e) => setUnsigned(e.target.checked)} />{t("packages.unsigned")}</label>
        <button className="btn2 sm" type="submit" disabled={busy || !file || !!pending}>{t(busy ? "common.loading" : "packages.install")}</button>
      </form>
      <p className="sethead sub">{t("packages.local")}</p>
      {data ? <><p className="setnote">{t("packages.identity")}: {data.spaceId}</p>{cards(data.apps, true)}</> : <Loading small />}
      <p className="sethead sub">{t("packages.remote")}</p>
      {data?.remotes.map((r) => <div key={r.connectionId}><p className="setnote" title={r.spaceId}>{spaceName(connections.find((c) => c.id === r.connectionId), r.spaceId)} · {t(r.available ? "status.up" : "status.down")}</p>{cards(r.apps, false)}</div>)}
      <p className="sethead sub">{t("packages.connections")}</p>
      <p className="setnote">{t("packages.grantHint")}</p>
      {connections.map((c) => <div className="package-card" key={c.id}>
        <p className="setnote" title={c.remoteSpaceId}><b>{spaceName(c, c.remoteSpaceId)}</b> · {t(c.connected ? "status.up" : "status.down")}{c.via === "fallback" && c.fallback && <span title={t("packages.viaFallbackHint", { host: new URL(c.fallback).host })}> · {t("packages.viaFallback", { host: new URL(c.fallback).host })}</span>}{c.mesh && <span title={t("packages.viaMeshHint", { node: c.mesh.node })}> · {t(c.mesh.path === "direct" ? "packages.viaMeshDirect" : c.mesh.path === "relay" ? "packages.viaMeshRelay" : "packages.viaMesh")}</span>}</p>
        <label><input type="checkbox" checked={c.enabled} disabled={busy} onChange={(e) => void act(() => sendJson("PATCH", `/api/panel/connections/${c.id}`, { enabled: e.target.checked }))} />{t("packages.connected")}</label>
        {(data?.shareable ?? data?.apps.map((a) => ({ app: a.app, title: a.title, page: a.page !== false })))?.map((a) => <label key={a.app}><input type="checkbox" disabled={busy} checked={c.apps.includes(a.app)} onChange={(e) => void act(() => sendJson("PATCH", `/api/panel/connections/${c.id}`, { apps: e.target.checked ? [...c.apps, a.app] : c.apps.filter((v) => v !== a.app) }))} />{a.title}{!a.page && <> · {t("packages.apiOnly")}</>}</label>)}
        <label><input type="checkbox" disabled={busy} checked={!!c.sameApp} onChange={(e) => void act(() => sendJson("PATCH", `/api/panel/connections/${c.id}`, { sameApp: e.target.checked }))} />{t("packages.sameApp")}</label>
        <p className="setnote">{t("packages.sameAppHint")}</p>
        {c.peer && <p className="setnote">{t(`packages.peer.${c.peer.state}`, { name: c.peer.name })}</p>}
        <form className="package-line" onSubmit={(e) => {
          e.preventDefault();
          const value = String(new FormData(e.currentTarget).get("alias") ?? "").trim();
          void act(() => sendJson("PATCH", `/api/panel/connections/${c.id}`, { alias: value || null }));
        }}>
          <label>{t("packages.alias")}<input className="field sm" name="alias" key={c.alias ?? ""} defaultValue={c.alias ?? ""} placeholder={c.remoteName ?? c.remoteSpaceId.slice(0, 8)} disabled={busy} /></label>
          <button className="btn2 sm" type="submit" disabled={busy}>{t("common.save")}</button>
        </form>
        <p className="setnote">{t("packages.aliasHint")}</p>
        <p className="setnote"><b>{t("packages.peerAccess")}</b><br />{t("packages.peerAccessHint")}</p>
        <label><input type="checkbox" disabled={busy} checked={!!c.fullTrust} onChange={(e) => {
          const on = e.target.checked;
          const set = () => act(() => sendJson("PATCH", `/api/panel/connections/${c.id}`, { fullTrust: on }));
          if (!on) return void set();
          sure({ title: t("packages.fullTrustTitle"), body: t("packages.fullTrustConfirm"), confirmLabel: t("packages.fullTrustGrant"), danger: true }, () => set());
        }} />{t("packages.fullTrust")}</label>
        <p className="setnote" role="note">{t("packages.fullTrustWarning")}</p>
        {/* Under full trust every scope is granted; the ticks below are kept for when it is turned off. */}
        {SCOPES.map((s) => <label key={s}><input type="checkbox" disabled={busy || !!c.fullTrust} checked={!!c.fullTrust || (c.scopes ?? []).includes(s)} onChange={(e) => {
          const now = c.scopes ?? [];
          const next = e.target.checked ? SCOPES.filter((x) => x === s || now.includes(x)) : now.filter((x) => x !== s);
          void act(() => sendJson("PATCH", `/api/panel/connections/${c.id}`, { scopes: next }));
        }} />{t(`packages.scope.${s}`)}</label>)}
        <button className="btn2 sm" disabled={busy} onClick={() => sure({ title: t("packages.removeConnectionTitle"), body: t("packages.removeConnectionConfirm"), confirmLabel: t("packages.removeConnection"), danger: true }, () => act(() => sendJson("DELETE", `/api/panel/connections/${c.id}`)))}>{t("packages.removeConnection")}</button>
      </div>)}
      <form onSubmit={(e) => { e.preventDefault(); void act(async () => {
        const result = await sendJson<{ token?: string }>("POST", "/api/panel/connections", { remoteSpaceId: remote.trim(), direction, apps: [], ...(direction === "outgoing" ? { url: endpoint.trim(), tokenEnv: credential.trim() } : {}) });
        setInvite(result.token ?? "");
      }); }}>
        <label>{t("packages.direction")}<select className="setselect" value={direction} onChange={(e) => setDirection(e.target.value)}><option value="outgoing">{t("packages.connectHub")}</option><option value="incoming">{t("packages.acceptPeer")}</option></select></label>
        <label>{t("packages.remoteId")}<input className="field sm" required value={remote} onChange={(e) => setRemote(e.target.value)} /></label>
        {direction === "outgoing" && <><label>{t("packages.endpoint")}<input className="field sm" required type="url" value={endpoint} onChange={(e) => setEndpoint(e.target.value)} /></label><label>{t("packages.credential")}<input className="field sm" required value={credential} onChange={(e) => setCredential(e.target.value)} /></label></>}
        <button className="btn2 sm" disabled={busy}>{t("packages.addConnection")}</button>
      </form>
      {invite && <label>{t("packages.invite")}<textarea className="field sm" readOnly value={invite} /><button className="btn2 sm" onClick={() => setInvite("")}>{t("common.close")}</button></label>}
    </div>}
    {dialog}
  </>;
}
