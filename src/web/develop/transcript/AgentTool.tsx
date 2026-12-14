import type { ReactNode } from "react";
import type { ToolStep } from "../develop-turns.ts";
import { useLang } from "../../i18n.ts";
import { Row } from "./Row.tsx";

/**
 * A sub-agent (Claude Code's Task / Agent): its description and kind in the row, how many steps it
 * took when the stream nested them under the call; below, those steps (`children`, drawn by the
 * transcript's own step list) and its report. A transcript read back has no nested steps: Claude
 * Code keeps a sub-agent's own lines apart.
 */
export default function AgentTool({ step, children }: { step: ToolStep; children?: ReactNode }) {
  const { t } = useLang();
  const description = String(step.input.description ?? step.input.prompt ?? "");
  const kind = typeof step.input.subagent_type === "string" ? step.input.subagent_type : "";
  const n = step.children.filter((c) => c.kind === "tool").length;
  return (
    <Row step={step} glyph="task" title={kind ? `${t("chat.tool.task")} · ${kind}` : t("chat.tool.task")} summary={description} meta={n ? t(n === 1 ? "develop.t.steps1" : "develop.t.steps", { n }) : undefined} open={step.state === "running"}>
      {step.children.length > 0 && <div className="develop-nested">{children}</div>}
      {step.output && <div className="develop-out"><pre>{step.output}</pre></div>}
    </Row>
  );
}
