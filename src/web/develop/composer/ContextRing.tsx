import { useEffect, useRef, useState } from "react";
import { contextFill, ringDash, shortCount } from "../develop-composer-rules.ts";
import { LOCALE, useLang } from "../../i18n.ts";

/**
 * The context ring at the composer's edge (docs/develop.md#composer): how full the context window
 * is, from what the runtime reported (tokens of its newest call, the window of its model). Hidden
 * when either is missing: never guessed. Its popover: tokens used and left, the session's cost so
 * far when known, and Compact now where the runtime can (docs/develop.md#compact).
 */

const R = 7;

export default function ContextRing({ tokens, window, costUsd, estimated, onCompact, compactNote, from = 0, initialOpen = false }: {
  tokens?: number;
  window?: number;
  /** The session's cost so far, from the shell's totals; absent when not known. */
  costUsd?: number | null;
  /** Some of the cost is worked out at list prices. */
  estimated?: boolean;
  /** Compact now; absent when the runtime cannot. */
  onCompact?: () => void;
  /** When it will act, if not at once (a message). */
  compactNote?: string;
  /** Shown once this share of the window is used. */
  from?: number;
  initialOpen?: boolean;
}) {
  const { t, lang } = useLang();
  const [open, setOpen] = useState(initialOpen);
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => !wrap.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);
  const fill = contextFill(tokens, window);
  if (!fill || fill.ratio < from) return null;
  const pct = Math.round(fill.ratio * 100);
  const fmt = (n: number) => n.toLocaleString(LOCALE[lang]);
  const label = t("develop.ring.label", { pct });
  return (
    <div className="develop-ring-wrap" ref={wrap}>
      <button type="button" className={`develop-ring ${fill.level}`} title={label} aria-label={label} aria-expanded={open} onClick={() => setOpen(!open)} onKeyDown={(e) => e.key === "Escape" && open && (e.stopPropagation(), setOpen(false))}>
        <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
          <circle cx="9" cy="9" r={R} className="develop-ring-track" />
          <circle cx="9" cy="9" r={R} className="develop-ring-fill" strokeDasharray={ringDash(fill.ratio, R)} transform="rotate(-90 9 9)" />
        </svg>
        <span className="develop-ring-num" aria-hidden="true">
          {pct}%
        </span>
      </button>
      {open && (
        <div className="develop-ring-pop" role="dialog" aria-label={t("develop.ring.title")}>
          <div className="develop-ring-head">
            <strong>{t("develop.ring.title")}</strong>
            <span className="develop-ring-pct">{pct}%</span>
          </div>
          <div className="develop-ring-bar" aria-hidden="true">
            <span className={fill.level} style={{ width: `${pct}%` }} />
          </div>
          <p>{t("develop.ring.used", { used: fmt(fill.used), window: fmt(fill.window) })}</p>
          <p>{t("develop.ring.left", { left: shortCount(fill.left) })}</p>
          {typeof costUsd === "number" && <p>{t("develop.ring.cost", { cost: `${estimated ? "≈ " : ""}$${costUsd.toFixed(costUsd < 1 ? 3 : 2)}` })}</p>}
          <p className="develop-ring-note">{t("develop.ring.asOf")}</p>
          {onCompact ? (
            <button
              type="button"
              className="btn2 sm ghost develop-ring-compact"
              onClick={() => {
                setOpen(false);
                onCompact();
              }}
            >
              {t("develop.ring.compact")}
            </button>
          ) : (
            <p className="develop-ring-note">{t("develop.ring.noCompact")}</p>
          )}
          {onCompact && compactNote && <p className="develop-ring-note">{compactNote}</p>}
        </div>
      )}
    </div>
  );
}
