import { memo, type MouseEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { splitChoices } from "../../../space/agents/choices.ts";
import { fencedAt, mdBlocks } from "../../chat-markdown.ts";
import { useCopied } from "../../clipboard.ts";
import { useLang } from "../../i18n.ts";
import { isMath, sameMath } from "../../math.ts";
import { savesFile } from "../../reply-file.ts";
import { useTranscriptActions } from "./context.ts";

/**
 * A reply's Markdown with its code blocks drawn apart: the language the fence names as a label and a
 * Copy button. The rest goes through the chat's renderer (`mdBlocks`). No syntax colouring: a
 * highlighter is a dependency the page does not need to read a reply.
 */

export type Part = { kind: "md"; text: string } | { kind: "code"; lang: string; code: string; open: boolean };

/** Split Markdown at its code blocks (``` or ~~~, a list's too); an unclosed one runs to the end (a streaming reply). */
export function splitFences(source: string): Part[] {
  const parts: Part[] = [];
  const lines = source.split("\n");
  let md: string[] = [];
  const words = () => {
    if (md.join("\n").trim()) parts.push({ kind: "md", text: md.join("\n") });
    md = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const fence = fencedAt(lines, i);
    if (!fence) {
      md.push(lines[i]!);
      continue;
    }
    words();
    parts.push({ kind: "code", lang: fence.info.split(/\s/)[0]!, code: fence.code, open: !fence.closed });
    i = fence.end;
  }
  words();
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

/** Makes the children of `at`, from the nth on, those of `next`, keeping each element that says the same: a picture in it stays as it was loaded. */
function redraw(at: Node, next: Node, from = 0) {
  const old = [...at.childNodes].slice(from);
  const now = [...next.childNodes];
  now.forEach((n, i) => {
    const o = old[i];
    if (!o) at.appendChild(n);
    else if (o.isEqualNode(n) || sameMath(o, n)) return;
    else if (!isMath(n) && n.hasChildNodes() && o.cloneNode(false).isEqualNode(n.cloneNode(false))) redraw(o, n);
    else at.replaceChild(n, o);
  });
  for (const o of old.slice(now.length)) at.removeChild(o);
}

/**
 * Words between two code blocks. As they are written the finished blocks stay the elements they are:
 * written anew with every piece, a picture was without its height for a frame, and the page went up
 * and down by it 25 times a second. React draws the first state and leaves the rest to `redraw`.
 */
const Prose = memo(function Prose({ text }: { text: string }) {
  const { md } = useTranscriptActions();
  const blocks = useMemo(() => mdBlocks(text, md), [text, md]);
  const [first] = useState(() => ({ __html: blocks.join("") }));
  const box = useRef<HTMLDivElement>(null);
  const drawn = useRef(blocks);
  useLayoutEffect(() => {
    const was = drawn.current;
    drawn.current = blocks;
    let same = 0;
    // One element a block, unless something else (a translator) was at them.
    if (box.current?.childNodes.length === was.length) while (same < was.length && was[same] === blocks[same]) same++;
    if (!box.current || (same === was.length && same === blocks.length)) return;
    const next = document.createElement("template");
    next.innerHTML = blocks.slice(same).join("");
    redraw(box.current, next.content, same);
  }, [blocks]);
  return <div ref={box} dangerouslySetInnerHTML={first} />;
});

// List and status updates also render the surrounding conversation. Replacing unchanged
// innerHTML discards the reader's DOM selection and the browser's scroll anchor.
const Markdown = memo(function Markdown({ text, live }: { text: string; live?: boolean }) {
  const { t } = useLang();
  const { onOpenFile } = useTranscriptActions();
  const openFile = (e: MouseEvent) => {
    if (savesFile(e, t)) return;
    const file = e.target instanceof Element ? e.target.closest<HTMLElement>("button[data-file]") : null;
    if (file) onOpenFile(file.dataset.file!, Number(file.dataset.line) || undefined);
  };
  return (
    <div className={`md develop-md${live ? " live" : ""}`} onClick={openFile}>
      {splitFences(splitChoices(text).text).map((p, i) => (p.kind === "code" ? <CodeBlock key={i} lang={p.lang} code={p.code} /> : <Prose key={i} text={p.text} />))}
    </div>
  );
});

export default Markdown;
