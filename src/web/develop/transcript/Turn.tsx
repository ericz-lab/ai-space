import { useEffect, useMemo, useState, type ReactNode } from "react";
import { COUNT_ORDER, foldTurn, turnChanges, turnCounts, turnDuration, type DevTurn, type TurnCounts } from "../develop-turns.ts";
import { type TurnImage, imageURL } from "../../chat-images.ts";
import { fmtDuration, fmtTokensShort } from "../../format.ts";
import { useLang } from "../../i18n.ts";
import { LongWords } from "../../LongWords.tsx";
import type { Key } from "../../messages.ts";
import { longWords } from "../../shell/failure-words.ts";
import type { Answer } from "./ApprovalCard.tsx";
import { useKeepPlace, useTranscriptActions } from "./context.ts";
import { CopyButton } from "./Markdown.tsx";
import { parsePicked } from "./picked.ts";
import { PickedElements } from "./PickedElements.tsx";
import { PlusMinus } from "./Row.tsx";
import { StepList } from "./Steps.tsx";

/** Files the changes card lists before "Show N more", when there are more than `CHANGES_MAX`. */
const CHANGES_SHOWN = 5;
const CHANGES_MAX = 7;

const COUNT_KEY: Record<keyof TurnCounts, [Key, Key]> = {
  read: ["develop.t.count.read1", "develop.t.count.read"],
  changed: ["develop.t.count.changed1", "develop.t.count.changed"],
  commands: ["develop.t.count.commands1", "develop.t.count.commands"],
  searches: ["develop.t.count.searches1", "develop.t.count.searches"],
  web: ["develop.t.count.web1", "develop.t.count.web"],
  agents: ["develop.t.count.agents1", "develop.t.count.agents"],
  tools: ["develop.t.count.tools1", "develop.t.count.tools"],
};

/** "Worked for 42s · read 3 files, changed 2 files, ran 4 commands" (or "Interrupted after…", "Failed after…"). */
export function useSummary(turn: DevTurn, now?: number): string {
  const { t, lang } = useLang();
  const ms = turnDuration(turn, turn.end === "running" ? now : undefined);
  const time = ms !== undefined ? fmtDuration(ms, lang) : "";
  const head = turn.end === "running" ? (turn.compacting ? t("develop.t.compacting") : turn.retry ? t(turn.retry.key, { detail: turn.retry.detail }) : time ? t("develop.t.working", { time }) : t("develop.t.workingNoTime"))
    : turn.end === "interrupted" ? (time ? t("develop.t.interrupted", { time }) : t("develop.t.interruptedNoTime"))
    : turn.end === "failed" ? (time ? t("develop.t.failed", { time }) : t("develop.t.failedNoTime"))
    : time ? t("develop.t.worked", { time }) : t("develop.t.workedNoTime");
  const counts = turnCounts(turn.steps);
  const parts = COUNT_ORDER.filter((k) => counts[k] > 0).map((k) => t(COUNT_KEY[k][counts[k] === 1 ? 0 : 1], { n: counts[k] }));
  return parts.length ? `${head} · ${parts.join(t("develop.t.sep"))}` : head;
}

/** A toggle that keeps its place on the screen when what it opens or closes changes height. */
function FoldButton({ open, onToggle, children, className }: { open: boolean; onToggle: () => void; children: ReactNode; className: string }) {
  const keep = useKeepPlace<HTMLButtonElement>(open);
  return (
    <button type="button" ref={keep.ref} className={className} aria-expanded={open} onClick={() => (keep.mark(), onToggle())}>
      <svg className="develop-fold-chevron" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 4L10 8L6 12" /></svg>
      {children}
    </button>
  );
}

/** The clock of a running turn, once a second. */
export function useNow(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [on]);
  return now;
}

/** The person's message, with Copy on hover or focus (a long press on a phone). */
export function PersonMessage({ text, images = [], extra }: { text: string; /** The pictures sent with it. */ images?: TurnImage[]; /** Rewind: more message actions ("Rewind to here"). */ extra?: ReactNode }) {
  const { t } = useLang();
  const { sentImage } = useTranscriptActions();
  const pictures = images.flatMap((im) => ("data" in im ? [{ src: imageURL(im), alt: im.name }] : sentImage ? [{ src: sentImage(im.id), alt: "" }] : []));
  // Elements picked in the Preview tab travel as a block after the words: drawn as chips.
  const picked = useMemo(() => parsePicked(text), [text]);
  return (
    <div className="develop-msg-wrap person">
      <div className="msg user develop-person" dir="auto">
        {pictures.length > 0 && <span className="develop-person-images">{pictures.map((p, i) => <img key={i} {...p} />)}</span>}
        {picked ? (
          <>
            <LongWords text={picked.words} />
            <PickedElements picks={picked.picks} />
          </>
        ) : <LongWords text={text} />}
      </div>
      <div className="develop-actions">
        <CopyButton text={text} label={t("develop.t.copy")} />
        {extra}
      </div>
    </div>
  );
}

/** Under a turn that changed files: each file with `+/-`, and Review for the Changes panel at this turn. */
export function ChangesCard({ turn }: { turn: DevTurn }) {
  const { t } = useLang();
  const { cwd, onReview, onOpenFile } = useTranscriptActions();
  const [all, setAll] = useState(false);
  const files = turnChanges(turn);
  if (!files.length) return null;
  const added = files.reduce((n, f) => n + f.added, 0);
  const removed = files.reduce((n, f) => n + f.removed, 0);
  const shown = all || files.length <= CHANGES_MAX ? files : files.slice(0, CHANGES_SHOWN);
  const rel = (p: string) => (cwd && p.replace(/\\/g, "/").startsWith(`${cwd.replace(/\\/g, "/")}/`) ? p.slice(cwd.length + 1) : p);
  return (
    <section className="develop-changes" aria-label={t(files.length === 1 ? "develop.t.changes1" : "develop.t.changes", { n: files.length })}>
      <div className="develop-changes-head">
        <strong>{t(files.length === 1 ? "develop.t.changes1" : "develop.t.changes", { n: files.length })}</strong>
        <PlusMinus added={added} removed={removed} />
        <button type="button" className="btn2 sm" onClick={() => onReview(turn.id)}>{t("develop.t.review")}</button>
      </div>
      <ul>
        {shown.map((f) => (
          <li key={f.path}>
            <button type="button" className="develop-changes-file" title={f.path} onClick={() => onOpenFile(f.path)}>{rel(f.path)}</button>
            <PlusMinus added={f.added} removed={f.removed} />
          </li>
        ))}
      </ul>
      {shown.length < files.length && (
        <button type="button" className="develop-t-more" onClick={() => setAll(true)}>{t("develop.t.moreFiles", { n: files.length - shown.length })}</button>
      )}
    </section>
  );
}

/** Duration and model, then tokens and cost when the turn's result line carried them. */
export function TurnFooter({ turn }: { turn: DevTurn }) {
  const { t, lang } = useLang();
  const ms = turnDuration(turn);
  const bits: string[] = [];
  if (ms !== undefined) bits.push(fmtDuration(ms, lang));
  if (turn.model) bits.push(turn.model);
  if (turn.usage) bits.push(t("develop.t.tokens", { in: fmtTokensShort(turn.usage.input + turn.usage.cacheRead + turn.usage.cacheWrite), out: fmtTokensShort(turn.usage.output) }));
  if (turn.costUsd !== undefined) bits.push(`${turn.estimated ? "≈ " : ""}$${turn.costUsd < 0.01 ? turn.costUsd.toFixed(4) : turn.costUsd.toFixed(2)}`);
  if (!bits.length) return null;
  return <span className="develop-footer">{bits.join(" · ")}</span>;
}

/**
 * One turn of the agent's: folded once it ended (the summary line, its work one click away, its
 * closing text below), the last few steps while it runs; then the changes card, the footer and the
 * message actions (copy; fork from here on the last reply only: the runtimes fork a conversation at
 * its latest point).
 */
export function AgentTurn({ turn, onAnswer, onFork, last }: { turn: DevTurn; onAnswer?: Answer; onFork?: () => void; last: boolean }) {
  const { t } = useLang();
  const running = turn.end === "running";
  const long = turn.error ? longWords(turn.error) : undefined;
  const [open, setOpen] = useState(false);
  const now = useNow(running);
  const summary = useSummary(turn, now);
  const { lead, work, answer } = foldTurn(turn);
  const reply = turn.steps.flatMap((s) => (s.kind === "text" ? [s.text] : [])).join("\n\n").trim();
  if (!work.length && !answer.length && !lead.length) return null;
  return (
    <div className={`develop-turn ${turn.end}`} data-turn={turn.id}>
      {lead.length > 0 && <StepList steps={lead} />}
      {(work.length > 0 || answer.length > 0) && (
        <div className="msg ai develop-agent">
          {work.length > 0 && (
            <FoldButton className={`develop-fold ${turn.end}${open ? " open" : ""}`} open={open} onToggle={() => setOpen(!open)}>
              <span>{running ? t(work.length === 1 ? "develop.t.earlier1" : "develop.t.earlier", { n: work.length }) : summary}</span>
            </FoldButton>
          )}
          {work.length > 0 && open && <div className="develop-work"><StepList steps={work} onAnswer={onAnswer} /></div>}
          <StepList steps={answer} onAnswer={onAnswer} />
          {!running && <ChangesCard turn={turn} />}
          {!running && turn.error && <p className="develop-turn-error" role="alert">{long && <>{t(long)}<br /></>}{turn.error}</p>}
          {!running && (
            <div className="develop-turn-foot">
              <TurnFooter turn={turn} />
              <div className="develop-actions">
                {reply && <CopyButton text={reply} label={t("develop.t.copy")} />}
                {last && onFork && (
                  <button type="button" className="develop-copy" title={t("develop.t.forkHint")} onClick={onFork}>{t("develop.t.fork")}</button>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
