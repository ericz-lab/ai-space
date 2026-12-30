/**
 * The selection overlay, injected into HTML on the Server port's preview route only (never on the
 * pages port). The preview is sandboxed into an opaque origin, so the overlay and the page can
 * only talk to the viewer through postMessage. The overlay highlights and picks in select mode and
 * reports where tracked elements are; the viewer draws every pin, outline and popover itself, over
 * the frame, with its own strings and theme.
 *
 * To the parent: { wpages: 1, type: "ready" | "pick" | "rects" | "press" | "escape", ... }; a pick
 * carries the element and the clicked point inside it (x, y as fractions of its box); rects are in
 * the frame's viewport coordinates, and `rects` maps each tracked key to its box or null when no
 * element matches; `changed` lists the keys whose element has other words than when it was picked.
 * { type: "pdf", path } says, once, that the page embeds a PDF: no browser shows one in a sandboxed frame.
 * From the parent: { wpages: 1, type: "mode", on, accent }, { type: "track", anchors: [{ key, selector, tag?, text?, quote? }] },
 * { type: "reveal", selector, tag?, text?, quote? }. A selector counts positions, so in a new version it
 * may match nothing or another element: the one with the anchor's tag and words is looked for then.
 * On a design's canvas a shield covers each board, so the viewer passes the pointer in: { type:
 * "hoverAt", x, y } (no x: hide the highlight) and { type: "pickAt", x, y } in the board's px; a
 * pickAt on no element (the page's background) answers { type: "pickNone", x, y }.
 */
/** Where the overlay is served, on the Server's own port (api.ts). */
export const OVERLAY_PATH = "/pages/overlay.js";

export const OVERLAY_JS = String.raw`(function () {
  if (window.parent === window || window.__wpagesOverlay) return;
  window.__wpagesOverlay = true;
  var on = false, accent = "#8b5cf6", anchors = [], host, root, hover, suppressClick = false, last = "";
  function post(msg) { msg.wpages = 1; try { window.parent.postMessage(msg, "*"); } catch (e) {} }
  function layer() {
    if (host) return;
    host = document.createElement("wpages-overlay");
    host.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647;";
    root = host.attachShadow ? host.attachShadow({ mode: "open" }) : host;
    var st = document.createElement("style");
    st.textContent = ".box{position:fixed;border:2px solid var(--a);border-radius:4px;background:color-mix(in srgb,var(--a) 10%,transparent);transition:all .06s ease-out;display:none}";
    root.appendChild(st);
    hover = document.createElement("div"); hover.className = "box"; root.appendChild(hover);
    (document.body || document.documentElement).appendChild(host);
    host.style.setProperty("--a", accent);
  }
  function usable(el) {
    if (!el || el.nodeType !== 1) return null;
    if (el === host) return null;
    if (el === document.documentElement || el === document.body) return null;
    return el;
  }
  function esc(s) { return window.CSS && CSS.escape ? CSS.escape(s) : s.replace(/[^a-zA-Z0-9_-]/g, "\\$&"); }
  function selectorOf(el) {
    var parts = [];
    while (el && el.nodeType === 1 && el !== document.documentElement) {
      if (el.id && document.querySelectorAll("#" + esc(el.id)).length === 1) { parts.unshift("#" + esc(el.id)); break; }
      var tag = el.tagName.toLowerCase();
      if (el === document.body) { parts.unshift("body"); break; }
      var i = 1, sib = el;
      while ((sib = sib.previousElementSibling)) if (sib.tagName === el.tagName) i++;
      var same = el.parentElement ? Array.prototype.filter.call(el.parentElement.children, function (c) { return c.tagName === el.tagName; }).length : 1;
      parts.unshift(same > 1 ? tag + ":nth-of-type(" + i + ")" : tag);
      el = el.parentElement;
    }
    return parts.join(" > ");
  }
  function cut(s, n) { s = (s || "").replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n) + "…" : s; }
  function box(r) { return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }; }
  function describe(el) {
    return { selector: selectorOf(el), tag: el.tagName.toLowerCase(), text: cut(el.innerText || el.textContent, 400), html: cut(el.outerHTML, 1500), rect: box(el.getBoundingClientRect()) };
  }
  // A point (viewport px) as fractions of an element's box: where its pin goes.
  function frac(el, x, y) {
    var r = el.getBoundingClientRect();
    var f = function (v) { return Math.max(0, Math.min(1, Math.round(v * 1000) / 1000)); };
    return { x: r.width ? f((x - r.left) / r.width) : 0.5, y: r.height ? f((y - r.top) / r.height) : 0.5 };
  }
  function place(b, el) {
    var r = el.getBoundingClientRect();
    b.style.left = r.left - 2 + "px"; b.style.top = r.top - 2 + "px";
    b.style.width = r.width + 4 + "px"; b.style.height = r.height + 4 + "px";
  }
  function find(sel) { try { return document.querySelector(sel); } catch (e) { return null; } }
  function words(el) { return (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim(); }
  function holds(a, w) { return cut(w, 400) === a.text || !!a.quote && w.indexOf(a.quote.replace(/…$/, "")) >= 0; }
  function only(list, ok) { var hits = Array.prototype.filter.call(list, ok); return hits.length === 1 ? hits[0] : null; }
  // Where an anchor is in this document. The selector counts positions: one paragraph added above, and it
  // matches the one before. So its element must have the anchor's words; else the one element with the same
  // tag and words is it, and when there is none (or several) it stays where it was, marked as changed.
  function refind(a) {
    var el = find(a.selector);
    if (!a.tag || !a.text || el && holds(a, words(el))) return { el: el, changed: false };
    var list = document.getElementsByTagName(a.tag);
    var moved = only(list, function (x) { return cut(words(x), 400) === a.text; }) || (a.quote ? only(list, function (x) { return holds(a, words(x)); }) : null);
    return { el: moved || el, changed: !moved && !!el };
  }
  // Reading the words of a page is slow and boxes are reported on every scroll: an anchor is looked for again only when the content changed.
  var content = 0;
  function where(a) {
    if (!a.found || a.at !== content) { a.found = refind(a); a.at = content; }
    return a.found;
  }
  function report(force) {
    var rects = {}, changed = [];
    anchors.forEach(function (a) {
      var f = where(a);
      rects[a.key] = f.el ? box(f.el.getBoundingClientRect()) : null;
      if (f.changed) changed.push(a.key);
    });
    var msg = { type: "rects", rects: rects, changed: changed, vw: window.innerWidth, vh: window.innerHeight };
    var s = JSON.stringify(msg);
    if (!force && s === last) return;
    last = s; post(msg);
  }
  var raf = 0;
  function soon() { if (raf) return; raf = requestAnimationFrame(function () { raf = 0; report(false); }); }
  window.addEventListener("scroll", soon, true);
  function again() { content++; soon(); }
  window.addEventListener("resize", again);
  window.addEventListener("load", again);
  if (window.MutationObserver) new MutationObserver(function (list) {
    if (list.some(function (m) { return m.type !== "attributes" || m.attributeName === "id"; })) content++;
    pdf();
    soon();
  }).observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
  if (window.ResizeObserver) new ResizeObserver(soon).observe(document.documentElement);
  document.addEventListener("mousemove", function (e) {
    if (!on) return;
    var el = usable(e.target);
    if (!el) { if (hover) hover.style.display = "none"; return; }
    layer(); hover.style.display = "block"; place(hover, el);
  }, true);
  document.addEventListener("mouseleave", function () { if (hover) hover.style.display = "none"; });
  function selectionPick() {
    var sel = window.getSelection && window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return false;
    var quote = cut(sel.toString(), 600);
    if (!quote) return false;
    var range = sel.getRangeAt(0), node = range.commonAncestorContainer;
    var el = usable(node.nodeType === 1 ? node : node.parentElement) || document.body;
    var d = describe(el), rr = range.getBoundingClientRect(), p = frac(el, rr.right, rr.top);
    post({ type: "pick", kind: "text", path: location.pathname, selector: d.selector, tag: d.tag, quote: quote, text: d.text, html: d.html, rect: d.rect, x: p.x, y: p.y });
    return true;
  }
  document.addEventListener("mouseup", function () {
    if (!on) return;
    if (selectionPick()) suppressClick = true;
  }, true);
  document.addEventListener("click", function (e) {
    if (!on) return;
    e.preventDefault(); e.stopPropagation();
    if (suppressClick) { suppressClick = false; return; }
    var el = usable(e.target);
    if (!el) return;
    if (hover) hover.style.display = "none";
    var d = describe(el), p = frac(el, e.clientX, e.clientY);
    post({ type: "pick", kind: "element", path: location.pathname, selector: d.selector, tag: d.tag, text: d.text, html: d.html, rect: d.rect, x: p.x, y: p.y });
  }, true);
  // A press in the page outside comment mode: the viewer closes an open card, as a click outside it would.
  document.addEventListener("pointerdown", function () { if (!on) post({ type: "press" }); }, true);
  document.addEventListener("submit", function (e) { if (on) { e.preventDefault(); e.stopPropagation(); } }, true);
  document.addEventListener("keydown", function (e) { if (e.key === "Escape") post({ type: "escape" }); }, true);
  window.addEventListener("message", function (e) {
    if (e.source !== window.parent) return;
    var m = e.data || {};
    if (m.wpages !== 1) return;
    if (m.type === "mode") {
      on = !!m.on;
      if (typeof m.accent === "string" && /^#[0-9a-f]{3,8}$/i.test(m.accent)) accent = m.accent;
      layer(); host.style.setProperty("--a", accent);
      document.documentElement.style.cursor = on ? "crosshair" : "";
      if (!on && hover) hover.style.display = "none";
    } else if (m.type === "track") {
      anchors = Array.isArray(m.anchors) ? m.anchors.filter(function (a) { return a && typeof a.key === "string" && typeof a.selector === "string"; }) : [];
      report(true);
    } else if (m.type === "hoverAt") {
      var hv = typeof m.x === "number" && typeof m.y === "number" ? usable(document.elementFromPoint(m.x, m.y)) : null;
      if (!hv) { if (hover) hover.style.display = "none"; return; }
      layer(); hover.style.display = "block"; place(hover, hv);
    } else if (m.type === "pickAt" && typeof m.x === "number" && typeof m.y === "number") {
      if (hover) hover.style.display = "none";
      var pk = usable(document.elementFromPoint(m.x, m.y));
      if (!pk) { post({ type: "pickNone", x: m.x, y: m.y }); return; }
      var pd = describe(pk), pp = frac(pk, m.x, m.y);
      post({ type: "pick", kind: "element", path: location.pathname, selector: pd.selector, tag: pd.tag, text: pd.text, html: pd.html, rect: pd.rect, x: pp.x, y: pp.y });
    } else if (m.type === "reveal" && typeof m.selector === "string") {
      var el = refind(m).el;
      if (el && el.scrollIntoView) el.scrollIntoView({ block: "center", behavior: "smooth" });
      soon();
    }
  });
  var told = false, isReady = false;
  function isPdf(el) {
    var url = el.getAttribute("data") || el.getAttribute("src") || "";
    return /^application\/pdf\b/i.test(el.getAttribute("type") || "") || /^data:application\/pdf\b/i.test(url) || /\.pdf$/i.test(url.split(/[?#]/)[0]);
  }
  function pdf() {
    if (told || !isReady || !Array.prototype.some.call(document.querySelectorAll("embed,object,iframe"), isPdf)) return;
    told = true; post({ type: "pdf", path: location.pathname });
  }
  function ready() { post({ type: "ready", path: location.pathname, title: document.title, vw: window.innerWidth, vh: window.innerHeight }); isReady = true; pdf(); }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", ready); else ready();
})();
`;

/** Puts the overlay's script tag into an HTML document, at the end of the body: before the last `</body>`, as a script may hold one in a string. */
export function injectOverlay(html: string, src: string): string {
  const tag = `<script src="${src}"></script>`;
  const i = [...html.matchAll(/<\/body\s*>/gi)].at(-1)?.index ?? -1;
  if (i >= 0) return html.slice(0, i) + tag + html.slice(i);
  return html + tag;
}
