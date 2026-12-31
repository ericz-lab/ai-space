/**
 * What runs in a page of the client's browser for an agent (page.ts), in an isolated world: the page
 * cannot see or change it. Each function is sent as its own text, so it uses nothing from outside.
 */

/** The page as text: headings, words, and what can be acted on numbered (`@3 button "Save"`). A password shows only as filled. */
export function readPage(): string {
  // By name, not `instanceof`: a frame's elements are of another window.
  const is = <K extends keyof HTMLElementTagNameMap>(x: Element, tag: K): x is HTMLElementTagNameMap[K] => x.localName === tag;
  const isElement = (x: Node): x is Element => x.nodeType === 1;
  const refs: Element[] = [];
  (globalThis as { __spaceRefs?: Element[] }).__spaceRefs = refs;
  const lines: string[] = [];
  let words = "";
  let size = 0;
  const clean = (s: string | null | undefined, max = 160) => (s ?? "").replace(/\s+/g, " ").trim().slice(0, max);
  const put = (line: string) => { lines.push(line); size += line.length; };
  const flush = () => { const t = clean(words, 2000); words = ""; if (t) put(t); };
  const shown = (e: Element) => {
    const s = getComputedStyle(e);
    if (s.display === "contents") return true;
    if (s.display === "none" || s.visibility === "hidden" || s.opacity === "0" && !(is(e, "input"))) return false;
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const byId = (e: Element, attr: string) => clean((e.getAttribute(attr) ?? "").split(/\s+/).map((id) => (id && (e.getRootNode() as Document).getElementById?.(id)?.textContent) || "").join(" "));
  const name = (e: Element) => {
    const labels = "labels" in e ? [...((e as HTMLInputElement).labels ?? [])].map((l) => l.textContent).join(" ") : "";
    const own = e.matches("input,select,textarea") ? "" : (e as HTMLElement).innerText ?? e.textContent;
    const button = is(e, "input") && ["submit", "button", "reset"].includes(e.type) ? e.value : "";
    return byId(e, "aria-labelledby") || clean(e.getAttribute("aria-label")) || clean(labels) || clean(own) || clean(button) || clean(e.getAttribute("placeholder")) || clean(e.getAttribute("title")) || clean(e.querySelector("img[alt]")?.getAttribute("alt")) || clean(e.getAttribute("name"));
  };
  const role = (e: Element): string => {
    const r = e.getAttribute("role");
    if (r && ["button", "link", "checkbox", "radio", "tab", "menuitem", "option", "switch", "textbox", "combobox", "searchbox", "slider"].includes(r)) return r;
    if (is(e, "input")) return e.type === "hidden" ? "" : ({ checkbox: "checkbox", radio: "radio", submit: "button", button: "button", reset: "button", image: "button", file: "file", range: "slider" })[e.type] ?? "textbox";
    if (is(e, "textarea")) return "textbox";
    if (is(e, "select")) return "select";
    if (is(e, "a")) return e.href ? "link" : "";
    if (is(e, "button") || e.tagName === "SUMMARY") return "button";
    if ((e as HTMLElement).isContentEditable && !e.parentElement?.isContentEditable) return "textbox";
    // Made clickable by a script: only its pointer says so, once at the outermost element.
    if (getComputedStyle(e).cursor === "pointer" && (!e.parentElement || getComputedStyle(e.parentElement).cursor !== "pointer")) return "clickable";
    return "";
  };
  const state = (e: Element) => {
    const s: string[] = [];
    if (is(e, "input") && e.type === "password") { if (e.value) s.push("filled"); }
    else if (is(e, "input") && ["checkbox", "radio"].includes(e.type)) { if (e.checked) s.push("checked"); }
    else if (is(e, "select")) s.push(`value=${clean(e.selectedOptions[0]?.textContent, 60)}`, `options: ${[...e.options].slice(0, 20).map((o) => clean(o.textContent, 40)).join(" | ")}`);
    else if ((is(e, "input") || is(e, "textarea")) && !["submit", "button", "reset", "image", "file"].includes(e.type) && e.value) s.push(`value=${clean(e.value)}`);
    if (e.getAttribute("aria-checked") === "true") s.push("checked");
    if (e.getAttribute("aria-selected") === "true") s.push("selected");
    if (e.getAttribute("aria-expanded")) s.push(e.getAttribute("aria-expanded") === "true" ? "open" : "closed");
    if ((e as HTMLButtonElement).disabled || e.getAttribute("aria-disabled") === "true") s.push("disabled");
    return s.length ? ` [${s.join(", ")}]` : "";
  };
  const walk = (n: Node): void => {
    if (size > 24_000) return;
    if (n.nodeType === 3) { words += n.nodeValue; return; }
    if (!isElement(n) || ["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD"].includes(n.tagName) || n.getAttribute("aria-hidden") === "true" || !shown(n) && !n.children.length) return;
    if (getComputedStyle(n).display === "none") return;
    const r = shown(n) ? role(n) : "";
    if (r) {
      flush();
      refs.push(n);
      put(`@${refs.length} ${r} ${JSON.stringify(name(n))}${state(n)}`);
      // A big clickable card holds things of its own; a button or a link does not.
      if (r !== "clickable" || !n.querySelector("a[href],button,input,select,textarea")) return;
    }
    if (n.tagName === "IFRAME") {
      flush();
      let inner: Document | null = null;
      try { inner = (n as HTMLIFrameElement).contentDocument; } catch { /* another site's */ }
      if (inner?.body) walk(inner.body);
      else put(`(a frame of ${clean((n as HTMLIFrameElement).src, 100) || "another site"}: its content is not read)`);
      return;
    }
    if (/^H[1-6]$/.test(n.tagName) && !n.querySelector("a,button")) { flush(); put(`${n.tagName.toLowerCase()} ${JSON.stringify(clean(n.textContent))}`); return; }
    const block = !getComputedStyle(n).display.startsWith("inline");
    if (block) flush(); else words += " ";
    if (is(n, "img") && n.alt) words += ` (picture: ${clean(n.alt, 80)}) `;
    if (n.tagName === "BR") flush();
    for (const c of is(n, "slot") ? n.assignedNodes({ flatten: true }) : (n.shadowRoot ?? n).childNodes) walk(c);
    if (block) flush(); else words += " ";
  };
  if (document.body) walk(document.body);
  flush();
  return lines.join("\n");
}

/** Where numbered thing `n` is, brought into view: its middle in the page's pixels, or why it cannot be clicked. */
export function findRef(n: number, focus: boolean): { x: number; y: number; select: boolean } | { error: string } {
  // By name, not `instanceof`: a frame's elements are of another window.
  const is = <K extends keyof HTMLElementTagNameMap>(x: Element, tag: K): x is HTMLElementTagNameMap[K] => x.localName === tag;
  const e = (globalThis as { __spaceRefs?: Element[] }).__spaceRefs?.[n - 1];
  if (!e?.isConnected) return { error: `Stale ref: @${n}; take a new snapshot` };
  e.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const r = e.getBoundingClientRect();
  if (!r.width || !r.height) return { error: `@${n} is not on show; take a new snapshot` };
  let x = r.left + r.width / 2;
  let y = r.top + r.height / 2;
  const root = e.getRootNode() as Document | ShadowRoot;
  const hit = root.elementFromPoint(x, y);
  if (!focus && hit && hit !== e && !e.contains(hit) && !hit.contains(e) && !(is(hit, "label"))) return { error: `@${n} is covered by ${hit.tagName.toLowerCase()} "${(hit.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 60)}"` };
  if (focus) {
    (e as HTMLElement).focus();
    if (is(e, "input") || is(e, "textarea")) e.select();
    else if ((e as HTMLElement).isContentEditable) e.ownerDocument.getSelection()?.selectAllChildren(e);
  }
  for (let w: Window | null = e.ownerDocument.defaultView; w && w !== window; w = w.parent) {
    const f = w.frameElement?.getBoundingClientRect();
    if (!f) break;
    x += f.left;
    y += f.top;
  }
  return { x, y, select: is(e, "select") };
}

/** Picks the option of list `n` that reads `text`; false when it has none. */
export function pickOption(n: number, text: string): boolean {
  // By name, not `instanceof`: a frame's elements are of another window.
  const is = <K extends keyof HTMLElementTagNameMap>(x: Element, tag: K): x is HTMLElementTagNameMap[K] => x.localName === tag;
  const e = (globalThis as { __spaceRefs?: Element[] }).__spaceRefs?.[n - 1];
  if (!e || !is(e, "select")) return false;
  const o = [...e.options].find((x) => x.text.trim() === text.trim()) ?? [...e.options].find((x) => x.value === text);
  if (!o) return false;
  e.value = o.value;
  e.dispatchEvent(new Event("input", { bubbles: true }));
  e.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
}
