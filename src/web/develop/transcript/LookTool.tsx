import { filePath, resultCount, shortPath, toolKind, type ToolStep } from "../develop-turns.ts";
import { useLang } from "../../i18n.ts";
import { useTranscriptActions } from "./context.ts";
import { Clamped } from "./BashTool.tsx";
import { Row } from "./Row.tsx";

/**
 * A read or a search, one line: the file (a read's range when it asked for one) or the pattern with
 * where it looked, and the count it came back with (lines read, files or matches found). The output
 * is one click away; a read's file opens in the Files panel.
 */
export default function LookTool({ step }: { step: ToolStep }) {
  const { t } = useLang();
  const { cwd, onOpenFile } = useTranscriptActions();
  const read = toolKind(step.name) === "read";
  const n = resultCount(step);
  if (read) {
    const path = filePath(step.input);
    const offset = typeof step.input.offset === "number" ? step.input.offset : undefined;
    const limit = typeof step.input.limit === "number" ? step.input.limit : undefined;
    const range = offset !== undefined ? `:${offset}${limit ? `–${offset + limit - 1}` : ""}` : "";
    return (
      <Row step={step} glyph="read" title={t("chat.tool.read")} summary={<span title={path}>{shortPath(path, cwd)}{range}</span>} meta={n !== null ? t("develop.t.lines", { n }) : undefined}>
        {path && (
          <button type="button" className="develop-link" onClick={() => onOpenFile(path, offset)}>
            {t("develop.t.openFile")}
          </button>
        )}
        {step.output && <Clamped text={step.output} failed={step.state === "failed"} />}
      </Row>
    );
  }
  const pattern = String(step.input.pattern ?? step.input.query ?? step.input.path ?? "");
  const where = typeof step.input.path === "string" && step.input.pattern ? shortPath(step.input.path, cwd) : typeof step.input.glob === "string" ? step.input.glob : "";
  return (
    <Row step={step} glyph="search" title={step.name === "Glob" ? t("develop.t.glob") : t("chat.tool.search")} summary={<span title={pattern}><code>{pattern}</code>{where && <span className="develop-quiet-in"> {t("develop.t.in", { where })}</span>}</span>} meta={n !== null ? t("develop.t.found", { n }) : undefined}>
      {step.output ? <Clamped text={step.output} failed={step.state === "failed"} /> : undefined}
    </Row>
  );
}
