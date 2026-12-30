import { useRef } from "react";
import type { ChatStep } from "../../../space/agents/steps.ts";
import { NoticeStep } from "../../ChatToolRow.tsx";
import { DelegationResult, DelegationStep } from "../../ChatWork.tsx";
import { parseResultHeader } from "../../../space/agents/delegation-view.ts";
import { toolKind, type DevStep, type ToolStep } from "../develop-turns.ts";
import { fmtTokensShort } from "../../format.ts";
import { useLang } from "../../i18n.ts";
import AgentTool from "./AgentTool.tsx";
import ApprovalCard, { type Answer } from "./ApprovalCard.tsx";
import BashTool from "./BashTool.tsx";
import EditTool from "./EditTool.tsx";
import LookTool from "./LookTool.tsx";
import Markdown from "./Markdown.tsx";
import { GenericTool, McpTool } from "./McpTool.tsx";
import ThinkingRow from "./ThinkingRow.tsx";
import TodoTool from "./TodoTool.tsx";
import WebTool from "./WebTool.tsx";

/** A tool call drawn by its renderer, chosen by the tool's name; any other tool by the generic one. */
export function ToolView({ step, onAnswer }: { step: ToolStep; onAnswer?: Answer }) {
  switch (toolKind(step.name)) {
    case "edit":
    case "write":
      return <EditTool step={step} />;
    case "bash":
      return <BashTool step={step} />;
    case "read":
    case "search":
      return <LookTool step={step} />;
    case "web":
      return <WebTool step={step} />;
    case "todo":
      return <TodoTool step={step} />;
    case "task":
      return <AgentTool step={step}><StepList steps={step.children} onAnswer={onAnswer} /></AgentTool>;
    case "mcp":
      return <McpTool step={step} />;
    default:
      return <GenericTool step={step} />;
  }
}

/** Where the context was compacted: a divider with what it held before, when the runtime said. */
export function CompactDivider({ step }: { step: Extract<DevStep, { kind: "compact" }> }) {
  const { t } = useLang();
  return (
    <div className="develop-compact" role="separator" aria-label={t("develop.t.compacted")}>
      <span>
        {t(step.trigger === "manual" ? "develop.t.compactedAsked" : "develop.t.compacted")}
        {step.preTokens !== undefined && ` · ${t("develop.t.compactedFrom", { n: fmtTokensShort(step.preTokens) })}`}
      </span>
    </div>
  );
}

function StepView({ step, onAnswer }: { step: DevStep; onAnswer?: Answer }) {
  const { t } = useLang();
  switch (step.kind) {
    case "text":
      return step.text.trim() ? <Markdown text={step.text} live={step.live} /> : null;
    case "thinking":
      return <ThinkingRow step={step} />;
    case "tool":
      return <ToolView step={step} onAnswer={onAnswer} />;
    case "approval":
      return <ApprovalCard step={step} onAnswer={onAnswer} />;
    case "steer":
      return parseResultHeader(step.text) ? <DelegationResult text={step.text} /> : <div className="chat-steer"><b>↳ {t("chat.steerYou")}</b> {step.text}</div>;
    case "notice": {
      const asChat: ChatStep = { id: step.id, kind: "notice", name: "", text: step.text, output: step.detail, state: "completed" };
      return <NoticeStep step={asChat} />;
    }
    case "delegation":
      return <DelegationStep id={step.delegation} delegation={step.view} />;
    case "compact":
      return <CompactDivider step={step} />;
  }
}

/** Steps in order; calls in a row stack as one tight list between paragraphs, as the chat's do. */
export function StepList({ steps, onAnswer }: { steps: DevStep[]; onAnswer?: Answer }) {
  const groups: (DevStep | DevStep[])[] = [];
  // A list of calls keeps its element when earlier ones are put before those it had.
  const names = useRef(new Map<string, string>()).current;
  const nameOf = (g: DevStep[]) => {
    const name = g.map((s) => names.get(s.id)).find((x) => x !== undefined) ?? g[0]!.id;
    for (const s of g) names.set(s.id, name);
    return name;
  };
  for (const s of steps) {
    const last = groups.at(-1);
    const row = s.kind === "tool" || s.kind === "thinking";
    if (row && Array.isArray(last)) last.push(s);
    else groups.push(row ? [s] : s);
  }
  return (
    <>
      {groups.map((g) => (Array.isArray(g) ? <div key={nameOf(g)} className="chat-tools develop-tools">{g.map((s) => <StepView key={s.id} step={s} onAnswer={onAnswer} />)}</div> : <StepView key={g.id} step={g} onAnswer={onAnswer} />))}
    </>
  );
}
