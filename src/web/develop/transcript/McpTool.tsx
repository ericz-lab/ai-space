import { mcpName, type ToolStep } from "../develop-turns.ts";
import { useLang } from "../../i18n.ts";
import { Clamped } from "./BashTool.tsx";
import { Row } from "./Row.tsx";

/** The first argument worth a line: a string value, else the arguments as JSON. */
export function argsLine(input: Record<string, unknown>): string {
  const first = Object.values(input).find((v) => typeof v === "string" && v.trim());
  if (typeof first === "string") return first.split("\n")[0]!;
  const json = JSON.stringify(input);
  return json === "{}" ? "" : json;
}

/** An MCP tool: its server and tool name, its first argument; arguments and result one click away. */
export function McpTool({ step }: { step: ToolStep }) {
  const { server, tool } = mcpName(step.name);
  return (
    <Row step={step} glyph="other" title={<><span className="develop-mcp-server">{server}</span> · {tool}</>} summary={argsLine(step.input)}>
      <Io step={step} />
    </Row>
  );
}

/** Any other tool: its name, its first argument; arguments and result one click away. */
export function GenericTool({ step }: { step: ToolStep }) {
  return (
    <Row step={step} glyph="other" title={step.name} summary={argsLine(step.input)}>
      <Io step={step} />
    </Row>
  );
}

function Io({ step }: { step: ToolStep }) {
  const { t } = useLang();
  const args = JSON.stringify(step.input, null, 2);
  return (
    <>
      {args !== "{}" && (
        <div className="develop-out">
          <span className="develop-out-label">{t("chat.step.in")}</span>
          <pre>{args}</pre>
        </div>
      )}
      {step.output && <Clamped text={step.output} failed={step.state === "failed"} />}
    </>
  );
}
