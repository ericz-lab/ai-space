/**
 * `/_space/bar.js`, on an app's page inside the shell (docs/app-spec.md#the-system-bar). It folds the
 * header the page marked (`data-space-bar`) and tells the shell the controls marked in it
 * (`data-space-item`), again whenever they change; a press in the shell's bar is a click on the page's own
 * control, so the page keeps its one set of handlers. Without a shell that answers, the header comes back.
 *
 * The page writes this script into its <head> only in a frame named for it, so it runs before the first paint.
 */
import { letterOf } from "../../space/letter-key.ts";
import { parseUrl } from "../../space/parse-url.ts";
import { passShellKeys } from "../../space/shell-keys.ts";
import { BAR_LIMITS, PRESS_MS, type BarItem, type BarOption, EMBEDDER_SLOT, type MicLending, barTheme, pageMessage, readShell, trustsParent } from "../../space/app-bar.ts";

const OFF = ':disabled, [aria-disabled="true"]';
const PARTS = "button, a[href], summary, [role=tab], [role=button]";
/** Fields a line of the bar can stand for; a date or a range stays the page's own. */
const WRITTEN = ["text", "search", "email", "url", "tel", "number"];
const SEARCHES = "[type=search], [enterkeyhint=search], [role=searchbox], [role=search] *";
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
const first = barTheme(window.name);
if (first) {
  root.dataset.bar = "space";
  root.dataset.theme = first;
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
  while (walk.nextNode()) if (!walk.currentNode.parentElement?.closest('[aria-hidden="true"], [hidden]')) said.push(walk.currentNode.nodeValue ?? "");
  return clip(said.join(" "));
};
/** What the control is called; a list's choices are not its name, and a field may be named by its label. */
const labelOf = (el: HTMLElement) => {
  const field = el instanceof HTMLSelectElement || el instanceof HTMLInputElement, named = field ? el.labels?.[0] : undefined;
  const own = el instanceof HTMLSelectElement ? "" : words(el);
  // A label around a list holds its choices too.
  const said = named ? [...named.childNodes].filter((n) => !n.contains(el)).map((n) => (n instanceof HTMLElement ? words(n) : n.textContent)).join(" ") : "";
  return clip(el.getAttribute("aria-label") || own || said || el.title || el.getAttribute("placeholder"));
};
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
  // A drawing kept elsewhere in the page (<use href="#add">) is not in the mask's own document: put in its place.
  svg.querySelectorAll("use").forEach((use, i) => {
    const kept = document.querySelector(use.getAttribute("href") ?? use.getAttribute("xlink:href") ?? "none");
    if (!(kept instanceof SVGElement)) return;
    const inner = kept.localName === "symbol" ? document.createElementNS(svg.namespaceURI, "svg") : document.createElementNS(svg.namespaceURI, "g");
    const box = kept.getAttribute("viewBox");
    if (box) inner.setAttribute("viewBox", box);
    inner.append(...(kept.localName === "symbol" ? [...kept.childNodes].map((n) => n.cloneNode(true)) : [kept.cloneNode(true)]));
    const place = copy.querySelectorAll("use, [data-was-use]")[i];
    inner.setAttribute("style", place?.getAttribute("style") ?? "");
    inner.setAttribute("data-was-use", "");
    place?.replaceWith(inner);
  });
  const drawn = new XMLSerializer().serializeToString(copy);
  return drawn.length <= BAR_LIMITS.icon ? drawn : undefined;
}

function optionOf(el: HTMLElement): BarOption {
  const on = pressed(el);
  return { id: idOf(el), label: labelOf(el), ...(on === undefined ? {} : { on }), ...(el.matches(OFF) ? { disabled: true } : {}) };
}

function itemOf(el: HTMLElement): BarItem | null {
  const base = { id: idOf(el), label: labelOf(el), ...(el.matches(OFF) ? { disabled: true } : {}) };
  // A secret stays in the page, which draws it as dots.
  if (el instanceof HTMLInputElement && !WRITTEN.includes(el.type)) {
    const text = labelOf(el) || clip(el.value), tick = el.type === "checkbox" || el.type === "radio";
    return tick || el.type === "file" || el.type === "button" || el.type === "submit" ? { ...base, label: text, kind: "button", text, ...(tick ? { on: el.checked } : {}) } : null;
  }
  if (el instanceof HTMLInputElement) return { ...base, kind: el.matches(SEARCHES) ? "search" : "field", hint: clip(el.placeholder), value: el.value.slice(0, BAR_LIMITS.value) };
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
/** The shell's language and theme, once it has said them. */
let look: { lang: "en" | "zh"; theme: "light" | "dark" } | null = null;
const wear = () => {
  if (look) root.dataset.theme = look.theme;
  return new CustomEvent("space-bar", { detail: look });
};
// The shell may answer before the page's own script listens: a listener that comes late hears the present look.
const listen = window.addEventListener.bind(window);
window.addEventListener = (type: string, heard: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) => {
  listen(type, heard as EventListener, options);
  if (type === "space-bar" && heard && look)
    queueMicrotask(() => {
      const said = wear();
      if (typeof heard === "function") heard.call(window, said);
      else heard.handleEvent(said);
    });
};
let told = "";
let timer: ReturnType<typeof setTimeout> | undefined;
const tell = () => {
  timer = undefined;
  if (!shell) return;
  // The shell keeps an app it does not show: nothing in the page has a size then. A frame is drawn once it shows again.
  if (!shown(root)) return void requestAnimationFrame(soon);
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

/*
 * What a browser allows only where the person clicked is asked of the shell, whose bar they clicked, for a
 * moment after a press; a click in the page itself needs no help.
 */
let pressedAt = Number.NEGATIVE_INFINITY;
const helped = () => !!shell && performance.now() - pressedAt < PRESS_MS && !navigator.userActivation?.isActive;
const ask = (m: Parameters<typeof pageMessage>[0]) => shell && parent.postMessage(pageMessage(m), shell);
let asks = 0;
const picking = new Map<string, HTMLInputElement>();
const copying = new Map<string, (ok: boolean) => void>();
const lending = new Map<string, (frame: string | undefined) => void>();
/** How the shell lends the microphone; none: an older one, which does not. */
let mic: MicLending | undefined;

const pick = (el: HTMLInputElement): boolean => {
  // A whole folder keeps its paths only when the page's own field picks it.
  if (el.type !== "file" || el.webkitdirectory || el.disabled || !helped()) return false;
  const id = `a${++asks}`;
  picking.set(id, el);
  ask({ type: "pick", id, accept: el.accept.slice(0, 500), multiple: el.multiple });
  return true;
};
const copy = (text: string): Promise<boolean> =>
  new Promise((done) => {
    const id = `a${++asks}`;
    copying.set(id, done);
    ask({ type: "copy", id, text });
  });

// A browser ignores `focus()` in a frame that has no focus, which after a press the shell's bar has.
let wanted: HTMLElement | null = null;
const focusOf = HTMLElement.prototype.focus;
const wantCaret = (el: HTMLElement | null) => {
  if (!el || document.hasFocus() || !helped() || el.closest("[data-space-bar]")) return;
  wanted = el;
  ask({ type: "focus" });
};
addEventListener("focus", () => {
  if (wanted?.isConnected) focusOf.call(wanted);
  wanted = null;
});

/** What `execCommand("copy")` would copy: what the page's own copy handler gives, else the selection, in a field or in the page. */
const selected = (): string => {
  const copied = new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData: new DataTransfer() });
  if (!(document.activeElement ?? document.body).dispatchEvent(copied)) return copied.clipboardData?.getData("text/plain") ?? "";
  const inPage = String(getSelection() ?? "");
  if (inPage) return inPage;
  // The usual way is a field added for this and selected, which need not have the focus while the shell does.
  const field = [...document.querySelectorAll<HTMLTextAreaElement | HTMLInputElement>("textarea, input")].reverse().find((el) => el.selectionStart !== el.selectionEnd);
  return field?.value.slice(field.selectionStart ?? 0, field.selectionEnd ?? undefined) ?? "";
};

/** The frame beside this one that the shell opened, on this very origin, with the microphone. */
const beside = (name: string): Window | undefined => {
  for (let i = 0; i < parent.length; i++) {
    try {
      if (parent[i]!.name === name) return parent[i];
    } catch {
      // another origin's
    }
  }
};

/**
 * The microphone inside the shell: a package's frame does not have it, and giving it to the frame would load the page
 * again. So the shell asks the person, opens a second frame of this origin with it, and the page listens through that
 * one. The page sees an ordinary `getUserMedia` that took as long as the answer. The camera is not lent.
 */
function lendMic(media: MediaDevices) {
  const own = media.getUserMedia.bind(media);
  const refused = (e: unknown): e is DOMException => (e as DOMException | null)?.name === "NotAllowedError";
  media.getUserMedia = async (want) => {
    try {
      return await own(want);
    } catch (e) {
      if (!mic || !refused(e) || !want?.audio || want.video) throw e;
      if (mic === "own") {
        ask({ type: "refused", reason: e.message.slice(0, BAR_LIMITS.reason) });
        throw e;
      }
      const frame = await new Promise<string | undefined>((done) => {
        const id = `a${++asks}`;
        lending.set(id, done);
        ask({ type: "mic", id });
      });
      const lent = frame && beside(frame)?.navigator.mediaDevices;
      if (!lent) throw e;
      try {
        // Its tracks in a stream of this page's own, so `instanceof` holds.
        return new MediaStream((await lent.getUserMedia(want)).getTracks());
      } catch (no) {
        if (refused(no)) ask({ type: "refused", reason: no.message.slice(0, BAR_LIMITS.reason) });
        const { message, name } = no as DOMException;
        throw new DOMException(message, name);
      }
    }
  };
}

function help() {
  if (navigator.mediaDevices) lendMic(navigator.mediaDevices);
  HTMLElement.prototype.focus = function (options) {
    focusOf.call(this, options);
    wantCaret(this);
  };
  const { showModal } = HTMLDialogElement.prototype;
  HTMLDialogElement.prototype.showModal = function () {
    showModal.call(this);
    // What the dialog itself gives the focus: its own choice, else the first field or button.
    wantCaret(this.querySelector<HTMLElement>("[autofocus]") ?? this.querySelector<HTMLElement>("input, textarea, select, button"));
  };
  const click = HTMLElement.prototype.click;
  HTMLInputElement.prototype.click = function () {
    if (!pick(this)) click.call(this);
  };
  const show = HTMLInputElement.prototype.showPicker;
  if (show)
    HTMLInputElement.prototype.showPicker = function () {
      if (!pick(this)) show.call(this);
    };
  const open = window.open;
  window.open = (url, target, features) => {
    const href = (url && parseUrl(String(url), location.href)?.href) || "";
    if (!helped() || !/^https?:/.test(href) || (target && target !== "_blank")) return open.call(window, url, target, features);
    ask({ type: "open", href });
    return null;
  };
  const board = navigator.clipboard;
  if (board) {
    const write = board.writeText.bind(board);
    board.writeText = async (text) => {
      if (!helped() || text.length > BAR_LIMITS.copy) return write(text);
      if (!(await copy(text))) throw new DOMException("The clipboard was not written", "NotAllowedError");
    };
  }
  const exec = document.execCommand.bind(document);
  document.execCommand = (command, ...rest) => {
    if (command.toLowerCase() !== "copy" || !helped()) return exec(command, ...rest);
    const text = selected();
    if (!text || text.length > BAR_LIMITS.copy) return false;
    void copy(text);
    return true;
  };
}

addEventListener("message", (e) => {
  if (e.source !== parent || !trustsParent(location.origin, e.origin, embedder)) return;
  const m = readShell(e.data);
  if (!m) return;
  if (m.type === "welcome") {
    if (!shell) help();
    if (!shell) new MutationObserver(soon).observe(root, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["class", "style", "hidden", "disabled", "title", "placeholder", "href", "aria-label", "aria-pressed", "aria-selected", "aria-current", "aria-disabled", "role", "data-space-item"] });
    clearTimeout(wait);
    shell = e.origin;
    mic = m.mic;
    told = "";
    root.dataset.bar = "space";
    look = { lang: m.lang, theme: m.theme };
    dispatchEvent(wear());
    return soon();
  }
  if (m.type === "copied") {
    copying.get(m.id)?.(m.ok);
    return void copying.delete(m.id);
  }
  if (m.type === "mic") {
    lending.get(m.id)?.(m.frame);
    return void lending.delete(m.id);
  }
  if (m.type === "files") {
    const field = picking.get(m.id);
    picking.delete(m.id);
    if (!field) return;
    if (!m.files.length) return void field.dispatchEvent(new Event("cancel", { bubbles: true }));
    const chosen = new DataTransfer();
    for (const f of m.files) chosen.items.add(f);
    field.files = chosen.files;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    return void field.dispatchEvent(new Event("change", { bubbles: true }));
  }
  const el = known.get(m.id)?.deref();
  if (!el?.isConnected || !el.closest("[data-space-bar]")) return;
  if (m.type !== "value") pressedAt = performance.now();
  if (m.type === "press") el.click();
  else if (m.type === "value") put(el, m.value);
  else {
    const key = { key: "Enter", code: "Enter", bubbles: true, cancelable: true };
    if (el.dispatchEvent(new KeyboardEvent("keydown", key)) && el instanceof HTMLInputElement) el.form?.requestSubmit();
    el.dispatchEvent(new KeyboardEvent("keyup", key));
    // A field cleared once the words were taken changes no attribute.
    for (const ms of [300, 1000]) setTimeout(soon, ms);
  }
  soon();
});
// What a width hides or shows changes no attribute.
addEventListener("resize", soon);
addEventListener("change", soon);
addEventListener("pagehide", () => shell && parent.postMessage(pageMessage({ type: "bye" }), shell));
// Kept in the back/forward cache: the shell was told goodbye.
addEventListener("pageshow", (e: PageTransitionEvent) => e.persisted && parent.postMessage(pageMessage({ type: "hello" }), "*"));

passShellKeys((key) => {
  ask({ type: "key", key });
  return !!shell;
}, letterOf);

const wait = setTimeout(() => delete root.dataset.bar, WAIT_MS);
if (parent !== self) parent.postMessage(pageMessage({ type: "hello" }), "*");
