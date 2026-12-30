import { useCallback, useEffect, useState } from "react";
import { getJson, sendJson, type BackupInfo, type MachineCell, type ServiceInfo, type SpeechCell, type SpeechStatus } from "./api.ts";
import { fmtDuration, relTime, untilTime } from "./format.ts";
import { failureText } from "./call-trace.ts";
import { localized, useLang } from "./i18n.ts";
import { LOCALE, type Key } from "./messages.ts";
import { HEALTH, Icon, STATUS } from "./Tiles.tsx";
import { Refused } from "./live-stream.ts";
import { offlineLast } from "./offline-last.ts";
import { Loading, Notice } from "./States.tsx";
import { fmtCostOf } from "./Usage.tsx";

/** A node of the private network as `GET /api/mesh` gives it (src/space/mesh/status.ts). */
type MeshNode = { name: string; dnsName: string; addresses: string[]; online: boolean; os?: string; tags: string[]; path?: "direct" | "relay" | "idle"; relay?: string };
type MeshInfo = { available: boolean; self?: MeshNode; nodes: MeshNode[] };

/** The reads the tally rests on: without one of them nobody can say that all is well. */
type StatusRead = "services" | "runtimes" | "speech" | "backups";

/** The summary line's dot and word: the problems found, else what could not be read, and only then that all is well. */
export function statusTally(problems: number, unread: number): { cls: string; key: Key } {
  if (problems) return { cls: "down", key: "status.issues" };
  return unread ? { cls: "paused", key: "status.notAllRead" } : { cls: "ok", key: "status.allOk" };
}

/**
 * The status part of the settings, below what the watch found (OpsStatus.tsx, which has the machines): runtimes,
 * speech providers, services and backups fold into one summary line; the rows show when it is expanded. A
 * problem is a service that is down, a runtime
 * or speech provider something uses that cannot answer (docs/model-machines.md#status, docs/speech.md#status),
 * a speech configuration that does not load, or a backup that went stale.
 * Loaded each time the settings open so the health dots are fresh (the server caches probes for 15 s
 * and peer snapshots for their refresh period).
 */
export default function SettingsStatus() {
  const { lang, t } = useLang();
  // Services: every app that runs a process, with or without a page.
  const [services, setServices] = useState<{ services: ServiceInfo[] } | null>(null);
  // The reads whose last try failed, with why. What an earlier try gave stays shown.
  const [unread, setUnread] = useState<Partial<Record<StatusRead, string>>>({});
  const answered = useCallback((read: StatusRead, error?: unknown) => {
    setUnread(({ [read]: _, ...rest }) => (error === undefined ? rest : { ...rest, [read]: String((error as Error).message || error) }));
  }, []);
  const loadServices = useCallback(() => {
    getJson<{ services: ServiceInfo[] }>("/api/services")
      .then((d) => {
        setServices({ services: d.services || [] });
        answered("services");
      })
      .catch((e) => answered("services", e));
  }, [answered]);
  useEffect(loadServices, [loadServices]);
  // Start / stop / restart of a unit the space supervises (docs/supervision.md); one at a time per row.
  const [svcBusy, setSvcBusy] = useState<string | null>(null);
  const [svcError, setSvcError] = useState<string | null>(null);
  const controlService = async (app: string, action: "start" | "stop" | "restart") => {
    setSvcBusy(app);
    setSvcError(null);
    try {
      await sendJson("POST", `/api/apps/${encodeURIComponent(app)}/service`, { action });
    } catch (e) {
      setSvcError(`${app}: ${(e as Error).message}`);
    } finally {
      setSvcBusy(null);
      loadServices();
    }
  };
  // Every machine's runtimes: installed, signed in, limited, last answer.
  const [machines, setMachines] = useState<{ cells: MachineCell[]; serves: string[]; fallback: Record<string, string[]> } | null>(null);
  const loadMachines = useCallback(() => {
    getJson<{ machines?: MachineCell[]; servesPeers?: string[]; fallback?: Record<string, string[]> }>("/api/model/status")
      .then((d) => {
        setMachines({ cells: d.machines || [], serves: d.servesPeers || [], fallback: d.fallback || {} });
        answered("runtimes");
      })
      .catch((e) => answered("runtimes", e));
  }, [answered]);
  useEffect(loadMachines, [loadMachines]);
  // Speech providers (docs/speech.md#status): the same kind of cell, one per provider, beside the runtimes.
  const [speech, setSpeech] = useState<SpeechStatus | null>(null);
  const loadSpeech = useCallback(() => {
    getJson<SpeechStatus>("/api/speech")
      .then((d) => {
        setSpeech({ ...d, providers: d.providers || [], warnings: d.warnings || [] });
        answered("speech");
      })
      // An older Space has no /api/speech; the group then stays away.
      .catch((e) => (e instanceof Refused ? setSpeech(null) : answered("speech", e)));
  }, [answered]);
  useEffect(loadSpeech, [loadSpeech]);
  const [backups, setBackups] = useState<BackupInfo[] | null>(null);
  const [backupsOn, setBackupsOn] = useState(true);
  const loadBackups = useCallback(() => {
    getJson<{ enabled?: boolean; backups: BackupInfo[] }>("/api/backups")
      .then((d) => {
        setBackupsOn(d.enabled !== false);
        setBackups(d.backups || []);
        answered("backups");
      })
      .catch((e) => answered("backups", e));
  }, [answered]);
  useEffect(loadBackups, [loadBackups]);
  // This Space's running time across restarts (docs/usage.md#uptime); an older Space has no route and the row stays away.
  const [uptime, setUptime] = useState<{ currentMs: number; totalMs: number; firstStartedAt: string } | null>(null);
  useEffect(() => {
    getJson<{ uptime?: { currentMs: number; totalMs: number; firstStartedAt: string } }>("/api/space/uptime")
      .then((d) => setUptime(d.uptime ?? null))
      .catch(() => setUptime(null));
  }, []);
  // The private network (docs/mesh.md): shown only when this machine's mesh client runs; an older Space has no route.
  const [mesh, setMesh] = useState<MeshInfo | null>(null);
  useEffect(() => {
    getJson<MeshInfo>("/api/mesh")
      .then((d) => setMesh(d.available ? { ...d, nodes: d.nodes || [] } : null))
      .catch(() => setMesh(null));
  }, []);
  // The status section has a page of its own, so its rows start shown.
  const [statusOpen, setStatusOpen] = useState(true);
  const statusLoaded = (services !== null || unread.services !== undefined) && (backups !== null || unread.backups !== undefined);
  const problems = statusLoaded
    ? (services?.services.filter((s) => s.status === "active" && s.health === "down").length ?? 0) +
      (machines?.cells.filter((c) => c.problem).length ?? 0) +
      (speech?.providers.filter((c) => c.problem).length ?? 0) +
      (speech?.configError ? 1 : 0) +
      (backups?.filter((b) => b.stale && !b.retired).length ?? 0)
    : 0;
  const tally = statusTally(problems, Object.keys(unread).length);
  const statusSummary = statusLoaded
    ? [
        services ? t("settings.countServices", { n: services.services.length }) : "",
        backups && (backupsOn || backups.length) ? t("settings.countBackups", { n: backups.length }) : "",
        mesh ? t("settings.countMesh", { n: mesh.nodes.length + (mesh.self ? 1 : 0) }) : "",
        machines?.cells.length ? t("settings.countRuntimes", { n: machines.cells.length }) : "",
        speech?.providers.length ? t("settings.countSpeech", { n: speech.providers.length }) : "",
      ]
        .filter(Boolean)
        .join(" · ") || t("settings.status")
    : t("common.loading");
  const failure = (read: StatusRead, retry: () => void) =>
    unread[read] !== undefined && (
      <Notice tone="danger" action={{ label: t("common.retry"), onClick: retry }}>{t("common.loadFailed", { error: unread[read] })}</Notice>
    );
  return (
    <>
      {uptime && (
        <div className="setrow" title={t("settings.uptimeHint")}>
          <span className="svc-name">{t("settings.uptime", { current: fmtDuration(uptime.currentMs, lang), total: fmtDuration(uptime.totalMs, lang), since: new Date(uptime.firstStartedAt).toLocaleDateString(LOCALE[lang]) })}</span>
        </div>
      )}
      <button className="setrow setlink" aria-expanded={statusOpen} onClick={() => setStatusOpen((o) => !o)}>
        <span className="svc-name">{statusSummary}</span>
        {statusLoaded && (
          <span className={`status ${tally.cls}`}>
            <i />
            {t(tally.key, { n: problems })}
          </span>
        )}
        <span className={`setchev${statusOpen ? " open" : ""}`}>›</span>
      </button>
      {statusOpen && (
      <>
      {mesh && (
        <>
          <p className="sethead sub">{t("settings.mesh")}</p>
          {[...(mesh.self ? [mesh.self] : []), ...offlineLast(mesh.nodes, (n) => n.online)].map((n) => {
            const self = n === mesh.self;
            return (
              <div key={n.dnsName || n.name} className="svcrow" title={[n.dnsName, n.addresses.join(", "), [n.os, n.tags.join(", ")].filter(Boolean).join(" · "), n.relay ? `relay: ${n.relay}` : ""].filter(Boolean).join("\n")}>
                <span className="svc-ico">🕸</span>
                <span className="svc-name">{n.name}</span>
                <span className="svc-peer">{self ? t("settings.meshSelf") : n.addresses.find((a) => !a.includes(":")) ?? n.addresses[0] ?? ""}</span>
                {/* Online is the word for this machine; for another node it is how traffic goes now: direct, relayed or idle.
                    An offline node is grey, not red: a laptop or phone that sleeps is not a fault. Relayed is amber, worth a look. */}
                <span className={`status ${!n.online || n.path === "idle" ? "archived" : n.path === "relay" ? "paused" : "ok"}`}>
                  <i />
                  {!n.online ? t("mesh.offline") : self || !n.path ? t("status.up") : t(`mesh.${n.path}`)}
                </span>
              </div>
            );
          })}
        </>
      )}
      {unread.runtimes !== undefined && !machines?.cells.length && <p className="sethead sub">{t("settings.runtimes")}</p>}
      {machines && machines.cells.length > 0 && (
        <>
          <p className="sethead sub">{t("settings.runtimes")}</p>
          {machines.cells.map((c) => {
            const state = runtimeState(c, lang);
            return (
              <div
                key={`${c.machine}|${c.runtime}`}
                className="svcrow"
                title={[
                  c.kind,
                  c.detail ?? "",
                  c.lastOkAt ? t("runtimes.lastOk", { time: relTime(c.lastOkAt, lang) }) : "",
                  c.limitedUntil
                    ? c.restKind
                      ? `${t("runtimes.restUntil", { time: untilTime(c.limitedUntil, lang), cause: failureText(c.restKind, lang) })}${c.restSaid ? ` (${t("runtimes.restSaid")})` : ""}`
                      : t("runtimes.limitedUntil", { time: untilTime(c.limitedUntil, lang) })
                    : "",
                  c.lastErrorKind ? t("runtimes.lastErrorKind", { kind: failureText(c.lastErrorKind, lang) }) : "",
                  c.lastError ?? "",
                  c.used ? "" : t("runtimes.unused"),
                ]
                  .filter(Boolean)
                  .join("\n")}
              >
                <span className="svc-ico">🧠</span>
                <span className="svc-name">{c.runtime}</span>
                <span className="svc-peer">{c.machine || t("runtimes.thisMachine")}</span>
                {c.lastOkAt && <span className="svc-port">{relTime(c.lastOkAt, lang)}</span>}
                <span className={`status ${state.cls}`}>
                  <i />
                  {state.text ?? t(state.key)}
                </span>
              </div>
            );
          })}
          {Object.keys(machines.fallback).length > 0 && (
            <p className="setnote">{t("runtimes.fallback", { list: Object.entries(machines.fallback).map(([key, list]) => `${key} → ${list.join(", ")}`).join("; ") })}</p>
          )}
          {machines.serves.length > 0 && <p className="setnote">{t("runtimes.serves", { list: machines.serves.join(", ") })}</p>}
        </>
      )}
      {failure("runtimes", loadMachines)}
      {speech && (speech.providers.length > 0 || speech.configError) && (
        <>
          <p className="sethead sub">{t("settings.speech")}</p>
          {speech.configError && <p className="setnote">{t("speech.configError", { error: speech.configError })}</p>}
          {speech.providers.map((c) => {
            const state = speechState(c, lang);
            return (
              <div
                key={c.provider}
                className="svcrow"
                title={[
                  `${c.kind} · ${t(c.selfHosted ? "speech.selfHosted" : "speech.api")}`,
                  t("speech.can", { list: c.capabilities.join(", ") }),
                  c.roles.length ? t("speech.roles", { list: c.roles.join(", ") }) : t("runtimes.unused"),
                  c.off ?? "",
                  c.detail ?? "",
                  c.lastOkAt ? t("runtimes.lastOk", { time: relTime(c.lastOkAt, lang) }) : "",
                  c.limitedUntil
                    ? c.restKind
                      ? `${t("runtimes.restUntil", { time: untilTime(c.limitedUntil, lang), cause: failureText(c.restKind, lang) })}${c.restSaid ? ` (${t("runtimes.restSaid")})` : ""}`
                      : t("runtimes.limitedUntil", { time: untilTime(c.limitedUntil, lang) })
                    : "",
                  c.lastErrorKind ? t("runtimes.lastErrorKind", { kind: failureText(c.lastErrorKind, lang) }) : "",
                  c.lastError ?? "",
                ]
                  .filter(Boolean)
                  .join("\n")}
              >
                <span className="svc-ico">🎙</span>
                <span className="svc-name">{c.provider}</span>
                <span className="svc-peer">{c.where || t("runtimes.thisMachine")}</span>
                {c.lastOkAt && <span className="svc-port">{relTime(c.lastOkAt, lang)}</span>}
                <span className={`status ${state.cls}`}>
                  <i />
                  {state.text ?? t(state.key)}
                </span>
              </div>
            );
          })}
          {speech.providers.length > 0 && (
            <p className="setnote">
              {t("speech.defaults", { list: (["asr", "tts", "live"] as const).filter((r) => speech.default[r]).map((r) => `${r} → ${speech.default[r]}`).join("; ") })}
            </p>
          )}
          {Object.values(speech.fallback).some((l) => l && l.length) && (
            <p className="setnote">{t("runtimes.fallback", { list: Object.entries(speech.fallback).filter(([, l]) => l && l.length).map(([role, l]) => `${role} → ${(l ?? []).join(", ")}`).join("; ") })}</p>
          )}
          {speech.usage24h.calls > 0 && (
            <p className="setnote">
              {t("speech.usage24h", {
                calls: speech.usage24h.calls.toLocaleString(),
                minutes: (speech.usage24h.audioSeconds / 60).toFixed(1),
                chars: speech.usage24h.chars.toLocaleString(),
                cost: fmtCostOf(speech.usage24h, t),
              })}
            </p>
          )}
          {speech.warnings.map((w) => (
            <p key={w} className="setnote">{w}</p>
          ))}
        </>
      )}
      {unread.speech !== undefined && !speech && <p className="sethead sub">{t("settings.speech")}</p>}
      {failure("speech", loadSpeech)}
      <p className="sethead sub">{t("settings.services")}</p>
      {failure("services", loadServices)}
      {services === null ? (
        unread.services === undefined && <Loading small />
      ) : services.services.length ? (
        services.services.map((s) => {
          const unitProblem = s.supervision?.action === "conflict" || s.supervision?.action === "failed";
          const statusKey = unitProblem ? "services.unitProblem" : s.status === "active" ? HEALTH[s.health] : STATUS[s.status];
          const supervised = !s.peer && s.supervisor === "space" && s.status === "active";
          return (
          <div key={`${s.peer ?? ""}/${s.app}`} className="svcrow" title={`${s.peer ? `${s.peer}/` : ""}${s.app} · 127.0.0.1:${s.port}${s.supervisor ? ` · ${t(s.supervisor === "space" ? "services.bySpace" : "services.byOperator")}` : ""}${s.supervision ? ` · ${s.supervision.action}` : ""}${s.supervision?.error ? `\n${s.supervision.error}` : ""}${s.hidden ? ` · ${t("status.hidden")}` : ""}`}>
            <span className="svc-ico">
              <Icon icon={s.icon} fallback="📦" />
            </span>
            <span className="svc-name">{localized(lang, s).title}</span>
            {s.peer && <span className="svc-peer">{s.peer}</span>}
            <span className="svc-port">:{s.port}</span>
            {supervised && (
              <span className="svc-ctl">
                {/* Only what can do something now: no Start on a service that answers, no Stop on one that is down. */}
                {(["start", "stop", "restart"] as const).filter((a) => (a === "start" ? s.health !== "ok" : a === "stop" ? s.health !== "down" : true)).map((a) => (
                  <button key={a} type="button" disabled={svcBusy === s.app} title={t(`services.${a}`)} aria-label={t(`services.${a}`)} onClick={() => void controlService(s.app, a)}>
                    {a === "start" ? "▶" : a === "stop" ? "■" : "↻"}
                  </button>
                ))}
              </span>
            )}
            <span className={`status ${unitProblem ? "down" : s.status === "active" ? s.health : s.status}`}>
              <i />
              {statusKey ? t(statusKey) : "?"}
            </span>
          </div>
          );
        })
      ) : (
        <p className="setnote">{t("settings.noServices")}</p>
      )}
      {svcError && <p className="setnote err" role="alert">{svcError}</p>}
      <p className="sethead sub">{t("settings.backups")}</p>
      {failure("backups", loadBackups)}
      {backups === null ? (
        unread.backups === undefined && <Loading small />
      ) : backups.length ? (
        backups.map((b) => (
          <div
            key={b.app}
            className="svcrow"
            title={[
              b.lastOkKey ?? "",
              b.lastStatus === "error" && b.lastError ? t("backup.lastError", { error: b.lastError }) : "",
              b.lastVerifiedAt !== undefined ? (b.lastVerifyOk ? t("backup.verified", { time: relTime(b.lastVerifiedAt, lang) }) : t("backup.verifyFailed", { error: b.lastVerifyError ?? "" })) : "",
              b.nextRunAt && !b.retired ? t("backup.nextRun", { time: untilTime(new Date(b.nextRunAt).toISOString(), lang) }) : "",
              b.retired ? t("backup.retiredHint") : "",
            ]
              .filter(Boolean)
              .join("\n")}
          >
            <span className="svc-ico">🗄</span>
            <span className="svc-name">{b.app}</span>
            <span className="svc-port">{b.lastOkAt ? relTime(b.lastOkAt, lang) : t("backup.never")}</span>
            <span className={`status ${b.retired ? "archived" : b.stale ? "down" : "ok"}`}>
              <i />
              {t(b.retired ? "backup.retired" : b.stale ? "backup.stale" : "backup.fresh")}
            </span>
          </div>
        ))
      ) : (
        <p className="setnote">{t(backupsOn ? "settings.noBackups" : "settings.backupsOff")}</p>
      )}
      </>
      )}
    </>
  );
}

/**
 * A speech provider's dot and word, read like a runtime's: red only for a provider the configuration uses
 * that cannot answer, amber while it rests, grey when nothing uses it.
 */
export function speechState(c: SpeechCell, lang: Parameters<typeof failureText>[1]): { cls: string; key: Key; text?: string } {
  const key: Key = c.off ? "speech.off" : !c.located ? "speech.notFound" : c.reachable === false ? "runtimes.unreachable" : c.signedIn === false ? "runtimes.notSignedIn" : c.limitedUntil ? "runtimes.limited" : "runtimes.ready";
  const text = key === "runtimes.limited" && c.restKind ? failureText(c.restKind, lang) : undefined;
  if (c.problem) return { cls: c.problem === "limited" ? "paused" : "down", key, ...(text ? { text } : {}) };
  return { cls: key === "runtimes.ready" ? "ok" : "archived", key, ...(text ? { text } : {}) };
}

/**
 * A cell's dot and word: red only for a used cell that cannot answer; an unused one is grey. A resting
 * cell says why it rests (out of credit, quota used up, rate limited, connection failing).
 */
function runtimeState(c: MachineCell, lang: Parameters<typeof failureText>[1]): { cls: string; key: Key; text?: string } {
  const key: Key = c.reachable === false ? "runtimes.unreachable" : c.installed === false ? "runtimes.notInstalled" : c.signedIn === false ? "runtimes.notSignedIn" : c.limitedUntil ? "runtimes.limited" : c.probeTimedOut ? "runtimes.probeTimedOut" : c.probeOffline ? "runtimes.probeOffline" : c.checkedAt || c.lastOkAt ? "runtimes.ready" : "runtimes.unchecked";
  const text = key === "runtimes.limited" && c.restKind ? failureText(c.restKind, lang) : undefined;
  if (c.problem) return { cls: c.problem === "limited" ? "paused" : "down", key, ...(text ? { text } : {}) };
  return { cls: key === "runtimes.ready" ? "ok" : "archived", key, ...(text ? { text } : {}) };
}
