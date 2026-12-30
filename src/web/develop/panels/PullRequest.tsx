import { useEffect, useState } from "react";
import { fmtDuration } from "../../format.ts";
import { Glyph } from "../../Glyph.tsx";
import type { PanelProps } from "../DevelopPanels.tsx";
import { type Key, useLang } from "../../i18n.ts";
import { type SessionPr, loadPr, prMessage, refreshPr } from "./api.ts";
import HandIn from "./HandIn.tsx";
import { checkKey, picksOf, stillTicked, wantsLookup } from "./pr-rules.ts";

/**
 * The Develop page's Pull request tab (docs/develop.md#panels): the branch's pull request as `gh`
 * tells it (number, title, state, the link), its checks one by one (failing first, each with its
 * state, how long it took and a link to its run), a refresh, and the two sends that put the failing
 * checks (all, or the ones ticked, with their logs' ends) or the unresolved review comments into THIS
 * session as one message. A worktree session reads the worktrees' tracker; a checkout session's branch
 * is looked up the same way. The list is read when the tab opens (unless read in the last minute) and
 * on refresh, never by a timer. A branch without an open one gets the form that creates it (HandIn.tsx).
 * There is no merge button.
 */

type Pr = NonNullable<SessionPr["pr"]>;
type Check = NonNullable<SessionPr["checkList"]>["checks"][number];
const GH_KEY: Partial<Record<Pr["lookup"], Key>> = { "gh-missing": "orders.pr.ghMissing", "signed-out": "orders.pr.signedOut", "rate-limited": "orders.pr.rateLimited", error: "orders.pr.error", "no-github": "develop.p.noGithub" };
const STATE_KEY: Record<NonNullable<Pr["state"]>, Key> = { open: "orders.pr.open", draft: "orders.pr.draft", merged: "orders.pr.merged", closed: "orders.pr.closed" };
const CHECK_KEY: Record<Check["state"], Key> = { failing: "develop.p.check.failing", pending: "develop.p.check.pending", passing: "develop.p.check.passing", skipped: "develop.p.check.skipped" };
const CHECK_MARK: Record<Check["state"], string> = { failing: "✕", pending: "•", passing: "✓", skipped: "–" };

export default function PullRequestPanel({ session, facts, onSend, reloadFacts }: PanelProps) {
  const { lang, t } = useLang();
  const [view, setView] = useState<SessionPr | null>(null);
  const [busy, setBusy] = useState("");
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const fail = (e: unknown) => setNote({ ok: false, text: String((e as Error).message || e) });
  const refresh = () => {
    setBusy("refresh");
    setNote(null);
    return refreshPr(session.id)
      .then((v) => {
        setView(v);
        setTicked((k) => stillTicked(k, v.checkList?.checks ?? []));
        reloadFacts();
      }, fail)
      .finally(() => setBusy(""));
  };
  // What is known first; then look once when it was never looked up or the list is not fresh.
  useEffect(() => {
    setTicked(new Set());
    loadPr(session.id).then((v) => {
      setView(v);
      if (wantsLookup(v)) void refresh();
    }, fail);
  }, [session.id]);
  const send = async (what: "checks" | "comments") => {
    setBusy(what);
    setNote(null);
    try {
      const m = await prMessage(session.id, what, what === "checks" ? picksOf(ticked, view?.checkList?.checks ?? []) : undefined);
      const e = await onSend(m.message);
      if (e) throw new Error(e);
      setNote({ ok: true, text: t(what === "checks" ? "develop.p.sentChecks" : "develop.p.sentComments", { n: m.count }) });
    } catch (e) {
      fail(e);
    } finally {
      setBusy("");
    }
  };

  if (!view) return <div className="dp-pad">{note ? <p className="develop-err" role="alert">{note.text}</p> : <p className="develop-quiet">{t("develop.p.reading")}</p>}</div>;
  const pr = view.pr;
  const c = pr?.checks ?? null;
  const live = pr?.state === "open" || pr?.state === "draft";
  const gh = pr && pr.lookup !== "found" && pr.lookup !== "none" ? GH_KEY[pr.lookup] : undefined;
  const list = view.checkList?.checks ?? null;
  const failing = list ? list.filter((x) => x.state === "failing").length : (c?.failing ?? 0);
  const picked = picksOf(ticked, list ?? [])?.length ?? 0;
  const tick = (x: Check, on: boolean) => {
    const next = new Set(ticked);
    if (on) next.add(checkKey(x));
    else next.delete(checkKey(x));
    setTicked(next);
  };
  return (
    <div className="dp-pad dp-pr" data-tab="pr">
      <div className="dp-head">
        <span className="develop-branch"><Glyph name="branch" size={11} /> {view.branch ?? t("develop.p.detached")}</span>
        <span className="develop-quiet">{t(view.kind === "worktree" ? "develop.p.prWorktree" : "develop.p.prCheckout")}</span>
        <button type="button" className={`dp-icon${busy === "refresh" ? " spinning" : ""}`} disabled={!!busy || !view.branch} onClick={() => void refresh()} aria-label={t("orders.pr.refresh")} title={t("orders.pr.refresh")}>
          <Glyph name="refresh" size={13} weight={1.3} />
        </button>
      </div>
      {!view.branch && <p className="develop-quiet">{t("develop.p.prDetached")}</p>}
      {view.branch && !pr && <p className="develop-quiet">{busy === "refresh" ? t("develop.p.reading") : t("develop.p.prUnknown")}</p>}
      {pr && pr.number === null && pr.lookup === "none" && <p className="develop-quiet">{t("develop.p.prNone", { branch: view.branch ?? "" })}</p>}
      {gh && <p className="develop-err" title={pr?.error ?? ""}>{t(gh)}{pr?.error ? `: ${pr.error}` : ""}</p>}
      {pr && pr.number !== null && (
        <div className="dp-pr-card">
          <p className="dp-pr-title">
            {pr.url ? <a href={pr.url} target="_blank" rel="noreferrer">#{pr.number}</a> : `#${pr.number}`} {pr.title}
          </p>
          <p className="dp-pr-line">
            {pr.state && <span className={`orders-wt-flag orders-pr-state ${pr.state}`}>{t(STATE_KEY[pr.state])}</span>}
            {c && c.passing + c.failing + c.pending > 0 ? (
              <span className="dp-checks" role="img" aria-label={t("orders.pr.checks", { pass: c.passing, fail: c.failing, pending: c.pending })}>
                <span className={`fail${c.failing ? "" : " zero"}`}>✕ {c.failing}</span>
                <span className={`pending${c.pending ? "" : " zero"}`}>• {c.pending}</span>
                <span className={`pass${c.passing ? "" : " zero"}`}>✓ {c.passing}</span>
              </span>
            ) : (
              <span className="develop-quiet">{t("orders.pr.noChecks")}</span>
            )}
          </p>
          <p className="develop-quiet dp-small">{t("orders.pr.checkedAt", { time: new Date(pr.checkedAt).toLocaleString() })}</p>
          {/* The checks by name, failing first */}
          {list && list.length > 0 && (
            <ul className="dp-checklist" aria-label={t("develop.p.checkList", { n: list.length })}>
              {list.map((x) => {
                const name = x.workflow ? `${x.workflow} / ${x.name}` : x.name;
                const id = `dp-check-${session.id}-${checkKey(x).replace(/[^A-Za-z0-9_-]/g, "_")}`;
                return (
                  <li key={checkKey(x)} className={`dp-check ${x.state}`}>
                    {live && x.state === "failing" ? (
                      <input type="checkbox" id={id} checked={ticked.has(checkKey(x))} disabled={!!busy} onChange={(e) => tick(x, e.target.checked)} />
                    ) : (
                      <span className="dp-check-pad" aria-hidden="true" />
                    )}
                    <span className="dp-check-mark" aria-hidden="true">{CHECK_MARK[x.state]}</span>
                    <span className="dp-check-text">
                      {live && x.state === "failing" ? <label htmlFor={id} className="dp-check-name">{x.name}</label> : <span className="dp-check-name">{x.name}</span>}
                      <small>
                        {x.workflow && <>{x.workflow} · </>}
                        <span className="dp-check-state">{t(CHECK_KEY[x.state])}</span>
                        {x.durationMs !== null && <> · {fmtDuration(x.durationMs, lang)}</>}
                      </small>
                    </span>
                    {x.url && (
                      <a className="dp-check-run" href={x.url} target="_blank" rel="noreferrer" aria-label={t("develop.p.checkRunOf", { name })} title={x.url}>
                        {t("develop.p.checkRun")}
                      </a>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {live && (
            <div className="dp-pr-actions">
              <button type="button" className="btn2 sm" disabled={!!busy || !failing} onClick={() => void send("checks")} title={t("develop.p.sendChecksHint")}>
                {busy === "checks" ? t("orders.pr.sending") : picked ? t("develop.p.sendTicked", { n: picked }) : t("develop.p.sendChecks")}
              </button>
              <button type="button" className="btn2 sm" disabled={!!busy} onClick={() => void send("comments")} title={t("develop.p.sendCommentsHint")}>
                {busy === "comments" ? t("orders.pr.sending") : t("develop.p.sendComments")}
              </button>
            </div>
          )}
          {live && failing > 1 && !picked && <p className="develop-quiet dp-small">{t("develop.p.tickHint")}</p>}
        </div>
      )}
      {note && <p className={`chg-note${note.ok ? "" : " err"}`} role={note.ok ? "status" : "alert"}>{note.text}</p>}
      {/* Once the lookup says there is none (or could not look: creating says why), or only a closed or merged one. */}
      {view.branch && pr && !live && !busy && <HandIn session={session} facts={facts} reloadFacts={reloadFacts} only="pr" onMoved={() => void loadPr(session.id).then(setView, fail)} />}
    </div>
  );
}
