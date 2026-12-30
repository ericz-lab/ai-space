import { Fragment, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { WorktreeView } from "../../space/worktrees/service.ts";
import { Glyph } from "../Glyph.tsx";
import { ConfirmButton } from "../Controls.tsx";
import { WorktreePrChip } from "./WorktreePr.tsx";
import { ChangesView } from "./OrdersChanges.tsx";
import { getJson, sendJson } from "../api.ts";
import { useLang } from "../i18n.ts";
import { pollWhileVisible } from "../poll.ts";

/**
 * A topic's worktrees as a row of chips under its title bar (docs/worktrees.md#in-the-panel): the
 * repository, the branch, ahead and behind its base, uncommitted files, merged. One that can go
 * (merged with all its commits, its directory gone, its topic archived) and is clean offers Remove; nothing is removed by
 * itself. Read again when the topic changes and, while it works, every 20 s.
 */

const POLL_MS = 20_000;

export function WorktreeChips({ topicId, archived, working, open, refreshKey }: { topicId: number; archived: boolean; working: boolean; /** The window is open: a closed one stays mounted and stops asking. */ open: boolean; refreshKey: string }) {
  const { t } = useLang();
  const [rows, setRows] = useState<WorktreeView[]>([]);
  const [err, setErr] = useState("");
  const request = useRef(0);
  // The Changes sheet of one worktree, drawn over the whole Orders window.
  const [changes, setChanges] = useState<WorktreeView | null>(null);
  const row = useRef<HTMLDivElement>(null);
  const load = () => {
    const mine = ++request.current;
    getJson<{ worktrees: WorktreeView[] }>(`/api/worktrees?topic=${topicId}`)
      .then((d) => mine === request.current && setRows(d.worktrees))
      // Unread this time: the last rows stay, and with them an open Changes sheet and the comment being written in it.
      .catch(() => {});
  };
  useEffect(() => {
    setRows([]);
    setErr("");
  }, [topicId]);
  useEffect(load, [topicId, refreshKey]);
  useEffect(() => {
    if (!working || !open) return;
    return pollWhileVisible(load, POLL_MS);
  }, [topicId, working, open]);
  if (!rows.length) return null;
  const remove = (id: number) =>
    sendJson("DELETE", `/api/worktrees/${id}`)
      .then(() => { setErr(""); load(); })
      .catch((e) => setErr(String((e as Error).message || e)));
  return (
    <div className="orders-worktrees" aria-label={t("orders.worktrees")} ref={row}>
      <span className="orders-worktrees-label">{t("orders.worktrees")}</span>
      <ul className="orders-worktrees-list">
        {rows.map((w) => (
          <Fragment key={w.id}>
            <WorktreeChip w={w} removable={archived || !!w.status?.merged || (w.pr?.state === "merged" && !!w.pr.held && (!w.status?.head || w.status.head === w.pr.held)) || w.status?.exists === false} onRemove={() => remove(w.id)} onChanges={() => setChanges(w)} />
            <WorktreePrChip w={w} onChanged={load} />
          </Fragment>
        ))}
      </ul>
      {err && <span className="orders-worktrees-err" role="alert">{err}</span>}
      {changes && createPortal(<ChangesView worktree={changes} onClose={() => setChanges(null)} />, row.current?.closest(".tasks.orders") ?? document.body)}
    </div>
  );
}

function WorktreeChip({ w, removable, onRemove, onChanges }: { w: WorktreeView; removable: boolean; onRemove: () => void; onChanges: () => void }) {
  const { t } = useLang();
  const s = w.status;
  return (
    <li className={`orders-wt${s?.dirty ? " dirty" : ""}${s?.merged ? " merged" : ""}`}>
      <Glyph name="branch" size={12} weight={1.3} className="orders-wt-glyph" />
      <span className="orders-wt-repo" title={t("orders.worktree.where", { path: w.path, base: w.baseRef })}>{w.repoName}</span>
      <span className="orders-wt-branch" title={t("orders.worktree.where", { path: w.path, base: w.baseRef })}>{w.branch}</span>
      <button type="button" className="orders-wt-changes" title={t("changes.openTitle", { branch: w.branch })} onClick={onChanges}>{t("changes.open")}</button>
      {s && s.ahead !== null && (
        <span className="orders-wt-ab" aria-label={t("orders.worktree.aheadBehind", { ahead: String(s.ahead), behind: String(s.behind ?? 0), base: w.baseRef })} title={t("orders.worktree.aheadBehind", { ahead: String(s.ahead), behind: String(s.behind ?? 0), base: w.baseRef })}>
          ↑{s.ahead} ↓{s.behind}
        </span>
      )}
      {s && s.ahead === null && <span className="orders-wt-flag">{t("orders.worktree.branchGone")}</span>}
      {!!s?.dirty && <span className="orders-wt-flag dirty">{t("orders.worktree.dirty", { n: String(s.dirty) })}</span>}
      {s?.merged && <span className="orders-wt-flag merged">{t("orders.worktree.merged")}</span>}
      {s?.exists === false && <span className="orders-wt-flag">{t("orders.worktree.missing")}</span>}
      {removable && !s?.dirty && <ConfirmButton className="orders-wt-remove" label={t("orders.worktree.remove")} ask={t("orders.worktree.removeAsk")} onConfirm={onRemove} />}
    </li>
  );
}
