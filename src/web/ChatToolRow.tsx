import { useEffect, useRef, useState } from "react";
import { allCommands, toolSummary, toolVariant, type ChatJob, type ChatStep } from "../space/agents/steps.ts";
import { LEFT_OUT } from "../space/runtimes/tool-text.ts";
import { LOCALE, useLang } from "./i18n.ts";
import { Glyph } from "./Glyph.tsx";
import { imeKey } from "./ime-keys.ts";

/**
 * One tool call as a quiet single line: glyph, title, the call's first line. A running call
 * shimmers; once it ends its dot says so, red for a failure and green for a success. A click opens
 * the full input and output.
 */
export function WorkStep({ step }: { step: ChatStep }) {
  const { t } = useLang();
  const [open, setOpen] = useState(false);
  const variant = toolVariant(step.name);
  const title = variant === "other" ? step.name.replace(/^mcp__/, "").replace(/__/g, " · ") : t(`chat.tool.${variant}`);
  const summary = toolSummary(step.text);
  const expandable = !!step.output || step.text.trim() !== summary;
  const cue = step.state === "failed" || step.state === "incomplete" || step.state === "running" || step.state === "background" || step.state === "stopped" ? t(`chat.step.${step.state}`) : "";
  return <div className={`chat-tool ${step.state}${open ? " open" : ""}`} aria-label={step.name}>
    <button type="button" className="chat-tool-row" disabled={!expandable} aria-expanded={expandable ? open : undefined} onClick={() => setOpen(!open)} title={step.text || step.name}>
      <span className="chat-tool-lead"><Glyph name={variant} className="chat-tool-glyph" />{expandable && <Glyph name="chevron" className="chat-tool-chevron" />}</span>
      <span className="chat-tool-title">{title}</span>
      {summary && <><span className="chat-tool-sep" aria-hidden="true" /><span className="chat-tool-summary">{summary}</span></>}
      {cue && <span className="chat-tool-cue">{cue}</span>}
    </button>
    {open && <div className="chat-tool-io">
      {step.text && <div><span>{t("chat.step.in")}</span><pre>{step.text}</pre></div>}
      {step.output && <div className={step.state === "failed" ? "failed" : ""}><span>{t("chat.step.out")}</span><pre>{step.output.replace(LEFT_OUT, (_, n: string) => t("chat.step.leftOut", { n }))}</pre></div>}
    </div>}
  </div>;
}

/**
 * A background job's report the agent read (a Monitor event, a command that ended): a quiet line
 * with the report, its full text one click away (docs/runtimes.md#background-work).
 */
export function NoticeStep({ step }: { step: ChatStep }) {
  const { t } = useLang();
  const [open, setOpen] = useState(false);
  const expandable = !!step.output && step.output.trim() !== step.text.trim();
  return <div className={`chat-notice${open ? " open" : ""}`}>
    <button type="button" className="chat-tool-row" disabled={!expandable} aria-expanded={expandable ? open : undefined} onClick={() => setOpen(!open)} title={step.text}>
      <span className="chat-tool-lead"><Glyph name="notice" className="chat-tool-glyph" />{expandable && <Glyph name="chevron" className="chat-tool-chevron" />}</span>
      <span className="chat-tool-title">{t("chat.notice")}</span>
      <span className="chat-tool-sep" aria-hidden="true" />
      <span className="chat-tool-summary">{step.text}</span>
    </button>
    {open && <div className="chat-tool-io"><div><pre>{step.output}</pre></div></div>}
  </div>;
}

/** A conversation's background jobs (docs/runtimes.md#background-work): a count in the header that opens the list. */
export function JobsBadge({ jobs }: { jobs: ChatJob[] }) {
  const { t, lang } = useLang();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  const badge = useRef<HTMLButtonElement>(null);
  // An open list closes on a click outside it and on Escape (which then goes no further), and
  // Escape gives the focus back to the badge.
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => !root.current?.contains(e.target as Node) && setOpen(false);
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || imeKey(e)) return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      badge.current?.focus();
    };
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("keydown", key, true);
    };
  }, [open]);
  if (!jobs.length) return null;
  const running = jobs.filter((j) => j.status === "running").length;
  const time = (ms: number) => new Date(ms).toLocaleTimeString(LOCALE[lang], { hour: "2-digit", minute: "2-digit" });
  return <span className="chat-jobs" ref={root}>
    <button ref={badge} type="button" className={`chat-jobs-badge${running ? " running" : ""}`} aria-expanded={open} title={t("chat.jobs")} onClick={() => setOpen(!open)}>
      <Glyph name="monitor" size={13} weight={1.3} />{running ? t("chat.jobs.count", { n: running }) : t("chat.jobs")}
    </button>
    {open && <div className="chat-jobs-list" role="list" aria-label={t("chat.jobs")}>
      {[...jobs].reverse().map((j) => <div key={j.id} role="listitem" className={`chat-job ${j.status}`} title={j.summary || j.description}>
        <span className="chat-job-kind">{t(`chat.jobs.kind.${j.kind}`)}</span>
        <span className="chat-job-desc">{j.description || j.id}</span>
        <span className="chat-job-status">{t(`chat.jobs.status.${j.status}`)} · {time(j.endedAt ?? j.startedAt)}</span>
      </div>)}
    </div>}
  </span>;
}

/**
 * A run of tool calls from a past session, folded to one line: what kind of work ran and how many
 * calls, with the calls themselves one click away. Following DeepSeek Harness's process fold, a
 * transcript opens on its answers rather than on its commands.
 */
export function ToolGroup({ steps, folded }: { steps: ChatStep[]; folded: boolean }) {
  const { t } = useLang();
  const [open, setOpen] = useState(!folded);
  return <div className={`chat-tool-group${open ? " open" : ""}`}>
    <button type="button" className="chat-tool-group-head" aria-expanded={open} onClick={() => setOpen(!open)}>
      <span className="chat-tool-lead"><Glyph name="chevron" className="chat-tool-chevron" /></span>
      <span className="chat-tool-group-title">{allCommands(steps) ? t("chat.tools.commands") : t("chat.tools.called")}</span>
      <span className="chat-tool-group-count">{steps.length}</span>
    </button>
    {open && <div className="chat-tools">{steps.map((step) => <WorkStep key={step.id} step={step} />)}</div>}
  </div>;
}
