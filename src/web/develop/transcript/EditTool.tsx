import { useState } from "react";
import { editDiff, filePath, shortPath, toolKind, type FileDiff, type ToolStep } from "../develop-turns.ts";
import { useLang } from "../../i18n.ts";
import { useKeepPlace, useTranscriptActions } from "./context.ts";
import { Output, PlusMinus, Row } from "./Row.tsx";

/** Diff lines shown before "Show all": past this a diff is collapsed. */
export const DIFF_CLAMP = 24;

/**
 * An edit, a write or a patch: the file(s) and `+/-` in the row, the diff built from the call's own
 * input below it (line numbers where the runtime's result gives them), collapsed past a height, and
 * "Open file" for the Files panel. Opens by itself: an edit is what a reader wants to see.
 */
export default function EditTool({ step }: { step: ToolStep }) {
  const { t } = useLang();
  const { cwd } = useTranscriptActions();
  const files = editDiff(step);
  const added = files.reduce((n, f) => n + f.added, 0);
  const removed = files.reduce((n, f) => n + f.removed, 0);
  const named = files.map((f) => f.path).filter(Boolean);
  const path = named[0] ?? (filePath(step.input) || String(step.input.paths ?? step.input.command ?? ""));
  const title = t(toolKind(step.name) === "write" ? "chat.tool.write" : "chat.tool.edit");
  const summary = named.length > 1 ? `${shortPath(named[0]!, cwd)} +${named.length - 1}` : shortPath(path, cwd);
  const failed = step.state === "failed";
  return (
    <Row step={step} glyph={toolKind(step.name) === "write" ? "write" : "edit"} title={title} summary={<span title={path}>{summary}</span>} meta={files.length && (added || removed) ? <PlusMinus added={added} removed={removed} /> : undefined} open={!failed && files.some((f) => f.lines.length > 0)}>
      {files.map((f, i) => <FileDiffView key={`${f.path}:${i}`} file={f} />)}
      {(failed || !files.length) && step.output && <Output text={step.output} failed={failed} />}
    </Row>
  );
}

/** One file's diff: its name with "Open file", the lines, collapsed past `DIFF_CLAMP` lines. */
export function FileDiffView({ file }: { file: FileDiff }) {
  const { t } = useLang();
  const { cwd, onOpenFile } = useTranscriptActions();
  const [all, setAll] = useState(false);
  const keep = useKeepPlace<HTMLButtonElement>(all);
  const lines = all ? file.lines : file.lines.slice(0, DIFF_CLAMP);
  const numbered = file.lines.some((l) => l.old !== undefined || l.new !== undefined);
  const firstLine = file.lines.find((l) => l.new !== undefined)?.new;
  return (
    <div className="develop-diff">
      <div className="develop-diff-head">
        <span className="develop-diff-path" title={file.path}>{shortPath(file.path, cwd) || "—"}</span>
        <PlusMinus added={file.added} removed={file.removed} />
        {file.path && (
          <button type="button" className="develop-link" onClick={() => onOpenFile(file.path, firstLine)}>
            {t("develop.t.openFile")}
          </button>
        )}
      </div>
      {lines.length > 0 && (
        <div className={`develop-diff-lines${numbered ? " numbered" : ""}`} role="table" aria-label={t("develop.t.diffOf", { path: shortPath(file.path, cwd) })}>
          {lines.map((l, i) => (
            <div key={i} role="row" className={`develop-diff-line ${l.t === "+" ? "add" : l.t === "-" ? "del" : "ctx"}`}>
              {numbered && <span className="develop-diff-no" aria-hidden="true">{l.old ?? ""}</span>}
              {numbered && <span className="develop-diff-no" aria-hidden="true">{l.new ?? ""}</span>}
              <span className="develop-diff-sign" aria-hidden="true">{l.t === " " ? "" : l.t === "-" ? "−" : "+"}</span>
              <span className="develop-diff-text">{l.text || " "}</span>
            </div>
          ))}
        </div>
      )}
      {file.lines.length > DIFF_CLAMP && (
        <button type="button" ref={keep.ref} className="develop-t-more" onClick={() => (keep.mark(), setAll(!all))}>
          {all ? t("develop.t.less") : t("develop.t.allLines", { n: file.lines.length })}
        </button>
      )}
    </div>
  );
}
