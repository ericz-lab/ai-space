import { useState, type ReactNode } from "react";
import { Glyph } from "../../Glyph.tsx";
import type { ToolStep } from "../develop-turns.ts";
import { useLang } from "../../i18n.ts";

type GlyphName = Parameters<typeof Glyph>[0]["name"];

/**
 * One tool call as a quiet line (the chat's tool row, `.chat-tool`): glyph, title, what it was about,
 * and on the right what came of it (a count, `+/-`, an exit status); a click opens `children`. A
 * running call shimmers; a failed one says so in words, not only in red.
 */
export function Row({ step, glyph, title, summary, meta, children, open: initial = false, tone }: {
  step: Pick<ToolStep, "id" | "name" | "state">;
  glyph: GlyphName;
  title: ReactNode;
  summary?: ReactNode;
  meta?: ReactNode;
  children?: ReactNode;
  open?: boolean;
  tone?: string;
}) {
  const { t } = useLang();
  const [open, setOpen] = useState(initial);
  const expandable = !!children;
  const cue = step.state === "failed" || step.state === "incomplete" || step.state === "running" || step.state === "background" || step.state === "stopped" ? t(`chat.step.${step.state}`) : "";
  return (
    <div className={`chat-tool develop-tool ${step.state}${open ? " open" : ""}${tone ? ` ${tone}` : ""}`} aria-label={step.name}>
      <button type="button" className="chat-tool-row" disabled={!expandable} aria-expanded={expandable ? open : undefined} onClick={() => setOpen(!open)}>
        <span className="chat-tool-lead">
          <Glyph name={glyph} className="chat-tool-glyph" />
          {expandable && <Glyph name="chevron" className="chat-tool-chevron" />}
        </span>
        <span className="chat-tool-title">{title}</span>
        {summary && (
          <>
            <span className="chat-tool-sep" aria-hidden="true" />
            <span className="chat-tool-summary">{summary}</span>
          </>
        )}
        {meta && <span className="develop-tool-meta">{meta}</span>}
        {cue && <span className="chat-tool-cue">{cue}</span>}
      </button>
      {open && children && <div className="develop-tool-body">{children}</div>}
    </div>
  );
}

/** `+12 −3`, in the diff colours, with the words for a screen reader. */
export function PlusMinus({ added, removed }: { added: number; removed: number }) {
  const { t } = useLang();
  return (
    <span className="develop-pm" aria-label={t("develop.t.pm", { added, removed })}>
      <span className="add">+{added}</span> <span className="del">−{removed}</span>
    </span>
  );
}

/** A pre block with a copy button. */
export function Output({ text, failed, label }: { text: string; failed?: boolean; label?: string }) {
  return (
    <div className={`develop-out${failed ? " failed" : ""}`}>
      {label && <span className="develop-out-label">{label}</span>}
      <pre>{text}</pre>
    </div>
  );
}
