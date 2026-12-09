import { useEffect, useState } from "react";
import { Glyph } from "../ChatToolRow.tsx";
import type { PanelProps } from "../DevelopPanels.tsx";
import { type Key, useLang } from "../i18n.ts";
import { type SessionPr, loadPr, prMessage, refreshPr } from "./api.ts";

/**
 * The Develop page's Pull request tab (docs/develop.md#pull-request): the branch's pull request as
 * `gh` tells it (number, title, state, checks passing / failing / pending, the link), a refresh,
 * and the two sends that put the failing checks (with their logs' ends) or the unresolved review
 * comments into THIS session as one message. A worktree session reads the worktrees' tracker; a
 * checkout session's branch is looked up the same way. There is no merge button.
 */

type Pr = NonNullable<SessionPr["pr"]>;
const GH_KEY: Partial<Record<Pr["lookup"], Key>> = { "gh-missing": "orders.pr.ghMissing", "signed-out": "orders.pr.signedOut", "rate-limited": "orders.pr.rateLimited", error: "orders.pr.error", "no-github": "develop.p.noGithub" };
const STATE_KEY: Record<NonNullable<Pr["state"]>, Key> = { open: "orders.pr.open", draft: "orders.pr.draft", merged: "orders.pr.merged", closed: "orders.pr.closed" };

export default function PullRequestPanel({ session, onSend, reloadFacts }: PanelProps) {
  const { t } = useLang();
  const [view, setView] = useState<SessionPr | null>(null);
  const [busy, setBusy] = useState("");
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const fail = (e: unknown) => setNote({ ok: false, text: String((e as Error).message || e) });
  const refresh = () => {
    setBusy("refresh");
    setNote(null);
    return refreshPr(session.id)
      .then((v) => {
        setView(v);
        reloadFacts();
      }, fail)
      .finally(() => setBusy(""));
  };
  // What is known first; never looked up yet: look now, once.
  useEffect(() => {
    loadPr(session.id).then((v) => {
      setView(v);
      if (!v.pr && v.branch) void refresh();
    }, fail);
  }, [session.id]);
  const send = async (what: "checks" | "comments") => {
    setBusy(what);
    setNote(null);
    try {
      const m = await prMessage(session.id, what);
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
          {live && (
            <div className="dp-pr-actions">
              <button type="button" className="btn2 sm" disabled={!!busy || !c?.failing} onClick={() => void send("checks")} title={t("develop.p.sendChecksHint")}>
                {busy === "checks" ? t("orders.pr.sending") : t("develop.p.sendChecks")}
              </button>
              <button type="button" className="btn2 sm" disabled={!!busy} onClick={() => void send("comments")} title={t("develop.p.sendCommentsHint")}>
                {busy === "comments" ? t("orders.pr.sending") : t("develop.p.sendComments")}
              </button>
            </div>
          )}
        </div>
      )}
      {note && <p className={`chg-note${note.ok ? "" : " err"}`} role={note.ok ? "status" : "alert"}>{note.text}</p>}
    </div>
  );
}
