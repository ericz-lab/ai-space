/**
 * Settings › This Computer's Space (src/main/features/local-space.ts): the Server on this
 * computer, managed by the client when it runs from the client's own release; read-only, with the
 * reason, when it runs from a source checkout or is not the client's.
 */
import { useEffect, useState } from "react";
import type { Key } from "../../shared/i18n.ts";
import { LOCAL_LOADING, type LocalSpaceView, localControls } from "../../shared/local-space.ts";
import { space, useShell } from "./bridge.ts";
import { IconComputer } from "./icons.tsx";

export const LocalSpaceIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="1.8" y="2.6" width="12.4" height="8.4" rx="1.4" />
    <path d="M5.6 13.6H10.4M8 11V13.6" />
  </svg>
);

const ACTION: Record<NonNullable<LocalSpaceView["action"]>, Key> = { start: "localStarting", stop: "localStopping", restart: "localRestarting", uninstall: "localUninstalling" };

export function LocalSpacePrefs() {
  const { s, w } = useShell();
  const v = (s.features["local-space"] as LocalSpaceView | undefined) ?? LOCAL_LOADING;
  const [confirm, setConfirm] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => {
    void space.invoke("localSpace.refresh");
  }, []);
  const can = localControls(v);
  const managed = v.kind === "managed";
  const status = v.loading ? w.t("localChecking") : v.action ? w.t(ACTION[v.action]) : v.kind === "none" ? w.t("localNotInstalled") : w.t(v.running ? "localIsRunning" : v.silent ? "localIsSilent" : "localIsStopped");
  const openLogs = async () => {
    const r = await space.invoke("localSpace.openLogs");
    setNote(r.ok ? (r.data.copied ? w.t("localLogsCopied", { cmd: r.data.copied }) : null) : r.error);
  };

  let ownership: { title: Key; body: Key } | undefined;
  if (v.kind === "source") ownership = { title: "localSourceTitle", body: "localSourceBody" };
  else if (v.kind === "unknown") ownership = { title: "localUnknownTitle", body: "localUnknownBody" };
  else if (v.kind === "foreign") ownership = { title: "localForeignTitle", body: "localForeignBody" };
  const vars = { location: v.location ?? "?", workspace: v.workspace ?? "?", port: v.port ?? "?", v: v.bundled ?? "?" };

  return (
    <>
      <p className="setnote dk-lead">{w.t("localSpaceLead")}</p>
      <div className="setcard">
        <div className="setrow dk-conn">
          <span className="dk-local-icon">
            <IconComputer />
          </span>
          <span className="dk-conn-text">
            <b>
              {w.t("localStatus")}
              <em className={`dk-badge-soft dk-local-${v.loading || v.action ? "busy" : v.running ? "on" : "off"}`}>{status}</em>
            </b>
            {v.version && <small>{`${w.t("localVersion")} ${v.version}`}</small>}
          </span>
          {managed && (
            <span className="dk-conn-actions">
              {can.start && (
                <button className="btn2 primary" onClick={() => void space.invoke("localSpace.start")}>
                  {w.t("localStart")}
                </button>
              )}
              {can.restart && (
                <button className="btn2" onClick={() => void space.invoke("localSpace.restart")}>
                  {w.t("localRestart")}
                </button>
              )}
              {can.stop && (
                <button className="btn2" onClick={() => void space.invoke("localSpace.stop")}>
                  {w.t("localStop")}
                </button>
              )}
            </span>
          )}
        </div>
        {v.location && (
          <div className="setrow dk-kv">
            {w.t("localLocation")}
            <code>{v.location}</code>
          </div>
        )}
        {v.workspace && (
          <div className="setrow dk-kv">
            {w.t("localWorkspace")}
            <code>{v.workspace}</code>
          </div>
        )}
        {v.port !== undefined && v.kind !== "none" && (
          <div className="setrow dk-kv">
            {w.t("localPort")}
            <code>{v.port}</code>
          </div>
        )}
        {v.logs && (
          <button className="setrow setlink" onClick={() => void openLogs()}>
            {w.t("localOpenLogs")}
            <span aria-hidden="true">›</span>
          </button>
        )}
        {v.error && (
          <p className="form-err" role="alert">
            {v.error}
          </p>
        )}
        {note && <p className="setnote">{note}</p>}
      </div>

      {ownership && (
        <div className="setcard">
          <div className="dk-local-msg">
            <b>{w.t(ownership.title)}</b>
            <p className="setnote">{w.t(ownership.body, vars)}</p>
          </div>
        </div>
      )}

      {v.kind === "none" && !v.loading && (
        <div className="setcard">
          <div className="dk-local-msg">
            <p className="setnote">{v.bundled ? `${w.t("localNoneBody")} ${w.t("localInstallBody", vars)}` : w.t("localNoneNoPayload")}</p>
            {can.install && (
              <div className="actions">
                <button className="btn2 primary" onClick={() => void space.invoke("localSpace.install")}>
                  {w.t("localInstall")}
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {managed && (
        <div className="setcard">
          <div className="setrow dk-conn">
            <span className="dk-conn-text">
              <b>{w.t("localUpdate")}</b>
              <small className="dk-wrap">{updateText(w.t, v)}</small>
            </span>
            {can.update && (
              <span className="dk-conn-actions">
                <button className="btn2 primary" onClick={() => void space.invoke("localSpace.update")}>
                  {w.t("localUpdateNow")}
                </button>
              </span>
            )}
          </div>
          <p className="setnote">{w.t("localUpdateBody")}</p>
        </div>
      )}

      {managed && (
        <div className="setcard">
          <button className="setrow setlink dk-danger" disabled={!can.uninstall} onClick={() => setConfirm(true)}>
            {w.t("localUninstall")}
            <span aria-hidden="true">›</span>
          </button>
        </div>
      )}

      {confirm && (
        <div className="overlay dk-overlay" onClick={() => setConfirm(false)}>
          <div className="modal" role="alertdialog" aria-label={w.t("localUninstallTitle")} onClick={(e) => e.stopPropagation()}>
            <h3>{w.t("localUninstallTitle")}</h3>
            <p className="dk-card-body">{w.t("localUninstallBody", vars)}</p>
            <div className="actions">
              <button className="btn2" onClick={() => setConfirm(false)}>
                {w.p("common.cancel")}
              </button>
              <button
                className="btn2 danger"
                onClick={() => {
                  setConfirm(false);
                  void space.invoke("localSpace.uninstall");
                }}
              >
                {w.t("localUninstallConfirm")}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function updateText(t: ReturnType<typeof useShell>["w"]["t"], v: LocalSpaceView): string {
  const u = v.update;
  if (u.state === "available") return t("localUpdateAvailable", { v: u.version });
  if (u.state === "deferred") return t("localUpdateDeferred", { v: u.version, items: u.items.join(", ") || "?" });
  if (u.state === "updating") return t("localUpdating", { v: u.version });
  if (u.state === "failed") return t("localUpdateFailed", { v: u.version, error: u.error });
  return t("localUpToDate");
}
