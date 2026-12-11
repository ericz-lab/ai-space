import { useCallback, useEffect, useState } from "react";
import { Glyph } from "../Glyph.tsx";
import { ConfirmButton } from "../Controls.tsx";
import { getJson, sendJson } from "../api.ts";
import { type Key, useLang } from "../i18n.ts";
import { Loading } from "../States.tsx";
import type { TopicIssue } from "../orders-rules.ts";
import { relTime } from "../format.ts";

/**
 * Orders from GitHub issues in the panel (docs/orders.md#issues): the issue a topic was opened from as a
 * link, the "From a GitHub issue" line of New order, and the watched repositories in Orders' Settings.
 * The Server reads GitHub with its own `gh`; the panel writes nothing there.
 */

/** A topic's issue as a link: `owner/name#12`, opening GitHub in a new tab. */
export function IssueLink({ issue }: { issue: TopicIssue }) {
  return (
    <a className="orders-issue-link" href={issue.url} target="_blank" rel="noopener noreferrer" title={issue.url}>
      {issue.repo}#{issue.number} <Glyph name="popout" size={11} />
    </a>
  );
}

type FromIssueAnswer = { topic: { id: number } };

/**
 * New order's "From a GitHub issue": a link or `owner/name#12`, plan first (on unless unticked), and
 * Open topic. A new topic opens; an issue that has an open topic already opens that one.
 */
export function FromIssue({ onOpened }: { onOpened: (topic: number) => void }) {
  const { t } = useLang();
  const [ref, setRef] = useState("");
  const [plan, setPlan] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const open = () => {
    if (!ref.trim() || busy) return;
    setBusy(true);
    setErr("");
    sendJson<FromIssueAnswer>("POST", "/api/orders/from-issue", { issue: ref.trim(), ...(plan ? {} : { plan: false }) })
      .then((r) => {
        setRef("");
        onOpened(r.topic.id);
      })
      .catch((e) => setErr(String((e as Error).message || e)))
      .finally(() => setBusy(false));
  };
  return (
    <section className="orders-from-issue" aria-label={t("orders.issue.from")}>
      <form className="orders-from-issue-row" onSubmit={(e) => { e.preventDefault(); open(); }}>
        <span className="orders-hero-team-label">{t("orders.issue.from")}</span>
        <input className="field sm orders-from-issue-ref" value={ref} placeholder={t("orders.issue.placeholder")} aria-label={t("orders.issue.ref")} spellCheck={false} autoComplete="off" onChange={(e) => setRef(e.target.value)} />
        <label className="orders-from-issue-plan">
          <input type="checkbox" checked={plan} onChange={(e) => setPlan(e.target.checked)} />
          <span>{t("orders.issue.plan")}</span>
        </label>
        <button type="submit" className="btn2 sm" disabled={!ref.trim() || busy}>{busy ? t("orders.issue.opening") : t("orders.issue.open")}</button>
      </form>
      <p className="task-desc">{t("orders.issue.hint")}</p>
      {err && <p className="orders-err" role="alert">{err}</p>}
    </section>
  );
}

type GhState = "ok" | "missing" | "signed-out" | "rate-limited" | "not-found" | "error";
type Watch = { id: number; repo: string; label: string; plan: boolean; to: string | null; every: number; enabled: boolean; lastAt: string | null; nextAt: string | null; state: GhState | null; error: string; opened: number; seen: number };
type WatchList = { watches: Watch[]; gh: { state: GhState; detail: string } };

const STATE_KEY: Record<GhState, Key> = { ok: "orders.issues.state.ok", missing: "orders.issues.state.missing", "signed-out": "orders.issues.state.signed-out", "rate-limited": "orders.issues.state.rate-limited", "not-found": "orders.issues.state.not-found", error: "orders.issues.state.error" };
/** What to do about gh on this machine, in the panel's language (the Server's own words are English). */
const HINT_KEY: Partial<Record<GhState, Key>> = { missing: "orders.issues.hint.missing", "signed-out": "orders.issues.hint.signed-out", "rate-limited": "orders.issues.hint.rate-limited" };
const EVERY = [5, 10, 15, 30, 60, 180, 720, 1440];

/**
 * Settings › GitHub issues: the repositories whose open issues with a label open topics by themselves,
 * each with its label, plan mode, interval, switch, last state and Check now; one added with its label.
 * gh's state on this machine heads it when it is not ready. Every change is one request; a refusal is shown.
 */
export function IssueWatchSection() {
  const { lang, t } = useLang();
  const [data, setData] = useState<WatchList | null>(null);
  const [err, setErr] = useState("");
  const [repo, setRepo] = useState("");
  const [label, setLabel] = useState("space");
  const [plan, setPlan] = useState(true);
  const [busy, setBusy] = useState<number | "add" | null>(null);
  const load = useCallback(() => getJson<WatchList>("/api/orders/issues").then((d) => { setData(d); setErr(""); }).catch((e) => setErr(String((e as Error).message || e))), []);
  useEffect(() => void load(), [load]);
  const act = (key: number | "add", p: Promise<unknown>) => {
    setBusy(key);
    return p.then(() => load()).then(() => true).catch((e) => { setErr(String((e as Error).message || e)); return false; }).finally(() => setBusy(null));
  };
  const add = () => {
    if (!repo.trim()) return;
    void act("add", sendJson("POST", "/api/orders/issues", { repo: repo.trim(), ...(label.trim() && label.trim() !== "space" ? { label: label.trim() } : {}), ...(plan ? {} : { plan: false }) })).then((ok) => { if (ok) setRepo(""); });
  };
  const patch = (w: Watch, body: Record<string, unknown>) => void act(w.id, sendJson("PATCH", `/api/orders/issues/${w.id}`, body));
  const gh = data?.gh;
  return (
    <section className="orders-team orders-issues" aria-label={t("orders.issues")}>
      <p className="orders-head">{t("orders.issues")}</p>
      <p className="task-desc">{t("orders.issues.blurb")}</p>
      {data === null && !err && <Loading small />}
      {gh && HINT_KEY[gh.state] && <p className="orders-warn" role="status" title={gh.detail || undefined}>{t(HINT_KEY[gh.state]!)}</p>}
      {data && !data.watches.length && <p className="task-desc">{t("orders.issues.none")}</p>}
      {data?.watches.map((w) => (
        <div key={w.id} className={`orders-member orders-watch${w.enabled ? "" : " off"}`}>
          <div className="orders-member-head">
            <a className="orders-watch-repo" href={`https://github.com/${w.repo}/issues?q=${encodeURIComponent(`is:issue is:open label:"${w.label}"`)}`} target="_blank" rel="noopener noreferrer">{w.repo} <Glyph name="popout" size={11} /></a>
            <span className="task-badge" title={t("orders.issues.label")}>{w.label}</span>
            {w.enabled && w.state && <span className={`task-badge orders-watch-state ${w.state}`} title={w.error || undefined}>{t(STATE_KEY[w.state])}</span>}
            <ConfirmButton className="btn2 sm ghost orders-member-remove" label={t("orders.issues.remove")} ask={t("orders.team.removeAsk")} onConfirm={() => void act(w.id, sendJson("DELETE", `/api/orders/issues/${w.id}`))} />
          </div>
          <small className="orders-member-agent">
            {w.lastAt ? t("orders.issues.last", { time: relTime(w.lastAt, lang) }) : t("orders.issues.never")}
            {" · "}{t("orders.issues.opened", { n: w.opened })}
            {w.to ? ` · ${t("orders.issues.to", { role: w.to })}` : ""}
          </small>
          {w.enabled && w.error && w.state && (HINT_KEY[w.state] ? w.state !== gh?.state && <p className="orders-warn">{t(HINT_KEY[w.state]!)}</p> : <p className="orders-warn">{w.error}</p>)}
          <div className="orders-member-opts">
            <label className="orders-member-enabled">
              <input type="checkbox" checked={w.enabled} disabled={busy === w.id} onChange={(e) => patch(w, { enabled: e.target.checked })} />
              <span>{t("orders.issues.on")}</span>
            </label>
            <label className="orders-member-enabled">
              <input type="checkbox" checked={w.plan} disabled={busy === w.id} onChange={(e) => patch(w, { plan: e.target.checked })} />
              <span>{t("orders.issue.plan")}</span>
            </label>
            <label>
              <span>{t("orders.issues.interval")}</span>
              <select className="setselect" value={w.every} disabled={busy === w.id} onChange={(e) => patch(w, { every: Number(e.target.value) })}>
                {(EVERY.includes(w.every) ? EVERY : [...EVERY, w.every].sort((a, b) => a - b)).map((m) => <option key={m} value={m}>{t("orders.issues.every", { n: m })}</option>)}
              </select>
            </label>
            <button type="button" className="btn2 sm" disabled={!w.enabled || busy === w.id} onClick={() => void act(w.id, sendJson("POST", "/api/orders/issues/poll", { id: w.id }))}>
              {busy === w.id ? t("orders.issues.checking") : t("orders.issues.poll")}
            </button>
          </div>
        </div>
      ))}
      <form className="orders-member orders-watch-add" onSubmit={(e) => { e.preventDefault(); add(); }}>
        <div className="orders-member-opts">
          <input className="field sm orders-watch-input" value={repo} placeholder="owner/name" aria-label={t("orders.issues.repo")} spellCheck={false} autoComplete="off" onChange={(e) => setRepo(e.target.value)} />
          <input className="field sm orders-watch-label" value={label} aria-label={t("orders.issues.label")} spellCheck={false} autoComplete="off" onChange={(e) => setLabel(e.target.value)} />
          <label className="orders-member-enabled">
            <input type="checkbox" checked={plan} onChange={(e) => setPlan(e.target.checked)} />
            <span>{t("orders.issue.plan")}</span>
          </label>
          <button type="submit" className="btn2 sm" disabled={!repo.trim() || busy === "add"}>{t("orders.issues.add")}</button>
        </div>
      </form>
      {err && <p className="orders-err" role="alert">{err}</p>}
    </section>
  );
}
