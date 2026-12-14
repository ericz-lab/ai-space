import type { ToolStep } from "../develop-turns.ts";
import { useLang } from "../../i18n.ts";
import { Clamped } from "./BashTool.tsx";
import { Row } from "./Row.tsx";

/** A web fetch (its address, the host first) or a web search (its query), with what came back one click away. */
export default function WebTool({ step }: { step: ToolStep }) {
  const { t } = useLang();
  const url = typeof step.input.url === "string" ? step.input.url : "";
  const query = String(step.input.query ?? step.input.command ?? "");
  let host = "";
  try {
    host = url ? new URL(url).host : "";
  } catch {
    host = "";
  }
  const rest = host ? url.slice(url.indexOf(host) + host.length) : url;
  return (
    <Row step={step} glyph="web" title={url ? t("develop.t.fetch") : t("develop.t.webSearch")} summary={url ? <span title={url}>{host}<span className="develop-quiet-in">{rest}</span></span> : <span title={query}>{query}</span>}>
      {url && /^https?:/.test(url) && (
        <a className="develop-link" href={url} target="_blank" rel="noopener noreferrer">
          {url}
        </a>
      )}
      {step.output ? <Clamped text={step.output} failed={step.state === "failed"} /> : undefined}
    </Row>
  );
}
