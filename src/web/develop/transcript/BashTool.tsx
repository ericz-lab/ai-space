import { useState } from "react";
import { exitCode, lastLines, type ToolStep } from "../develop-turns.ts";
import { LEFT_OUT } from "../../../space/runtimes/tool-text.ts";
import { fmtDuration } from "../../format.ts";
import { useLang } from "../../i18n.ts";
import { useKeepPlace } from "./context.ts";
import { Row } from "./Row.tsx";

/** Output lines a command shows before "earlier lines": the last ones, where the outcome is. */
export const BASH_TAIL = 8;

/**
 * A command (Claude Code's Bash, Codex's command execution): the command in the row with its
 * description, its exit status and how long it took on the right; below, the command whole and the
 * output's last lines (live while it runs), the earlier ones one click away.
 */
export default function BashTool({ step }: { step: ToolStep }) {
  const { t, lang } = useLang();
  const command = String(step.input.command ?? step.input.cmd ?? "");
  const description = typeof step.input.description === "string" ? step.input.description : "";
  const code = exitCode(step);
  const took = step.startedAt !== undefined && step.endedAt !== undefined ? step.endedAt - step.startedAt : typeof step.result?.durationMs === "number" ? step.result.durationMs : undefined;
  const meta = (
    <>
      {code !== null && step.state !== "background" && <span className={`develop-exit${code === 0 ? "" : " bad"}`}>{t("develop.t.exit", { code })}</span>}
      {took !== undefined && took >= 1000 && <span className="develop-took">{fmtDuration(took, lang)}</span>}
    </>
  );
  const first = command.split("\n")[0] ?? "";
  return (
    <Row step={step} glyph="bash" title={description || t("chat.tool.bash")} summary={<code title={command}>{first}</code>} meta={meta} open={step.state === "running" || step.state === "failed"}>
      <pre className="develop-cmd">
        <span aria-hidden="true">$ </span>
        {command}
      </pre>
      {step.output && <Clamped text={step.output} failed={step.state === "failed"} />}
    </Row>
  );
}

/** An output clamped to its last lines, the rest one click away. */
export function Clamped({ text: said, failed }: { text: string; failed?: boolean }) {
  const { t } = useLang();
  const text = said.replace(LEFT_OUT, (_, n: string) => t("chat.step.leftOut", { n }));
  const [all, setAll] = useState(false);
  const keep = useKeepPlace<HTMLButtonElement>(all);
  const { hidden, lines } = lastLines(text, BASH_TAIL);
  return (
    <div className={`develop-out${failed ? " failed" : ""}`}>
      {hidden > 0 && (
        <button type="button" ref={keep.ref} className="develop-t-more" onClick={() => (keep.mark(), setAll(!all))}>
          {all ? t("develop.t.less") : t(hidden === 1 ? "develop.t.earlierLine1" : "develop.t.earlierLines", { n: hidden })}
        </button>
      )}
      <pre>{all ? text : lines.join("\n")}</pre>
    </div>
  );
}
