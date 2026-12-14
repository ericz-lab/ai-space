/**
 * The panel's chat styles for the assistant widget (docs/assistant.md#the-widget), taken from
 * `src/web/styles.css` when the widget is built, so a reply on an app's page looks the way it does
 * in the panel's chat without a second copy of those rules to keep in step.
 *
 * Only the rules of the parts the widget draws with the panel's own components are kept: a rule
 * stays when every class its selector names is one of them (`keepClass`), with the panel's
 * dark-theme root (`:root[data-theme="dark"]`) moved onto the widget's root element. Rules that
 * reach the page (an element alone, `html`, `body`, the panel's layout) are dropped, and so is
 * every `@keyframes` no kept rule names. The tokens those rules read (`--text`, `--glass`, …) are
 * not taken from the panel: the widget's stylesheet sets them from its own palette.
 */

/** The panel's chat-window layout: classes the widget does not draw, though they start with `chat-`. */
const CHAT_LAYOUT = new Set([
  "chat-body", "chat-input", "chat-composer", "chat-hist", "chat-hist-search", "chat-side", "chat-head", "chat-opts", "chat-permission", "chat-model", "chat-machine",
  "chat-narrow", "chat-sub", "chat-sub-fork", "chat-hello", "chat-down", "chat-send", "chat-attach", "chat-image-drafts", "chat-opt-name", "chat-perm-warn", "chat-win", "chat-main",
]);

/** The other classes the panel's reply components use: the message, Markdown, controls, and the steps' states. */
const SHARED = new Set([
  "msg", "ai", "user", "md", "live", "tblwrap", "md-img", "msg-note", "msg-status", "msg-denied", "pending",
  "btn2", "sm", "primary", "ghost", "danger", "field", "form-err", "full-mark",
  "on", "open", "running", "background", "completed", "failed", "incomplete", "stopped", "waiting", "allowed", "denied", "cancelled",
  "done", "error", "timeout", "interrupted", "queued", "refused", "read", "held", "solid", "ended",
]);

/** Families of the chat window's own chrome: its sidebar, tabs, search, header and its buttons. */
const CHAT_CHROME = ["chat-side", "chat-tab", "chat-search", "chat-head", "chat-hbtn", "chat-ava", "chat-name", "chat-new"];

export const keepClass = (c: string): boolean => (c.startsWith("chat-") && !CHAT_LAYOUT.has(c) && !CHAT_CHROME.some((p) => c === p || c.startsWith(`${p}-`))) || SHARED.has(c);

const DARK_ROOT = ':root[data-theme="dark"]';

/** One selector of a list as the widget uses it, or null when it does not apply there. */
export function widgetSelector(selector: string): string | null {
  let s = selector.trim();
  if (!s) return null;
  if (s.startsWith(DARK_ROOT)) s = `.root[data-theme="dark"]${s.slice(DARK_ROOT.length)}`;
  if (/:root|#|\bhtml\b|\bbody\b|\[data-(?!theme)/.test(s)) return null;
  const classes = [...s.matchAll(/\.(-?[A-Za-z_][\w-]*)/g)].map((m) => m[1]!).filter((c) => c !== "root");
  if (!classes.length || !classes.every(keepClass)) return null;
  return s;
}

/** A selector list split at its top-level commas (not those inside `:is(…)` and the like). */
export function splitSelectors(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < list.length; i++) {
    const ch = list[i];
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    else if (ch === "," && depth === 0) {
      out.push(list.slice(start, i));
      start = i + 1;
    }
  }
  out.push(list.slice(start));
  return out;
}

type Block = { prelude: string; body: string };

/** The top-level blocks of a stylesheet, comments removed: `prelude { body }`. */
function blocks(css: string): Block[] {
  const src = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const out: Block[] = [];
  let i = 0;
  while (i < src.length) {
    const open = src.indexOf("{", i);
    const semi = src.indexOf(";", i);
    // A statement at-rule (`@import …;`, `@charset …;`) before the next block: skipped.
    if (semi !== -1 && (open === -1 || semi < open) && src.slice(i, semi).trim().startsWith("@")) { i = semi + 1; continue; }
    if (open === -1) break;
    let depth = 1;
    let j = open + 1;
    let quote: string | null = null;
    for (; j < src.length && depth > 0; j++) {
      const ch = src[j];
      if (quote) { if (ch === "\\") j++; else if (ch === quote) quote = null; continue; }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === "{") depth++;
      else if (ch === "}") depth--;
    }
    out.push({ prelude: src.slice(i, open).trim(), body: src.slice(open + 1, j - 1) });
    i = j;
  }
  return out;
}

const GROUPING = /^@(media|supports|container|layer)\b/;

function pick(css: string): { rules: string[]; keyframes: Map<string, string> } {
  const rules: string[] = [];
  const keyframes = new Map<string, string>();
  for (const b of blocks(css)) {
    if (b.prelude.startsWith("@keyframes")) {
      keyframes.set(b.prelude.slice("@keyframes".length).trim(), `${b.prelude} {${b.body}}`);
    } else if (GROUPING.test(b.prelude)) {
      const inner = pick(b.body);
      for (const [k, v] of inner.keyframes) keyframes.set(k, v);
      if (inner.rules.length) rules.push(`${b.prelude} {\n${inner.rules.join("\n")}\n}`);
    } else if (!b.prelude.startsWith("@")) {
      const kept = splitSelectors(b.prelude).map(widgetSelector).filter((s): s is string => s !== null);
      if (kept.length) rules.push(`${kept.join(", ")} {${b.body.trim()}}`);
    }
  }
  return { rules, keyframes };
}

/** The panel's chat rules for the widget's shadow root, with the keyframes they name. */
export function panelChatCss(css: string): string {
  const { rules, keyframes } = pick(css);
  const text = rules.join("\n");
  const used = [...keyframes].filter(([name]) => new RegExp(`(animation(-name)?\\s*:[^;}]*\\b)${name.replace(/[-]/g, "\\-")}\\b`).test(text));
  return [...used.map(([, k]) => k), text].join("\n");
}
