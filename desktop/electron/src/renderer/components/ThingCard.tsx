import { useState } from "react";
import { type Card, toCard } from "../../shared/things.ts";
import { relativeTime } from "../../shared/time.ts";
import type { Problem, Result, TopicItem } from "../../shared/types.ts";
import { bridge, useApp } from "../app-context.ts";
import { LeafMark } from "./icons.tsx";

/** The thumbnail: the result's first lines as quiet text on a sheet, or the design's blank page schematic. */
function Thumb({ card }: { card: Card }) {
  return (
    <div className="as-card__thumb">
      <div className="as-sch">
        <div className="as-sch__sheet">
          {card.preview.length ? (
            <div className="as-sch-text">
              {card.preview.map((line, i) => (
                <p key={i}>{line}</p>
              ))}
            </div>
          ) : (
            <div className="as-sch-doc">
              <div className="as-sch-doc__lines">
                <i className="t" />
                <i />
                <i style={{ "--w": "86%" } as React.CSSProperties} />
                <i style={{ "--w": "64%" } as React.CSSProperties} />
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** Run an action through the bridge; its failure is said under the card. */
export function useAction(onDone: () => void) {
  const { t } = useApp();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const run = async (fn: () => Promise<Result<unknown>>) => {
    if (busy) return;
    setBusy(true);
    setErr("");
    const r = await fn();
    setBusy(false);
    if (!r.ok) setErr(t("action.failed", { error: problemWords(r.problem, t) }));
    onDone();
  };
  return { busy, err, run };
}

export function problemWords(p: Problem, t: ReturnType<typeof useApp>["t"]): string {
  if (p.kind === "signin") return t("status.signin.title");
  if (p.kind === "not-found" || p.kind === "offline") return t("status.offline.title");
  if (p.kind === "gone") return p.message ?? t("status.gone.title");
  return p.message ?? t("status.error.title");
}

export function ThingCard({ item, now, onOpen, onChanged }: { item: TopicItem; now: number; onOpen: () => void; onChanged: () => void }) {
  const { lang, t } = useApp();
  const card = toCard(item);
  const act = useAction(onChanged);
  const stop = (e: React.MouseEvent) => e.stopPropagation();
  const time = relativeTime(card.at, now, lang);
  const sep = <span className="as-card__sep">·</span>;

  return (
    <article className={`as-card as-card--${card.kind} as-card--open`} onClick={onOpen} role="link" tabIndex={0} onKeyDown={(e) => e.key === "Enter" && onOpen()}>
      {card.kind === "confirm" ? (
        <div className="as-card__ask">
          <p className="as-card__question">{card.question || t("detail.ask")}</p>
          {card.approval && (
            <div className="as-card__actions" onClick={stop}>
              <button className="as-btn" disabled={act.busy} onClick={() => act.run(() => bridge().orders.answer(card.approval!.key, "allow"))}>
                {t("action.confirm")}
              </button>
              <button className="as-btn as-btn--quiet" disabled={act.busy} onClick={() => act.run(() => bridge().orders.answer(card.approval!.key, "deny"))}>
                {t("action.cancel")}
              </button>
            </div>
          )}
        </div>
      ) : (
        <Thumb card={card} />
      )}
      <h3 className="as-card__title">{card.title}</h3>
      {act.err ? (
        <p className="as-card__meta as-note--danger">
          <span>{act.err}</span>
        </p>
      ) : (
        <p className="as-card__meta">
          <LeafMark state={card.state} />
          {card.kind === "running" ? (
            <span className="as-card__step">{t("state.working.step")}</span>
          ) : (
            <>
              <span className="as-card__status">{t(`state.${card.state}`)}</span>
              {sep}
              {card.kind === "failed" && card.reason ? <span className="as-card__reason">{card.reason}</span> : <span className="as-num">{time}</span>}
              {card.kind === "failed" && (
                <button className="as-btn as-btn--text" disabled={act.busy} onClick={(e) => (stop(e), act.run(() => bridge().orders.resend(card.id)))}>
                  {t("action.retry")}
                </button>
              )}
            </>
          )}
        </p>
      )}
      {card.kind === "running" && <div className="as-card__progress as-card__progress--sweep" />}
    </article>
  );
}
