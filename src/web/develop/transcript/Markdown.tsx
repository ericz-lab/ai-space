import { memo, type MouseEvent } from "react";
import { mdHtml } from "../../chat-markdown.ts";
import { useCopied } from "../../clipboard.ts";
import { useLang } from "../../i18n.ts";
import { useTranscriptActions } from "./context.ts";

/**
 * A reply's Markdown with its code blocks drawn apart: the language the fence names as a label and a
 * Copy button. The rest goes through the chat's renderer (`mdHtml`). No syntax colouring: a
 * highlighter is a dependency the page does not need to read a reply.
 */

export type Part = { kind: "md"; text: string } | { kind: "code"; lang: string; code: string; open: boolean };

/** Split Markdown at its fenced code blocks (``` or ~~~, at the line's start); an unclosed one runs to the end (a streaming reply). */
export function splitFences(source: string): Part[] {
  const parts: Part[] = [];
  const lines = source.split("\n");
  let md: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const fence = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/.exec(lines[i]!);
    if (!fence) {
      md.push(lines[i]!);
      continue;
    }
    if (md.join("\n").trim()) parts.push({ kind: "md", text: md.join("\n") });
    md = [];
    const marker = fence[1]!;
    const code: string[] = [];
    let closed = false;
    while (++i < lines.length) {
      if (new RegExp(`^ {0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}\\s*$`).test(lines[i]!)) {
        closed = true;
        break;
      }
      code.push(lines[i]!);
    }
    parts.push({ kind: "code", lang: fence[2] ?? "", code: code.join("\n"), open: !closed });
  }
  if (md.join("\n").trim()) parts.push({ kind: "md", text: md.join("\n") });
  return parts;
}

export function CopyButton({ text, label, className = "" }: { text: string; label: string; className?: string }) {
  const { t } = useLang();
  const { copied, copy } = useCopied(1500);
  return (
    <button type="button" className={`develop-copy ${className}`} onClick={() => void copy(text)} aria-live="polite">
      {copied !== null ? t("develop.t.copied") : label}
    </button>
  );
}

export function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const { t } = useLang();
  return (
    <div className="develop-code">
      <div className="develop-code-head">
        <span className="develop-code-lang">{lang || t("develop.t.code")}</span>
        <CopyButton text={code} label={t("develop.t.copy")} />
      </div>
      <pre><code>{code}</code></pre>
    </div>
  );
}

// List and status updates also render the surrounding conversation. Replacing unchanged
// innerHTML discards the reader's DOM selection and the browser's scroll anchor.
const Markdown = memo(function Markdown({ text, live }: { text: string; live?: boolean }) {
  const { md, onOpenFile } = useTranscriptActions();
  const openFile = (e: MouseEvent) => {
    const file = e.target instanceof Element ? e.target.closest<HTMLElement>("button[data-file]") : null;
    if (file) onOpenFile(file.dataset.file!, Number(file.dataset.line) || undefined);
  };
  return (
    <div className={`md develop-md${live ? " live" : ""}`} onClick={openFile}>
      {splitFences(text).map((p, i) => (p.kind === "code" ? <CodeBlock key={i} lang={p.lang} code={p.code} /> : <div key={i} dangerouslySetInnerHTML={{ __html: mdHtml(p.text, md) }} />))}
    </div>
  );
});

export default Markdown;
