import { useEffect, useRef, useState, type ReactNode } from "react";
import { allCommands, toolSummary, toolVariant, type ChatJob, type ChatStep, type ToolVariant } from "./chat-steps.ts";
import { useLang } from "./i18n.ts";

/** Line glyphs on a 16px grid, drawn in the row's text color (after DeepSeek Harness's tool rows). */
const GLYPHS: Record<ToolVariant | "chevron" | "shield" | "question" | "history" | "compose" | "popout" | "stop" | "send" | "down" | "attach" | "notice" | "plus" | "close" | "gear" | "check" | "board" | "topics" | "calendar" | "rail" | "queue" | "keyboard" | "back" | "refresh" | "group" | "branch" | "fork" | "goal", ReactNode> = {
  notice: <><circle cx="8" cy="8" r="1.8" /><path d="M5 5A4.2 4.2 0 0 0 5 11" /><path d="M11 5A4.2 4.2 0 0 1 11 11" /><path d="M2.8 2.8A7.3 7.3 0 0 0 2.8 13.2" /><path d="M13.2 2.8A7.3 7.3 0 0 1 13.2 13.2" /></>,
  bash: <><path d="M3 4L7 8L3 12" /><path d="M9 12H13" /></>,
  read: <><path d="M4.9 5.9H11.1" /><path d="M4.9 9H8.3" /><rect x="2.5" y="1.8" width="11" height="12.4" rx="1.2" /></>,
  write: <><path d="M8.9 2.2H4.2C3.1 2.2 2.2 3.1 2.2 4.2V11.8C2.2 12.9 3.1 13.8 4.2 13.8H11.8C12.9 13.8 13.8 12.9 13.8 11.8V7.9" /><path d="M7.8 8.2L13.9 2.1" /></>,
  edit: <><path d="M8.9 2.2H4.2C3.1 2.2 2.2 3.1 2.2 4.2V11.8C2.2 12.9 3.1 13.8 4.2 13.8H11.8C12.9 13.8 13.8 12.9 13.8 11.8V7.9" /><path d="M7.8 8.2L13.9 2.1" /></>,
  search: <><circle cx="6.6" cy="6.5" r="5.2" /><path d="M10.3 10.4L14.8 14.9" /></>,
  web: <><circle cx="8" cy="8" r="6.3" /><path d="M1.7 8H14.3" /><path d="M8 1.7C9.8 3.5 10.6 5.7 10.6 8S9.8 12.5 8 14.3C6.2 12.5 5.4 10.3 5.4 8S6.2 3.5 8 1.7Z" /></>,
  code: <><path d="M6.3 1.5L4.5 14.5" /><path d="M11.5 1.5L9.7 14.5" /><path d="M2.4 5.5H14.1" /><path d="M1.9 10.5H13.6" /></>,
  task: <path d="M8 1.8L9.5 6.5L14.2 8L9.5 9.5L8 14.2L6.5 9.5L1.8 8L6.5 6.5Z" />,
  plan: <><path d="M5.5 4H13.5" /><path d="M5.5 8H13.5" /><path d="M5.5 12H13.5" /><circle cx="2.8" cy="4" r=".6" /><circle cx="2.8" cy="8" r=".6" /><circle cx="2.8" cy="12" r=".6" /></>,
  monitor: <><path d="M1.5 8H4.4L6 4.5L8.6 11.5L10.4 8H14.5" /></>,
  other: <><circle cx="8" cy="8" r="1.8" /><path d="M8 1.5V4.2M8 11.8V14.5M1.5 8H4.2M11.8 8H14.5M3.4 3.4L5.3 5.3M10.7 10.7L12.6 12.6M3.4 12.6L5.3 10.7M10.7 5.3L12.6 3.4" /></>,
  chevron: <path d="M4 6L7.3 9.3C7.7 9.7 8.3 9.7 8.7 9.3L12 6" />,
  history: <><path d="M2.6 8A5.4 5.4 0 1 0 4.2 4.2" /><path d="M2.4 2.4V4.6H4.6" /><path d="M8 5V8L10.2 9.4" /></>,
  compose: <><path d="M7.4 2.6H4.4C3.4 2.6 2.6 3.4 2.6 4.4V11.6C2.6 12.6 3.4 13.4 4.4 13.4H11.6C12.6 13.4 13.4 12.6 13.4 11.6V8.6" /><path d="M11.6 1.9L14.1 4.4L8.4 10.1L5.6 10.4L5.9 7.6Z" /></>,
  popout: <><path d="M9.6 2.6H13.4V6.4" /><path d="M13.4 2.6L7.8 8.2" /><path d="M11.4 9.6V11.6C11.4 12.6 10.6 13.4 9.6 13.4H4.4C3.4 13.4 2.6 12.6 2.6 11.6V6.4C2.6 5.4 3.4 4.6 4.4 4.6H6.4" /></>,
  stop: <rect x="4" y="4" width="8" height="8" rx="1.6" fill="currentColor" />,
  send: <><path d="M8 13.2V3.2" /><path d="M3.6 7.4L8 3L12.4 7.4" /></>,
  down: <><path d="M8 2.8V12.8" /><path d="M3.6 8.6L8 13L12.4 8.6" /></>,
  attach: <path d="M13.2 7.6L8.1 12.7C6.7 14.1 4.5 14.1 3.1 12.7C1.7 11.3 1.7 9.1 3.1 7.7L8.4 2.4C9.3 1.5 10.8 1.5 11.7 2.4C12.6 3.3 12.6 4.8 11.7 5.7L6.6 10.8C6.1 11.3 5.4 11.3 4.9 10.8C4.4 10.3 4.4 9.6 4.9 9.1L9.6 4.4" />,
  question: <><circle cx="8" cy="8" r="6.3" /><path d="M6.2 6.3C6.2 5.2 7 4.5 8 4.5S9.8 5.2 9.8 6.2C9.8 7.5 8 7.7 8 9.1" /><path d="M8 11.3V11.4" /></>,
  plus: <><path d="M8 3V13" /><path d="M3 8H13" /></>,
  close: <><path d="M4 4L12 12" /><path d="M12 4L4 12" /></>,
  gear: <><circle cx="8" cy="8" r="2.2" /><path d="M8 1.6V3.2M8 12.8V14.4M1.6 8H3.2M12.8 8H14.4M3.5 3.5L4.6 4.6M11.4 11.4L12.5 12.5M3.5 12.5L4.6 11.4M11.4 4.6L12.5 3.5" /></>,
  check: <path d="M3.2 8.4L6.4 11.4L12.8 4.6" />,
  board: <><rect x="1.8" y="2.4" width="12.4" height="11.2" rx="1.6" /><path d="M6 2.4V13.6" /><path d="M10 2.4V13.6" /></>,
  topics: <><path d="M2.4 4.2C2.4 3.2 3.2 2.4 4.2 2.4H11.8C12.8 2.4 13.6 3.2 13.6 4.2V9.4C13.6 10.4 12.8 11.2 11.8 11.2H6.6L3.6 13.6V11.2C2.9 11 2.4 10.3 2.4 9.4Z" /><path d="M5.2 5.6H10.8" /><path d="M5.2 8.2H8.6" /></>,
  calendar: <><rect x="2" y="3" width="12" height="11" rx="1.6" /><path d="M2 6.6H14" /><path d="M5.2 1.6V4.2" /><path d="M10.8 1.6V4.2" /><path d="M8 8.6V10.4L9.4 11.2" /></>,
  rail: <><rect x="1.8" y="2.4" width="12.4" height="11.2" rx="1.6" /><path d="M10 2.4V13.6" /></>,
  queue: <><path d="M2.6 4H13.4" /><path d="M2.6 8H9.4" /><path d="M2.6 12H7.4" /><path d="M11.6 9.8V14" /><path d="M9.8 12.2L11.6 14L13.4 12.2" /></>,
  keyboard: <><rect x="1.6" y="3.6" width="12.8" height="8.8" rx="1.6" /><path d="M4.4 6.4H4.5M7 6.4H7.1M9.6 6.4H9.7M12 6.4H12.1M5 10H11" /></>,
  back: <path d="M10 3.4L5.8 7.6C5.6 7.8 5.6 8.2 5.8 8.4L10 12.6" />,
  refresh: <><path d="M13.2 8A5.2 5.2 0 1 1 11.6 4.3" /><path d="M11.9 1.9V4.6H9.2" /></>,
  group: <><circle cx="6" cy="5.6" r="2.4" /><path d="M1.8 13.4C1.8 11 3.7 9.4 6 9.4S10.2 11 10.2 13.4" /><path d="M10.4 3.4C11.7 3.6 12.6 4.6 12.6 5.8S11.7 8 10.4 8.2" /><path d="M11.8 9.8C13.3 10.3 14.2 11.6 14.2 13.4" /></>,
  branch: <><circle cx="4.5" cy="3.5" r="1.6" /><circle cx="4.5" cy="12.5" r="1.6" /><circle cx="11.5" cy="5.5" r="1.6" /><path d="M4.5 5.1V10.9" /><path d="M11.5 7.1C11.5 9.6 9.4 10.4 4.5 10.9" /></>,
  fork: <><circle cx="4.5" cy="3.2" r="1.6" /><circle cx="4.5" cy="12.8" r="1.6" /><circle cx="11.5" cy="3.2" r="1.6" /><path d="M4.5 4.8V11.2" /><path d="M11.5 4.8V6.4C11.5 8.2 10.1 9.2 8.3 9.2H6.6C5.4 9.2 4.5 10 4.5 11.2" /></>,
  goal: <><circle cx="8" cy="8" r="6.2" /><circle cx="8" cy="8" r="3.4" /><circle cx="8" cy="8" r=".7" fill="currentColor" /></>,
  shield: <><path d="M6.8 2.1C7.7 1.8 8.7 1.8 9.6 2.1L14.1 3.8V7.1C14.1 11.6 10.8 13.6 8.2 14.6C5.6 13.6 2.3 11.6 2.3 7.1V3.8L6.8 2.1Z" /><path d="M8.2 5.5V8.6" /><path d="M8.2 10.6V10.7" /></>,
};
export const Glyph = ({ name, className, size = 14, weight = 1.1 }: { name: keyof typeof GLYPHS; className?: string; size?: number; weight?: number }) =>
  <svg className={className} width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={weight} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{GLYPHS[name]}</svg>;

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
      {step.output && <div className={step.state === "failed" ? "failed" : ""}><span>{t("chat.step.out")}</span><pre>{step.output}{step.output.length >= 12000 && <small>{"\n"}{t("chat.step.truncated")}</small>}</pre></div>}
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
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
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
  const time = (ms: number) => new Date(ms).toLocaleTimeString(lang === "zh" ? "zh-CN" : "en", { hour: "2-digit", minute: "2-digit" });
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
