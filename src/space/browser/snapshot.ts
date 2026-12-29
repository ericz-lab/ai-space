/**
 * What runs in the page, in an isolated world its own scripts cannot see: the text an agent reads the
 * page by, with a number for each thing it can act on, and where such a thing is (docs/browser.md#reading-a-page).
 * A password's value is never part of it.
 */
export const SNAPSHOT_JS = `(() => {
  const refs = (globalThis.refs = []);
  const out = [];
  let size = 0;
  const put = (s) => { if (size < 14000) { out.push(s); size += s.length; if (size >= 14000) out.push("(the page goes on; scroll or open a narrower page)"); } };
  const clean = (s) => (s || "").replace(/\\s+/g, " ").trim().slice(0, 200);
  const shown = (e) => e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  const label = (e) => clean(e.getAttribute("aria-label") || (e.labels && e.labels[0] && e.labels[0].innerText) || e.getAttribute("placeholder") || e.innerText || e.getAttribute("title") || (e.querySelector && e.querySelector("img[alt]") || {}).alt || e.getAttribute("name"));
  const kind = (e) => {
    const t = e.tagName.toLowerCase(), r = e.getAttribute("role");
    if (t === "input") return ["submit", "button", "reset", "image"].includes(e.type) ? "button" : ["checkbox", "radio", "file"].includes(e.type) ? e.type : e.type === "hidden" ? "" : "textbox";
    if (t === "textarea" || e.isContentEditable && (!e.parentElement || !e.parentElement.isContentEditable)) return "textbox";
    if (t === "button" || t === "summary" || r === "button") return "button";
    if (t === "a" && e.href || r === "link") return "link";
    if (t === "select") return "select";
    return ["checkbox", "radio", "switch", "tab", "menuitem", "option", "textbox", "combobox"].includes(r) ? r : "";
  };
  const walk = (n) => {
    if (n.nodeType === 3) { const s = clean(n.data); if (s) put(s); return; }
    if (n.nodeType !== 1 || ["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "svg"].includes(n.tagName)) return;
    if (getComputedStyle(n).display !== "contents" && !shown(n)) return;
    if (n.tagName === "IFRAME") { put("(a frame: " + clean(n.title || n.src) + ")"); return; }
    const k = kind(n);
    if (k) {
      refs.push(n);
      let s = "[" + refs.length + "] " + k + " " + JSON.stringify(label(n));
      if (k === "textbox") s += n.type === "password" ? (n.value ? " (filled, hidden)" : " (password, empty)") : " value=" + JSON.stringify(clean(n.value === undefined ? n.innerText : n.value));
      if (k === "checkbox" || k === "radio") s += n.checked ? " checked" : "";
      if (k === "select") s += " value=" + JSON.stringify(clean(n.selectedOptions[0] && n.selectedOptions[0].text));
      if (n.disabled) s += " disabled";
      put(s);
      return;
    }
    if (/^H[1-6]$/.test(n.tagName)) { put("#".repeat(Number(n.tagName[1])) + " " + clean(n.innerText)); return; }
    for (const c of (n.shadowRoot || n).childNodes) walk(c);
  };
  if (document.body) walk(document.body);
  return out.join("\\n");
})()`;

/** The middle of a numbered thing, brought into view; `select` marks what a text box holds, so typing replaces it. */
export const locateJs = (ref: number, select: boolean): string => `(() => {
  const e = globalThis.refs && globalThis.refs[${ref - 1}];
  if (!e || !e.isConnected) return null;
  e.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  if (${select}) { e.focus(); if (e.select) e.select(); else getSelection().selectAllChildren(e); }
  const r = e.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
})()`;

/** Whether the person's tap landed in something to type in, and whether that is a password. */
export const FOCUS_JS = `(() => {
  let e = document.activeElement;
  while (e && e.shadowRoot && e.shadowRoot.activeElement) e = e.shadowRoot.activeElement;
  if (!e || !(e.isContentEditable || e.tagName === "TEXTAREA" || e.tagName === "INPUT" && !["button", "submit", "checkbox", "radio", "file", "range", "reset", "image"].includes(e.type))) return "";
  return e.type === "password" ? "password" : ["tel", "email", "number"].includes(e.type) ? e.type : "text";
})()`;
