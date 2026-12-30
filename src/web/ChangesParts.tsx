import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";
import type { CommentView } from "../space/worktrees/comments.ts";
import type { DiffFile } from "../space/worktrees/diff.ts";
import { ConfirmButton } from "./Controls.tsx";
import { type Selection, STATUS_LETTER, placeComments, rangeOf, selected, splitRows } from "./changes-rules.ts";
import type { useLang } from "./i18n.ts";
import { imeKey } from "./ime-keys.ts";

/**
 * The parts of a Changes view that a worktree's Changes (OrdersChanges.tsx) and the Develop page's
 * Changes tab (develop/panels/Changes.tsx) draw alike: a file's hunks with both line numbers and the
 * comments on them, the comment box under a selection, a comment's card. Each view keeps its own data
 * and requests and passes them in; the rules are changes-rules.ts.
 */

type T = ReturnType<typeof useLang>["t"];
/** What a comment's card and its place need, the same in a worktree's comments and a Develop session's. */
type Comment = Pick<CommentView, "id" | "path" | "side" | "startLine" | "endLine" | "body" | "state">;

const SIGN = { context: " ", add: "+", del: "−" } as const;

export function rangeLabel(t: T, side: "old" | "new", start: number, end: number): string {
  const one = start === end;
  if (side === "old") return one ? t("changes.oldLine", { start }) : t("changes.oldLineRange", { start, end });
  return one ? t("changes.line", { start }) : t("changes.lineRange", { start, end });
}

/**
 * One file's diff: its head, its comments whose lines left the diff, its hunks with a gutter to tap
 * per line, the comments under the line their range ends on and `composer` under the selection.
 * `className` is added to the section; `action` sits at the end of the head.
 */
export function FileDiff<C extends Comment>({ id, t, file, limitMb, comments, sel, onTap, composer, card, className, action, split = false }: {
  id: string;
  t: T;
  file: DiffFile;
  limitMb: number;
  comments: C[];
  sel: Selection | null;
  onTap: (hunk: number, index: number) => void;
  composer: ReactNode;
  card: (c: C) => ReactNode;
  className?: string;
  action?: ReactNode;
  /** Side by side (`splitRows`): the old lines on the left, the new on the right; taps and comments as in the unified view. */
  split?: boolean;
}) {
  const { at, elsewhere } = placeComments(file, comments);
  const range = sel?.path === file.path ? rangeOf(file, sel) : undefined;
  let omitted = "";
  if (file.omitted === "binary") omitted = t("changes.binary");
  else if (file.omitted === "large") omitted = file.additions !== null && file.deletions !== null ? t("changes.large", { n: file.additions + file.deletions }) : t("changes.largeBytes");
  else if (file.omitted === "budget") omitted = t("changes.budget", { mb: limitMb });
  else if (!file.hunks.length) omitted = t("changes.noHunks");
  return (
    <section className={className ? `chg-file ${className}` : "chg-file"} id={id}>
      <h3 className="chg-file-head">
        <span className={`chg-st ${file.status}`}>{STATUS_LETTER[file.status]}</span>
        <span className="chg-path">{file.path}</span>
        {file.oldPath && <span className="chg-quiet">{t("changes.renamedFrom", { path: file.oldPath })}</span>}
        {file.untracked && <span className="chg-tag">{t("changes.untracked")}</span>}
        {file.additions !== null && <span className="chg-counts"><span className="chg-plus">+{file.additions}</span> <span className="chg-minus">−{file.deletions ?? 0}</span></span>}
        {action}
      </h3>
      {elsewhere.length > 0 && (
        <div className="chg-elsewhere">
          <p className="chg-quiet">{t("changes.elsewhere")}</p>
          {elsewhere.map(card)}
        </div>
      )}
      {omitted && <p className="chg-quiet chg-omitted">{omitted}</p>}
      {split && file.hunks.map((h, hi) => (
        <div className="chg-hunk chg-split" key={hi}>
          <div className="chg-hunk-head">{h.header}</div>
          {splitRows(h.lines).map((row, ri) => {
            const cell = (i: number | null, side: "old" | "new") => {
              if (i === null) return <span className={`chg-half blank ${side}`} />;
              const l = h.lines[i]!;
              const on = selected(sel, file.path, hi, i);
              const n = side === "old" ? l.old : l.new;
              return (
                <span className={`chg-half ${side} ${l.kind}${on ? " sel" : ""}`}>
                  <button type="button" className="chg-gutter" aria-pressed={on} aria-label={l.kind === "del" ? t("changes.commentOnOld", { n: l.old ?? "" }) : t("changes.commentOn", { n: l.new ?? "" })} onClick={() => onTap(hi, i)}>
                    <span className="chg-no">{n ?? ""}</span>
                  </button>
                  <code className="chg-code">{l.text || " "}{l.noEol && <span className="chg-noeol" title={t("changes.noEol")}>⊘</span>}</code>
                </span>
              );
            };
            // A comment or the composer goes under the row that holds the line it ends on.
            const ends = [row.left, row.right].filter((x): x is number => x !== null);
            const cards = [...new Set(ends)].flatMap((i) => at.get(`${hi}:${i}`) ?? []);
            return (
              <Fragment key={ri}>
                <div className="chg-row chg-pair">
                  {cell(row.left, "old")}
                  {cell(row.right, "new")}
                </div>
                {cards.length > 0 && <div className="chg-cards">{cards.map(card)}</div>}
                {range && sel?.hunk === hi && ends.includes(range.to) && composer}
              </Fragment>
            );
          })}
        </div>
      ))}
      {!split && file.hunks.map((h, hi) => (
        <div className="chg-hunk" key={hi}>
          <div className="chg-hunk-head">{h.header}</div>
          {h.lines.map((l, i) => {
            const on = selected(sel, file.path, hi, i);
            const cards = at.get(`${hi}:${i}`);
            return (
              <Fragment key={i}>
                <div className={`chg-row ${l.kind}${on ? " sel" : ""}`}>
                  <button type="button" className="chg-gutter" aria-pressed={on} aria-label={l.kind === "del" ? t("changes.commentOnOld", { n: l.old ?? "" }) : t("changes.commentOn", { n: l.new ?? "" })} onClick={() => onTap(hi, i)}>
                    <span className="chg-no">{l.old ?? ""}</span>
                    <span className="chg-no">{l.new ?? ""}</span>
                  </button>
                  <span className="chg-sign" aria-hidden="true">{SIGN[l.kind]}</span>
                  <code className="chg-code">{l.text || " "}{l.noEol && <span className="chg-noeol" title={t("changes.noEol")}>⊘</span>}</code>
                </div>
                {cards && <div className="chg-cards">{cards.map(card)}</div>}
                {range && sel?.hunk === hi && range.to === i && composer}
              </Fragment>
            );
          })}
        </div>
      ))}
    </section>
  );
}

/**
 * The comment box under a selection: ⌘/Ctrl+Enter adds, Escape cancels (and goes no further).
 * `idPrefix` keeps the field's id apart from the other view's.
 */
export function Composer({ t, idPrefix, file, sel, text, busy, onText, onAdd, onCancel }: { t: T; idPrefix: string; file: DiffFile; sel: Selection | null; text: string; busy: boolean; onText: (s: string) => void; onAdd: () => void; onCancel: () => void }) {
  const r = sel && rangeOf(file, sel);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => ref.current?.focus(), [sel?.anchor, sel?.hunk]);
  if (!r) return null;
  const fieldId = `${idPrefix}${file.path}`;
  return (
    <div className="chg-composer">
      <label className="chg-quiet" htmlFor={fieldId}>{rangeLabel(t, r.side, r.start, r.end)}</label>
      <textarea
        id={fieldId}
        ref={ref}
        rows={3}
        value={text}
        placeholder={t("changes.placeholder")}
        onChange={(e) => onText(e.target.value)}
        onKeyDown={(e) => {
          if (imeKey(e)) return;
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            onAdd();
          }
          if (e.key === "Escape") {
            e.stopPropagation();
            onCancel();
          }
        }}
      />
      <div className="chg-actions">
        <button type="button" className="btn2 sm" onClick={onCancel}>{t("changes.cancel")}</button>
        <button type="button" className="btn2 sm primary" disabled={busy || !text.trim()} onClick={onAdd}>{t("changes.add")}</button>
      </div>
    </div>
  );
}

/**
 * A comment's card: its state (`stateLabel`, each view words it), its lines, Edit and Delete. `onSave` and
 * `onDelete` reject on failure: the edit then stays open and `onError` says why. `edits` keeps an open
 * edit's text by comment id while the card is not on screen (another tab, the diff read again).
 */
export function CommentCard({ t, c, stateLabel, onSave, onDelete, onError, edits }: { t: T; c: Comment; stateLabel: string; onSave: (body: string) => Promise<unknown>; onDelete: () => Promise<unknown>; onError: (e: unknown) => void; edits?: Map<number, string> }) {
  const [editing, setEditingNow] = useState(() => edits?.has(c.id) ?? false);
  const [text, setTextNow] = useState(() => edits?.get(c.id) ?? c.body);
  const setText = (s: string) => (edits?.set(c.id, s), setTextNow(s));
  const setEditing = (on: boolean) => (on || edits?.delete(c.id), setEditingNow(on));
  const where = rangeLabel(t, c.side, c.startLine, c.endLine);
  return (
    <div className={`chg-card ${c.state}`}>
      <div className="chg-card-head">
        <span className={`chg-state ${c.state}`}>{stateLabel}</span>
        <span className="chg-quiet">{where}</span>
        {!editing && (
          <span className="chg-card-actions">
            <button type="button" className="btn2 sm ghost" aria-label={`${t("changes.edit")} · ${where}`} onClick={() => (setText(c.body), setEditing(true))}>{t("changes.edit")}</button>
            <ConfirmButton className="btn2 sm ghost" label={t("changes.delete")} ask={t("changes.deleteAsk")} onConfirm={() => void onDelete().catch(onError)} />
          </span>
        )}
      </div>
      {editing ? (
        <>
          <textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} aria-label={t("changes.edit")} />
          <div className="chg-actions">
            <button type="button" className="btn2 sm" onClick={() => setEditing(false)}>{t("changes.cancel")}</button>
            <button type="button" className="btn2 sm primary" disabled={!text.trim()} onClick={() => void onSave(text).then(() => setEditing(false)).catch(onError)}>{t("changes.save")}</button>
          </div>
        </>
      ) : (
        <p className="chg-card-body">{c.body}</p>
      )}
    </div>
  );
}
