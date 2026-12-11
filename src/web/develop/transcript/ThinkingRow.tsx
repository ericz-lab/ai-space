import { useState } from "react";
import { type DevStep } from "../develop-turns.ts";
import { fmtDuration } from "../../format.ts";
import { useLang } from "../../i18n.ts";

/**
 * The agent's thinking: a quiet line, folded; what it thought one click away when the runtime kept
 * it (Claude Code often keeps only that it thought, and for how long).
 */
export default function ThinkingRow({ step }: { step: Extract<DevStep, { kind: "thinking" }> }) {
  const { t, lang } = useLang();
  const [open, setOpen] = useState(false);
  const text = step.text.trim();
  const label = step.ms !== undefined && step.ms >= 1000 ? t("develop.t.thoughtFor", { time: fmtDuration(step.ms, lang) }) : t("develop.t.thought");
  return (
    <div className={`develop-thinking${open ? " open" : ""}`}>
      <button type="button" className="develop-thinking-row" disabled={!text} aria-expanded={text ? open : undefined} onClick={() => setOpen(!open)}>
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" aria-hidden="true">
          <path d="M5.6 12.2H10.4M6.4 14.2H9.6M8 1.8A4.6 4.6 0 0 0 5.3 10.1V10.6H10.7V10.1A4.6 4.6 0 0 0 8 1.8Z" />
        </svg>
        <span>{label}</span>
      </button>
      {open && text && <p className="develop-thinking-text">{text}</p>}
    </div>
  );
}
