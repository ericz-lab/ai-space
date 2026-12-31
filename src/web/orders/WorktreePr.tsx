import { useState } from "react";
import type { PrView } from "../../space/worktrees/pr-service.ts";
import type { WorktreeView } from "../../space/worktrees/service.ts";
import { Glyph } from "../Glyph.tsx";
import { sendJson } from "../api.ts";
import { dateTime } from "../format.ts";
import { type Key, useLang } from "../i18n.ts";

/**
 * A worktree's pull request as a chip beside the worktree's own (docs/worktrees.md#in-the-panel):
 * its number linking to GitHub, its state, its checks passing / failing / pending, a refresh, and
 * the two sends that write the failing checks or the unresolved review comments into the topic as
 * one message. There is no merge button: merging stays with the Engineer's rule 6.
 */

const GH_KEY: Partial<Record<PrView["lookup"], Key>> = { "gh-missing": "orders.pr.ghMissing", "signed-out": "orders.pr.signedOut", "rate-limited": "orders.pr.rateLimited", error: "orders.pr.error" };
const STATE_KEY: Record<NonNullable<PrView["state"]>, Key> = { open: "orders.pr.open", draft: "orders.pr.draft", merged: "orders.pr.merged", closed: "orders.pr.closed" };

export function WorktreePrChip({ w, onChanged }: { w: WorktreeView; onChanged: () => void }) {
  const { lang, t } = useLang();
  const [busy, setBusy] = useState("");
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const pr = w.pr;
  // No pull request (yet), or a repository GitHub does not know: nothing to show.
  if (!pr || (pr.number === null && (pr.lookup === "none" || pr.lookup === "no-github"))) return null;
  const run = (what: string, path: string, body?: unknown, done?: (r: { order?: number }) => string) => {
    setBusy(what);
    setNote(null);
    sendJson<{ order?: number }>("POST", path, body)
      .then((r) => {
        if (done) setNote({ ok: true, text: done(r) });
        onChanged();
      })
      .catch((e) => setNote({ ok: false, text: String((e as Error).message || e) }))
      .finally(() => setBusy(""));
  };
  const refresh = () => run("refresh", `/api/worktrees/${w.id}/pr/refresh`);
  const send = (what: "checks" | "comments") => run(what, `/api/worktrees/${w.id}/pr/send`, { what }, (r) => t("orders.pr.sent", { n: String(r.order ?? "") }));
  const ghFlag = pr.lookup !== "found" && pr.lookup !== "none" ? GH_KEY[pr.lookup] : undefined;
  const c = pr.checks;
  const live = pr.state === "open" || pr.state === "draft";
  const checked = t("orders.pr.checkedAt", { time: dateTime(pr.checkedAt, lang) });
  return (
    <li className={`orders-wt orders-pr${pr.state ? ` ${pr.state}` : ""}`}>
      {pr.number !== null && pr.url && (
        <a className="orders-pr-link" href={pr.url} target="_blank" rel="noreferrer" title={t("orders.pr.link", { n: String(pr.number), title: pr.title ?? "" })}>
          #{pr.number}
        </a>
      )}
      {pr.state && <span className={`orders-wt-flag orders-pr-state ${pr.state}`}>{t(STATE_KEY[pr.state])}</span>}
      {c && live && (c.passing + c.failing + c.pending > 0 ? (
        <span className="orders-pr-checks" role="img" aria-label={t("orders.pr.checks", { pass: String(c.passing), fail: String(c.failing), pending: String(c.pending) })} title={`${t("orders.pr.checks", { pass: String(c.passing), fail: String(c.failing), pending: String(c.pending) })} · ${checked}`}>
          {c.failing > 0 && <span className="fail">✕{c.failing}</span>}
          {c.pending > 0 && <span className="pending">•{c.pending}</span>}
          {c.passing > 0 && <span className="pass">✓{c.passing}</span>}
        </span>
      ) : (
        <span className="orders-pr-checks none" title={checked}>{t("orders.pr.noChecks")}</span>
      ))}
      {ghFlag && <span className="orders-wt-flag orders-pr-gh" title={pr.error ?? ""}>{t(ghFlag)}</span>}
      {live && w.topicId !== null && c && c.failing > 0 && (
        <button type="button" className="orders-wt-remove orders-pr-send" disabled={!!busy} onClick={() => send("checks")} title={t("orders.pr.sendChecksHint")}>
          {busy === "checks" ? t("orders.pr.sending") : t("orders.pr.sendChecks")}
        </button>
      )}
      {live && w.topicId !== null && pr.number !== null && (
        <button type="button" className="orders-wt-remove orders-pr-send" disabled={!!busy} onClick={() => send("comments")} title={t("orders.pr.sendCommentsHint")}>
          {busy === "comments" ? t("orders.pr.sending") : t("orders.pr.sendComments")}
        </button>
      )}
      <button type="button" className={`orders-pr-refresh${busy === "refresh" ? " spinning" : ""}`} disabled={!!busy} onClick={refresh} aria-label={t("orders.pr.refresh")} title={`${t("orders.pr.refresh")} · ${checked}`}>
        <Glyph name="refresh" size={12} weight={1.3} />
      </button>
      {note && <span className={`orders-pr-note${note.ok ? "" : " err"}`} role={note.ok ? "status" : "alert"}>{note.text}</span>}
    </li>
  );
}
