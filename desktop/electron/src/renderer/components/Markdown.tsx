/**
 * A result's Markdown drawn as React elements from marked's tokens — never as HTML. Raw HTML in
 * the text is shown as text; an image is not loaded (no remote loads) and shows as a link; a link
 * opens in the system browser through the main process, and only when it is http(s) or mailto.
 */
import { Lexer, type Token, type Tokens } from "marked";
import type { ReactNode } from "react";
import { safeExternalUrl } from "../../shared/platform.ts";
import { bridge } from "../app-context.ts";

function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  const safe = safeExternalUrl(href);
  if (!safe) return <>{children}</>;
  return (
    <a
      href={safe}
      title={safe}
      onClick={(e) => {
        e.preventDefault();
        bridge().openExternal(safe);
      }}
    >
      {children}
    </a>
  );
}

function inline(tokens: Token[] | undefined, key = "i"): ReactNode[] {
  return (tokens ?? []).map((tok, i) => {
    const k = `${key}.${i}`;
    switch (tok.type) {
      case "strong":
        return <strong key={k}>{inline((tok as Tokens.Strong).tokens, k)}</strong>;
      case "em":
        return <em key={k}>{inline((tok as Tokens.Em).tokens, k)}</em>;
      case "del":
        return <del key={k}>{inline((tok as Tokens.Del).tokens, k)}</del>;
      case "codespan":
        return <code key={k}>{(tok as Tokens.Codespan).text}</code>;
      case "br":
        return <br key={k} />;
      case "link": {
        const l = tok as Tokens.Link;
        return (
          <ExternalLink key={k} href={l.href}>
            {inline(l.tokens, k)}
          </ExternalLink>
        );
      }
      case "image": {
        const im = tok as Tokens.Image;
        return (
          <ExternalLink key={k} href={im.href}>
            {im.text || im.href}
          </ExternalLink>
        );
      }
      case "text": {
        const tx = tok as Tokens.Text;
        return tx.tokens?.length ? <span key={k}>{inline(tx.tokens, k)}</span> : <span key={k}>{decode(tx.text)}</span>;
      }
      case "escape":
        return <span key={k}>{(tok as Tokens.Escape).text}</span>;
      case "html":
        return <span key={k}>{(tok as Tokens.HTML).text}</span>;
      default:
        return <span key={k}>{"raw" in tok ? String(tok.raw) : ""}</span>;
    }
  });
}

function block(tokens: Token[], key = "b"): ReactNode[] {
  const out: ReactNode[] = [];
  tokens.forEach((tok, i) => {
    const k = `${key}.${i}`;
    switch (tok.type) {
      case "space":
      case "def":
        return;
      case "heading": {
        const h = tok as Tokens.Heading;
        const Tag = (`h${Math.min(Math.max(h.depth, 1), 6)}` as "h1");
        out.push(<Tag key={k}>{inline(h.tokens, k)}</Tag>);
        return;
      }
      case "paragraph":
        out.push(<p key={k}>{inline((tok as Tokens.Paragraph).tokens, k)}</p>);
        return;
      case "text": {
        const tx = tok as Tokens.Text;
        out.push(<p key={k}>{tx.tokens?.length ? inline(tx.tokens, k) : decode(tx.text)}</p>);
        return;
      }
      case "code":
        out.push(
          <pre key={k}>
            <code>{(tok as Tokens.Code).text}</code>
          </pre>,
        );
        return;
      case "blockquote":
        out.push(<blockquote key={k}>{block((tok as Tokens.Blockquote).tokens, k)}</blockquote>);
        return;
      case "hr":
        out.push(<hr key={k} />);
        return;
      case "list": {
        const l = tok as Tokens.List;
        const items = l.items.map((it, j) => <li key={`${k}.${j}`}>{listItem(it, `${k}.${j}`)}</li>);
        out.push(
          l.ordered ? (
            <ol key={k} start={typeof l.start === "number" ? l.start : undefined}>
              {items}
            </ol>
          ) : (
            <ul key={k}>{items}</ul>
          ),
        );
        return;
      }
      case "table": {
        const tb = tok as Tokens.Table;
        const align = (a: string | null | undefined): React.CSSProperties | undefined => (a === "right" || a === "center" ? { textAlign: a } : undefined);
        out.push(
          <div key={k} className="as-md__table">
          <table>
            <thead>
              <tr>
                {tb.header.map((c, j) => (
                  <th key={j} style={align(tb.align[j])}>
                    {inline(c.tokens, `${k}.h${j}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {tb.rows.map((row, r) => (
                <tr key={r}>
                  {row.map((c, j) => (
                    <td key={j} style={align(tb.align[j])}>
                      {inline(c.tokens, `${k}.${r}.${j}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          </div>,
        );
        return;
      }
      case "html":
        out.push(<p key={k}>{(tok as Tokens.HTML).text}</p>);
        return;
      default:
        if ("raw" in tok && String(tok.raw).trim()) out.push(<p key={k}>{String(tok.raw)}</p>);
    }
  });
  return out;
}

/** A list item: tight items hold text tokens drawn inline, loose ones hold blocks. */
function listItem(it: Tokens.ListItem, key: string): ReactNode[] {
  const out: ReactNode[] = [];
  if (it.task) out.push(<span key={`${key}.c`}>{it.checked ? "☑ " : "☐ "}</span>);
  for (const [j, tok] of it.tokens.entries()) {
    if (tok.type === "text" && !it.loose) out.push(<span key={`${key}.${j}`}>{(tok as Tokens.Text).tokens?.length ? inline((tok as Tokens.Text).tokens, `${key}.${j}`) : decode((tok as Tokens.Text).text)}</span>);
    else if (tok.type === "checkbox") continue;
    else out.push(...block([tok], `${key}.${j}`));
  }
  return out;
}

/** marked escapes `&<>"'` in text tokens; React escapes again, so turn them back first. */
function decode(s: string): string {
  return s.replace(/&(amp|lt|gt|quot|#39);/g, (_m, e: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[e] ?? _m);
}

export function Markdown({ text }: { text: string }) {
  const tokens = new Lexer({ gfm: true, breaks: true }).lex(text);
  return <div className="as-md">{block(tokens)}</div>;
}
