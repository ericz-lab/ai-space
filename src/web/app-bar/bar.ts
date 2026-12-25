/**
 * `/_space/bar.js`, on an app's page inside the shell (docs/app-spec.md#the-system-bar). It folds the
 * header the page marked (`data-space-bar`) and tells the shell the controls marked in it
 * (`data-space-item`), again whenever they change; a press in the shell's bar is a click on the page's own
 * control, so the page keeps its one set of handlers. Without a shell that answers, the header comes back.
 *
 * The page writes this script into its <head> only in a frame named for it, so it runs before the first paint.
 */
import { BAR_LIMITS, type BarItem, type BarOption, EMBEDDER_SLOT, barTheme, pageMessage, readShell, trustsParent } from "../../space/app-bar.ts";

const PARTS = "button, a[href], [role=tab]";
/** How long the page waits for the shell before it shows its own header again. */
const WAIT_MS = 3000;
/** Changes are told together. */
const TELL_MS = 60;

const embedder = /^https?:/.test(EMBEDDER_SLOT) ? EMBEDDER_SLOT : null;
const root = document.documentElement;

const style = document.createElement("style");
// Its place in a grid or a column stays, so the page's layout holds without it.
style.textContent = '[data-bar="space"] [data-space-bar]{visibility:hidden!important;height:0!important;min-height:0!important;padding-block:0!important;margin-block:0!important;border-block:0!important;overflow:hidden!important}';
document.head.append(style);
const look = barTheme(window.name);
if (look) {
  root.dataset.bar = "space";
  root.dataset.theme = look;
}

const ids = new WeakMap<Element, string>();
const known = new Map<string, WeakRef<HTMLElement>>();
let count = 0;
const idOf = (el: HTMLElement): string => {
  let id = ids.get(el);
  if (!id) {
    id = `i${++count}`;
    ids.set(el, id);
    known.set(id, new WeakRef(el));
  }
  return id;
};

const clip = (s: string | null | undefined, max: number = BAR_LIMITS.text) => (s ?? "").replace(/\s+/g, " ").trim().slice(0, max);
/** What the control says, a count beside its name kept apart; what the page hides from a screen reader is decoration. */
const words = (el: HTMLElement): string => {
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT), said: string[] = [];
  while (walk.nextNode()) if (!walk.currentNode.parentElement?.closest('[aria-hidden="true"]')) said.push(walk.currentNode.nodeValue ?? "");
  return clip(said.join(" "));
};
const labelOf = (el: HTMLElement) => clip(el.getAttribute("aria-label") || words(el) || el.title || el.getAttribute("placeholder"));
/** Not hidden by the page itself: a folded header still lays its controls out. */
const shown = (el: Element): boolean => el.getClientRects().length > 0;
const pressed = (el: Element): boolean | undefined => {
  for (const name of ["aria-pressed", "aria-selected", "aria-current"]) {
    const v = el.getAttribute(name);
    if (v !== null) return v !== "false";
  }
};

/** The control's first drawing, with the look the page's stylesheet gives it written into it. */
function iconOf(el: HTMLElement): string | undefined {
  const svg = el.querySelector("svg");
  if (!svg) return;
  const copy = svg.cloneNode(true) as SVGSVGElement;
  const from = [svg, ...svg.querySelectorAll("*")], to = [copy, ...copy.querySelectorAll("*")];
  from.slice(0, 60).forEach((el, i) => {
    const look = getComputedStyle(el);
    to[i]!.removeAttribute("class");
    to[i]!.setAttribute("style", ["fill", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "opacity"].map((p) => `${p}:${look.getPropertyValue(p)}`).join(";"));
  });
  const drawn = new XMLSerializer().serializeToString(copy);
  return drawn.length <= BAR_LIMITS.icon ? drawn : undefined;
}

function optionOf(el: HTMLElement): BarOption {
  const on = pressed(el);
  return { id: idOf(el), label: labelOf(el), ...(on === undefined ? {} : { on }), ...(el.matches(":disabled") ? { disabled: true } : {}) };
}

function itemOf(el: HTMLElement): BarItem | null {
  const base = { id: idOf(el), label: labelOf(el), ...(el.matches(":disabled") ? { disabled: true } : {}) };
  if (el instanceof HTMLInputElement) return { ...base, kind: "search", value: el.value.slice(0, BAR_LIMITS.value) };
  if (el instanceof HTMLSelectElement) return { ...base, label: labelOf(el), kind: "select", options: [...el.options].slice(0, BAR_LIMITS.options).map((o, i) => ({ id: String(i), label: clip(o.label), on: o.selected, ...(o.disabled ? { disabled: true } : {}) })) };
  if (!el.matches(PARTS)) {
    const options = [...el.querySelectorAll<HTMLElement>(PARTS)].filter(shown).slice(0, BAR_LIMITS.options).map(optionOf);
    if (options.length) return { id: base.id, kind: "tabs", label: clip(el.getAttribute("aria-label")), options };
    // Words alone: what is open, how many there are.
    return words(el) ? { id: base.id, kind: "note", label: words(el) } : null;
  }
  const on = pressed(el), text = words(el), icon = iconOf(el), role = el.dataset.spaceItem;
  const away = el instanceof HTMLAnchorElement && el.target === "_blank" && /^https?:$/.test(el.protocol) ? el.href : "";
  return {
    ...base,
    kind: "button",
    ...(text ? { text } : {}),
    ...(icon ? { icon } : {}),
    ...(on === undefined ? {} : { on }),
    ...(role === "main" || role === "back" ? { role } : {}),
    ...(away ? { href: away } : {}),
  };
}

let shell: string | null = null;
let told = "";
let timer: ReturnType<typeof setTimeout> | undefined;
const tell = () => {
  timer = undefined;
  if (!shell) return;
  // A page of several views may have a header in each; the one in view speaks.
  const items = [...document.querySelectorAll<HTMLElement>("[data-space-bar] [data-space-item]")].filter(shown).flatMap((el) => itemOf(el) ?? []).slice(0, BAR_LIMITS.items);
  const now = JSON.stringify(items);
  if (now === told) return;
  told = now;
  parent.postMessage(pageMessage({ type: "items", items }), shell);
};
const soon = () => {
  if (timer === undefined) timer = setTimeout(tell, TELL_MS);
};

/** Sets a field as typing does, past a framework that keeps the value itself. */
function put(el: HTMLElement, value: string) {
  if (el instanceof HTMLSelectElement) {
    el.selectedIndex = Number(value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  } else if (el instanceof HTMLInputElement) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    // The bar has these words already: telling them back would run after its typing.
    told = "";
  }
}

addEventListener("message", (e) => {
  if (e.source !== parent || !trustsParent(location.origin, e.origin, embedder)) return;
  const m = readShell(e.data);
  if (!m) return;
  if (m.type === "welcome") {
    if (!shell) new MutationObserver(soon).observe(root, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["class", "style", "hidden", "disabled", "title", "placeholder", "href", "aria-label", "aria-pressed", "aria-selected", "aria-current", "data-space-item"] });
    clearTimeout(wait);
    shell = e.origin;
    told = "";
    root.dataset.bar = "space";
    root.dataset.theme = m.theme;
    dispatchEvent(new CustomEvent("space-bar", { detail: { lang: m.lang, theme: m.theme } }));
    return soon();
  }
  const el = known.get(m.id)?.deref();
  if (!el?.isConnected || !el.closest("[data-space-bar]")) return;
  if (m.type === "press") el.click();
  else if (m.type === "value") put(el, m.value);
  else {
    const key = { key: "Enter", code: "Enter", bubbles: true, cancelable: true };
    if (el.dispatchEvent(new KeyboardEvent("keydown", key)) && el instanceof HTMLInputElement) el.form?.requestSubmit();
    el.dispatchEvent(new KeyboardEvent("keyup", key));
  }
  soon();
});
// What a width hides or shows changes no attribute.
addEventListener("resize", soon);
addEventListener("pagehide", () => shell && parent.postMessage(pageMessage({ type: "bye" }), shell));
// Kept in the back/forward cache: the shell was told goodbye.
addEventListener("pageshow", (e: PageTransitionEvent) => e.persisted && parent.postMessage(pageMessage({ type: "hello" }), "*"));

const wait = setTimeout(() => delete root.dataset.bar, WAIT_MS);
if (parent !== self) parent.postMessage(pageMessage({ type: "hello" }), "*");
