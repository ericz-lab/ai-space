import { useEffect, useState } from "react";
import type { HostResources, Inspection, OpsAnswer, OpsSettings, OpsView, Problem } from "../space/ops/types.ts";
import { getJson, sendJson } from "./api.ts";
import { relTime } from "./format.ts";
import { useLang } from "./i18n.ts";
import type { Key, Lang } from "./messages.ts";
import { offlineLast } from "./offline-last.ts";

type T = ReturnType<typeof useLang>["t"];

const OPERATOR = "space/operator";

const WORDED: Record<string, Key> = {
  service_down: "ops.p.service_down",
  task_stalled: "ops.p.task_stalled",
  task_overdue: "ops.p.task_overdue",
  task_errors: "ops.p.task_errors",
  task_skips: "ops.p.task_skips",
  backup_failed: "ops.p.backup_failed",
  backup_stale: "ops.p.backup_stale",
  host_cpu: "ops.p.host_cpu",
  host_memory: "ops.p.host_memory",
  host_disk: "ops.p.host_disk",
  host_load: "ops.p.host_load",
  peer_down: "ops.p.peer_down",
};

/** A problem in the panel's language; a code from a newer peer keeps the peer's own sentence. */
export function problemText(p: Problem, t: T): string {
  const key = WORDED[p.code];
  // A service is known by its title, which the watch keeps as the problem's name.
  return key ? t(key, { app: p.kind === "service" ? p.name : p.app, name: p.name, n: p.value ?? "" }) : p.detail;
}

/** `machine` is absent for this one. */
export type ProblemRow = { problem: Problem; machine?: string };

/** Every machine's problems: the ones to act on first, then the ignored. A peer's own peers stay out: this machine sees its own. */
export function problemRows(a: OpsAnswer): ProblemRow[] {
  const rows: ProblemRow[] = [
    ...a.problems.map((problem) => ({ problem })),
    ...a.machines.flatMap((m) => (m.ops?.problems ?? []).filter((p) => p.kind !== "peer").map((problem) => ({ problem, machine: m.name }))),
  ];
  return [...rows.filter((r) => !r.problem.ignored), ...rows.filter((r) => r.problem.ignored)];
}

const STATE_DOT: Record<Inspection["state"], string> = { done: "ok", pending: "archived", late: "paused", off: "archived", unknown: "paused" };

function Figures({ r, limits, t }: { r: HostResources; limits: OpsSettings; t: T }) {
  const figure = (key: Key, value: number | undefined, limit: number) => {
    if (value === undefined) return null;
    const text = t(key, { n: Math.round(value) });
    return <span key={key}>{value >= limit ? <b>{text}</b> : text}</span>;
  };
  const all = [figure("ops.cpu", r.cpu?.percent, limits.cpuPercent), figure("ops.memory", r.memory?.estimate ? undefined : r.memory?.percent, limits.memoryPercent), figure("ops.disk", r.disk?.percent, limits.diskPercent)].filter((x) => x !== null);
  return <span className="ops-figures">{all.flatMap((x, i) => (i ? [" · ", x] : [x]))}</span>;
}

function InspectionRow({ i, machine, lang, t }: { i: Inspection; machine?: string; lang: Lang; t: T }) {
  const zh = lang === "zh" ? i.zh : undefined;
  return (
    <div className="svcrow" title={[zh?.description ?? i.description, i.detail].filter(Boolean).join("\n")}>
      <span className="svc-name">{zh?.title ?? i.title}</span>
      <span className="svc-peer">{zh?.appTitle ?? i.appTitle}</span>
      {machine && <span className="svc-peer">{machine}</span>}
      {i.due && i.state !== "done" && <span className="ops-figures" title={i.timezone}>{t("ops.due", { time: i.due })}</span>}
      <span className={`status ${STATE_DOT[i.state]}`}>
        <i />
        {t(`ops.state.${i.state}`)}
      </span>
    </div>
  );
}

/**
 * The top of the status page (docs/ops.md#the-status-page): what is wrong on this machine and its peers,
 * each machine's CPU, memory and disk, and the work the apps promise for today.
 */
export default function OpsStatus({ onAsk }: { onAsk?: (agent: string, text: string) => void }) {
  const { lang, t } = useLang();
  const [answer, setAnswer] = useState<OpsAnswer | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    // An older Space has no route; the part then stays away.
    getJson<OpsAnswer>("/api/ops").then(setAnswer, () => {});
  }, []);
  if (!answer) return null;
  const change = async (what: string, method: string, path: string, body: unknown) => {
    setBusy(what);
    setError("");
    try {
      setAnswer(await sendJson<OpsAnswer>(method, path, body));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  };
  const mark = (check: string, patch: { ignored?: boolean; sleeps?: boolean }) => void change(check, "PATCH", "/api/ops/checks", { check, ...patch });
  return <OpsParts answer={answer} busy={busy} error={error} lang={lang} t={t} onMark={mark} onScan={() => void change("scan", "POST", "/api/ops/scan", {})} onNotify={(notify) => void change("notify", "PATCH", "/api/ops/settings", { notify })} {...(onAsk ? { onAsk } : {})} />;
}

export function OpsParts({ answer: a, busy, error, lang, t, onMark, onScan, onNotify, onAsk }: {
  answer: OpsAnswer;
  /** The check or button being saved. */
  busy: string;
  error: string;
  lang: Lang;
  t: T;
  onMark: (check: string, patch: { ignored?: boolean; sleeps?: boolean }) => void;
  onScan: () => void;
  onNotify: (on: boolean) => void;
  onAsk?: (agent: string, text: string) => void;
}) {
  const rows = problemRows(a);
  const machines: { name: string; health: "ok" | "down"; sleeps: boolean; via?: string; asOf?: string; error?: string; ops?: OpsView; here?: true }[] = [{ name: a.name, health: "ok", sleeps: false, ops: a, here: true }, ...offlineLast(a.machines, (m) => m.health === "ok")];
  const inspections = [...a.inspections.map((i) => ({ i, machine: undefined as string | undefined })), ...a.machines.flatMap((m) => (m.ops?.inspections ?? []).map((i) => ({ i, machine: m.name })))];
  return (
    <>
      <p className="sethead sub">{t("ops.problems")}</p>
      {!rows.length && a.scannedAt && (
        <div className="svcrow">
          <span className="svc-name">{t("ops.none")}</span>
          <span className="status ok"><i /></span>
        </div>
      )}
      {rows.map(({ problem: p, machine }) => {
        const check = machine ? `${machine}/${p.check}` : p.check;
        const text = problemText(p, t);
        return (
          <div key={check} className={`svcrow ops-row${p.ignored ? " ops-ignored" : ""}`}>
            <span className={`status ${p.ignored ? "archived" : "down"}`}><i /></span>
            <span className="svc-name">
              {text}
              <small>{[machine ?? (a.machines.length ? a.name : ""), t("ops.since", { time: relTime(p.openedAt, lang) }), p.ignored ? t("ops.ignored") : ""].filter(Boolean).join(" · ")}</small>
              {p.error && <small className="ops-error" title={p.error}>{p.error}</small>}
            </span>
            <span className="ops-acts">
              {onAsk && !p.ignored && <button type="button" onClick={() => onAsk(OPERATOR, t("ops.askText", { problem: machine ? `${machine}: ${text}` : text, check }))}>{t("ops.ask")}</button>}
              <button type="button" disabled={busy === check} title={t("ops.ignoreHint")} onClick={() => onMark(check, { ignored: !p.ignored })}>{t(p.ignored ? "ops.unignore" : "ops.ignore")}</button>
            </span>
          </div>
        );
      })}
      <div className="setbtns ops-foot">
        <span className="setnote">{a.scannedAt ? t("ops.looked", { time: relTime(a.scannedAt, lang), n: a.watching }) : t("ops.notYet")}</span>
        <span className="setbtns-gap" />
        <button type="button" className="btn2" disabled={busy === "scan"} onClick={onScan}>{t(busy === "scan" ? "ops.scanning" : "ops.scan")}</button>
      </div>
      {error && <p className="setnote err" role="alert">{error}</p>}
      <label className="setrow">
        {t("ops.notify")}
        <input type="checkbox" role="switch" checked={a.settings.notify} disabled={busy === "notify"} onChange={() => onNotify(!a.settings.notify)} />
      </label>
      <p className="sethead sub">{t("ops.machines")}</p>
      {machines.map((m) => {
        const down = m.health !== "ok", check = `peer:${m.name}`;
        return (
          <div key={m.here ? "" : m.name} className="svcrow ops-machine" title={[m.asOf ? t("settings.snapshot", { time: relTime(m.asOf, lang) }) : "", m.error ?? "", !m.ops && !down ? t("ops.noOps") : ""].filter(Boolean).join("\n")}>
            <span className="svc-name">{m.name}</span>
            {m.via === "http" && <span className="svc-peer" title={t("settings.peerLegacyHint", { name: m.name })}>{t("settings.peerLegacy")}</span>}
            {down ? m.asOf && <span className="ops-figures">{relTime(m.asOf, lang)}</span> : m.ops?.resources ? <Figures r={m.ops.resources} limits={a.settings} t={t} /> : null}
            {!m.here && (
              <span className="ops-acts">
                <button type="button" aria-pressed={m.sleeps} disabled={busy === check} title={t("ops.sleepsHint")} onClick={() => onMark(check, { sleeps: !m.sleeps })}>{t("ops.sleeps")}</button>
              </span>
            )}
            <span className={`status ${!down ? "ok" : m.sleeps ? "archived" : "down"}`}>
              <i />
              {t(!down ? "status.up" : m.sleeps ? "ops.asleep" : "status.down")}
            </span>
          </div>
        );
      })}
      {inspections.length > 0 && (
        <>
          <p className="sethead sub">{t("ops.inspections")}</p>
          {inspections.map(({ i, machine }) => <InspectionRow key={`${machine ?? ""}/${i.id}`} i={i} lang={lang} t={t} {...(machine ? { machine } : {})} />)}
        </>
      )}
    </>
  );
}
