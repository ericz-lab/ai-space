// The comment layer of the viewer: comment mode, pins beside elements, the card (a thread or a new
// comment), the dock and the list. It is the same for every page kind: it knows the shown version
// only through the kind's Surface (web/kinds/types.ts), by part (a design's boards; "" for a page).
import { submitsChat } from "../ime-keys.ts";
import { isKey, type Key } from "./i18n.ts";
import type { Surface, SurfaceEvents, Tracked } from "./kinds/types.ts";
import { siteApi } from "./sites.ts";
import { rerender, S, site } from "./state.ts";
import type { Chip, Message, Rect, Site, Thread } from "./types.ts";
import { $, agentName, ago, api, confirmDialog, el, errorText, icon, ICON_X, root, t, toast } from "./ui.ts";

// ---------------------------------------------------------------- the shown version: where anchors are

function surface(): Surface | null {
  return S.surface;
}

function accent(): string {
  return getComputedStyle(root).getPropertyValue("--accent").trim() || "#8b5cf6";
}

/** The shown version changed (or is loading): pins wait for the new view. */
export function framesLoading() {
  drawPins();
}

/** The anchors shown now: open threads' (and the open one's) and the new comment's picks. */
function trackedList(): Tracked[] {
  const list: Tracked[] = [];
  for (const th of S.threads) if (th.anchor.kind !== "page" && (!th.resolved || th.id === S.openThread)) list.push({ key: `t${th.id}`, anchor: th.anchor });
  S.composer?.chips.forEach((c, i) => list.push({ key: `c${i}`, anchor: c }));
  return list;
}

/** Tell the view the mode and what to show. */
export function syncFrame() {
  const sf = surface();
  if (!sf) return;
  sf.setCommenting(S.selecting, accent());
  sf.track(trackedList());
}

/** The anchor a tracked key stands for: a thread's, or one of the new comment's picks. */
function anchorOf(key: string): Chip | undefined {
  return key.startsWith("t") ? S.threads.find((th) => th.id === Number(key.slice(1)))?.anchor : S.composer?.chips[Number(key.slice(1))];
}

/** Where a tracked anchor is on the stage: a box, null when this version has no such thing, undefined while not known or not in view. */
function rectOf(key: string): Rect | null | undefined {
  const sf = surface();
  const a = anchorOf(key);
  if (!sf || !a || a.kind === "page") return undefined;
  return sf.rect(a, key);
}

/** A page on another machine: its comments are read here, and written there. */
function readOnly(): boolean {
  return !!site()?.peer;
}

/** Comment mode: a click in the page opens a new comment there. */
export function setSelecting(on: boolean) {
  if (on && readOnly()) return;
  S.selecting = on;
  $("select-tip").hidden = !on;
  if (on) {
    S.listOpen = false;
    S.historyOpen = false;
    S.openThread = null;
    S.menuOpen = false;
    rerender();
  }
  renderDock();
  syncFrame();
}

/** What a comment is on, in a few words. */
export function chipLabel(c: Chip): string {
  if (c.kind === "page") return t("thread.page");
  const partKey = `${S.kind}.part`;
  const title = c.partTitle ?? c.part ?? "";
  if (c.kind === "part") return isKey(partKey) ? t(partKey, { title }) : t("chip.part", { title });
  if (c.part) return `${title} · ${chipLabel({ ...c, part: undefined })}`;
  if (c.kind === "item") return c.label ?? c.key ?? "";
  if (c.kind === "text" && c.quote) return t("chip.text", { quote: c.quote.length > 40 ? `${c.quote.slice(0, 40)}…` : c.quote });
  const words = (c.text ?? "").slice(0, 32);
  return `<${c.tag ?? "element"}>${words ? ` ${words}${(c.text ?? "").length > 32 ? "…" : ""}` : ""}`;
}

/** A new comment about a whole part (a design's board), its pin at the part's top right. */
export function commentPart(id: string) {
  const p = surface()?.part(id);
  if (!p || readOnly()) return;
  if (S.selecting) setSelecting(false);
  S.composer = { chips: [{ kind: "part", path: `/${p.file}`, selector: "", part: p.id, partTitle: p.title }], page: false };
  S.openThread = null;
  S.menuOpen = false;
  S.listOpen = false;
  S.historyOpen = false;
  rerender();
  focusPop();
}

/** Something was picked in comment mode: a whole part starts a new comment; an element or item moves it, or with words typed, joins it. */
function pick(c: Chip) {
  if (!S.selecting) return;
  if (c.kind === "part") S.composer = { chips: [c], page: false };
  else {
    if (!S.composer || S.composer.page || !popText() || S.composer.chips[0]?.kind === "part") S.composer = { chips: [], page: false };
    const same = (x: Chip) => x.kind === c.kind && x.selector === c.selector && x.quote === c.quote && x.part === c.part && x.key === c.key;
    if (S.composer.chips.some(same) || S.composer.chips.length >= 12) return;
    S.composer.chips.push(c);
  }
  S.openThread = null;
  S.menuOpen = false;
  syncFrame();
  renderThreads();
}

/** What the kind's view reports (web/kinds/types.ts SurfaceEvents). */
export const surfaceEvents: SurfaceEvents = {
  pick,
  open(key) {
    const id = key.startsWith("t") ? Number(key.slice(1)) : NaN;
    if (S.threads.some((th) => th.id === id)) showThread(id, false);
  },
  commentPart,
  press: () => outsidePress(),
  escape: () => escape(),
  changed() {
    drawPins();
    // A new version's document reports after the card was drawn: what the card says of its element may have changed.
    const th = S.threads.find((x) => x.id === S.openThread);
    if (th && !S.composer && !$("pop").hidden && $("pop").dataset.hint !== anchorHint(th)) renderPop();
    else placePop();
  },
};

/** A press in the page outside comment mode closes the card, and a new comment nobody wrote in. */
function outsidePress() {
  if (S.menuOpen) S.menuOpen = false;
  if (S.openThread !== null) S.openThread = null;
  else if (S.composer && !popText()) S.composer = null;
  else return;
  syncFrame();
  renderThreads();
}

// ---------------------------------------------------------------- the open page's threads

export async function refreshChat(s: Site) {
  try {
    const c = await api<{ messages: Message[]; threads: Thread[]; conversation: typeof S.conversation }>(`${siteApi(s)}/chat`);
    if (S.route.view !== "page" || S.route.id !== s.id) return;
    S.messages = c.messages;
    S.threads = c.threads;
    S.conversation = c.conversation;
    if (S.openThread !== null && !S.threads.some((x) => x.id === S.openThread)) S.openThread = null;
    syncFrame();
    renderThreads();
  } catch {
    // the live feed brings the rest
  }
}

/** Everything that shows threads: the pins, the open card, the dock and the list. */
export function renderThreads() {
  drawPins();
  renderPop();
  renderDock();
  renderList();
}

/** The open page's conversation again, when it is the one named. */
function refresh(name: string) {
  const s = site();
  if (s?.name === name) void refreshChat(s);
}

export function upsertMessage(m: Message) {
  const i = S.messages.findIndex((x) => x.id === m.id);
  const was = i >= 0 ? S.messages[i]! : null;
  if (i >= 0) S.messages[i] = m;
  else S.messages.push(m);
  if (was?.status === "running" && m.status !== "running") refresh(m.site);
  if (m.thread !== null && !S.threads.some((x) => x.id === m.thread)) refresh(m.site);
  renderThreads();
}

export function upsertThread(th: Thread) {
  const i = S.threads.findIndex((x) => x.id === th.id);
  if (i >= 0) S.threads[i] = th;
  else S.threads.push(th);
  syncFrame();
  renderThreads();
}

export function dropThread(id: number) {
  S.threads = S.threads.filter((x) => x.id !== id);
  S.messages = S.messages.filter((m) => m.thread !== id);
  if (S.openThread === id) S.openThread = null;
  syncFrame();
  renderThreads();
}

// ---------------------------------------------------------------- pins

/** A pin's size; its pointed corner sits on the spot that was clicked. */
const PIN = 30;
const ICON_SPARK = '<path d="M12 3c.5 4.5 2 6.5 6.5 7.5C14 11.5 12.5 13.5 12 18c-.5-4.5-2-6.5-6.5-7.5C10 9.5 11.5 7.5 12 3Z"/>';
const ICON_PERSON = '<circle cx="12" cy="8.5" r="3.5"/><path d="M5 19.5c1.2-3.3 3.8-5 7-5s5.8 1.7 7 5"/>';
const ICON_PAGE = '<path d="M7 3h7l5 5v13H7z"/><path d="M14 3v5h5"/>';
const ICON_CHECK = '<rect x="4" y="4" width="16" height="16" rx="4"/><path d="M8.5 12.2l2.4 2.4 4.6-5"/>';
const ICON_UNDO = '<path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/>';
const ICON_MORE = '<circle cx="5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="19" cy="12" r="1.2"/>';
const ICON_UP = '<path d="M12 19V5M6 11l6-6 6 6"/>';
const ICON_CHEV_UP = '<path d="M6 15l6-6 6 6"/>';
const ICON_CHEV_DOWN = '<path d="M6 9l6 6 6-6"/>';

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export function threadMessages(id: number): Message[] {
  return S.messages.filter((m) => m.thread === id);
}

export function threadRunning(id: number): boolean {
  return S.messages.some((m) => m.thread === id && m.status === "running");
}

/** The thread's element is not in the document the frame shows (another version removed it). */
function detached(th: Thread): boolean {
  const a = th.anchor;
  const sf = surface();
  if (a.kind === "page" || !sf) return false;
  // The view says this version has no such thing: its part is gone, its element or item is, or it was made on another kind of page.
  return rectOf(`t${th.id}`) === null;
}

/** The thread's element is found by its place only: its words changed since the comment. */
function reworded(th: Thread): boolean {
  return th.anchor.kind !== "page" && !!surface()?.changed?.(th.anchor, `t${th.id}`);
}

/** What the card says of the thread's element: gone, on another page of the site, or reworded. */
function anchorHint(th: Thread): string {
  if (detached(th)) return t("thread.detachedHelp");
  const other = surface()?.elsewhere?.(th.anchor);
  if (other) return t("thread.elsewhere", { path: other });
  return reworded(th) ? t("thread.changedHelp") : "";
}

function stageSize(): { w: number; h: number } {
  const st = $("stage");
  return { w: st.clientWidth, h: st.clientHeight };
}

function avatar(kind: "me" | "ai" | "page"): HTMLElement {
  const a = el("span", { class: `av ${kind}` });
  a.append(icon(kind === "me" ? ICON_PERSON : kind === "ai" ? ICON_SPARK : ICON_PAGE));
  return a;
}

/** Where a pin is: on its spot in the page (pointed corner on it), docked at the right edge, or past the top or bottom. */
type Spot = { left: number; top: number; flip: boolean; docked: boolean } | { off: "above" | "below" } | null;

/** The spot of an element and a point inside it (fractions; old anchors without one: its middle). */
function spotOn(r: Rect, fx: number | undefined, fy: number | undefined, W: number, H: number): Spot {
  const x = r.x + r.w * (fx ?? 0.5);
  const y = r.y + r.h * (fy ?? 0.5);
  // A view that pans sideways hides pins gone past its sides.
  if (surface()?.pans && (x < -PIN || x > W + PIN)) return null;
  if (y < 0) return { off: "above" };
  if (y > H) return { off: "below" };
  const flip = y > H - PIN - 8;
  return { left: clamp(x, 4, W - PIN - 4), top: flip ? y - PIN : y, flip, docked: false };
}

/** The n-th docked pin: whole-page threads and threads whose element is gone, down the right edge. */
/** The stage's edges the kind's own controls take (a toolbar on top, a player at the bottom). */
function insets(): { top: number; bottom: number } {
  const i = surface()?.insets?.() ?? {};
  return { top: i.top ?? 0, bottom: i.bottom ?? 0 };
}

function dockSpot(n: number, W: number): Spot {
  return { left: W - PIN - 16, top: insets().top + 16 + n * (PIN + 10), flip: false, docked: true };
}

/** Each visible thread's spot, in id order, with docked ones numbered down the edge. */
function spots(): Map<number, Spot> {
  const { w: W, h: H } = stageSize();
  const out = new Map<number, Spot>();
  let docked = 0;
  const taken: { left: number; top: number }[] = [];
  for (const th of [...S.threads].sort((a, b) => a.id - b.id)) {
    if (th.resolved && th.id !== S.openThread) continue;
    let s: Spot = null;
    if (th.anchor.kind === "page" || detached(th)) s = dockSpot(docked++, W);
    else {
      const r = rectOf(`t${th.id}`);
      if (r) s = th.anchor.kind === "part" ? spotOn(r, th.anchor.x ?? 1, th.anchor.y ?? 0, W, H) : spotOn(r, th.anchor.x, th.anchor.y, W, H);
    }
    // Two pins on the same spot sit side by side.
    if (s && "left" in s && !s.docked) {
      const spot = s;
      for (let i = 0; i < 30 && taken.some((p) => Math.abs(p.left - spot.left) < PIN - 6 && Math.abs(p.top - spot.top) < PIN - 6); i++) spot.left += PIN - 6;
      taken.push(spot);
    }
    out.set(th.id, s);
  }
  return out;
}

/** The spot a new comment's pin takes. */
function composerSpot(): Spot {
  if (!S.composer) return null;
  const { w: W, h: H } = stageSize();
  if (S.composer.page) return dockSpot(S.threads.filter((th) => (!th.resolved || th.id === S.openThread) && (th.anchor.kind === "page" || detached(th))).length, W);
  const r = rectOf("c0");
  const c = S.composer.chips[0];
  if (!r || !c) return null;
  return c.kind === "part" ? spotOn(r, c.x ?? 1, c.y ?? 0, W, H) : spotOn(r, c.x, c.y, W, H);
}

const pinEls = new Map<number, HTMLButtonElement>();
let currentSpots = new Map<number, Spot>();

function placeEl(e: HTMLElement, s: { left: number; top: number; flip: boolean }) {
  e.style.transform = `translate(${Math.round(s.left)}px, ${Math.round(s.top)}px)`;
  e.classList.toggle("flip", s.flip);
}

export function drawPins() {
  const layer = $("pins");
  // The comment-mode tip keeps above the kind's bottom controls.
  $("stage").style.setProperty("--kind-bottom", `${insets().bottom}px`);
  const live = S.route.view === "page";
  currentSpots = live ? spots() : new Map();
  const seen = new Set<number>();
  let above = 0;
  let below = 0;
  for (const th of S.threads) {
    const s = currentSpots.get(th.id);
    if (!s) continue;
    if ("off" in s) {
      if (s.off === "above") above++;
      else below++;
      continue;
    }
    seen.add(th.id);
    let b = pinEls.get(th.id);
    if (!b) {
      b = el("button", { type: "button", class: "pin" });
      const id = th.id;
      b.addEventListener("click", () => (S.openThread === id ? closePop() : showThread(id, false)));
      pinEls.set(th.id, b);
      layer.append(b);
    }
    const list = threadMessages(th.id);
    const last = list[list.length - 1];
    const run = threadRunning(th.id);
    const det = detached(th);
    const who: "me" | "ai" | "page" = th.anchor.kind === "page" && !last?.reply ? "page" : last && (last.reply || run) ? "ai" : "me";
    if (b.dataset.who !== who) {
      b.dataset.who = who;
      b.replaceChildren(avatar(who));
    }
    b.classList.toggle("run", run);
    b.classList.toggle("open", S.openThread === th.id);
    b.classList.toggle("docked", s.docked);
    b.classList.toggle("detached", det);
    b.classList.toggle("resolved", th.resolved);
    b.dataset.n = list.length > 1 ? String(list.length) : "";
    placeEl(b, s);
    const label = th.anchor.kind === "page" ? t("thread.newPage") : chipLabel(th.anchor);
    b.title = det ? `${label} · ${t("thread.detached")}` : t(run ? "thread.pinRunning" : "thread.pin", { label });
    if (!det && reworded(th)) b.title += ` · ${t("thread.changed")}`;
    b.setAttribute("aria-label", b.title);
    b.setAttribute("aria-expanded", String(S.openThread === th.id));
  }
  for (const [id, b] of pinEls) {
    if (!seen.has(id)) {
      b.remove();
      pinEls.delete(id);
    }
  }
  // The new comment's pin, filled with the accent, where it will be.
  let draftPin = layer.querySelector<HTMLElement>(".pin-draft");
  const cs = live ? composerSpot() : null;
  if (cs && "left" in cs) {
    if (!draftPin) {
      draftPin = el("span", { class: "pin pin-draft" }, avatar(S.composer?.page ? "page" : "me"));
      layer.append(draftPin);
    }
    placeEl(draftPin, cs);
    draftPin.classList.toggle("docked", cs.docked);
  } else draftPin?.remove();
  // Pins past the top or the bottom: a tab at that edge shows how many and brings the nearest into view.
  for (const [side, n] of [["above", above], ["below", below]] as const) {
    let tab = layer.querySelector<HTMLButtonElement>(`.more.${side}`);
    if (!n) {
      tab?.remove();
      continue;
    }
    if (!tab) {
      tab = el("button", { type: "button", class: `more ${side}` });
      tab.addEventListener("click", () => revealNearest(side));
      layer.append(tab);
    }
    tab.replaceChildren(icon(side === "above" ? ICON_CHEV_UP : ICON_CHEV_DOWN), el("span", { textContent: t(side === "above" ? "more.above" : "more.below", { n }) }));
  }
  // Outlines: the open thread's element, and the elements picked for a new comment, numbered.
  for (const o of Array.from(layer.querySelectorAll(".ol"))) o.remove();
  const outline = (r: Rect, n?: number) => {
    // A point (w = h = 0: a spot in a frame, no element there) is marked, not outlined.
    const point = r.w === 0 && r.h === 0;
    const o = el("div", { class: point ? "ol pt" : "ol" });
    o.style.cssText = point ? `left:${r.x - 7}px;top:${r.y - 7}px` : `left:${r.x - 3}px;top:${r.y - 3}px;width:${r.w + 6}px;height:${r.h + 6}px`;
    if (n !== undefined) o.append(el("span", { class: "ol-n", textContent: String(n) }));
    layer.prepend(o);
  };
  if (live && S.openThread !== null) {
    const r = rectOf(`t${S.openThread}`);
    if (r) outline(r);
  }
  if (live) S.composer?.chips.forEach((_, i) => {
    const r = rectOf(`c${i}`);
    if (r) outline(r, S.composer!.chips.length > 1 ? i + 1 : undefined);
  });
}

function revealNearest(side: "above" | "below") {
  const ids = S.threads.filter((th) => {
    const s = currentSpots.get(th.id);
    return s && "off" in s && s.off === side;
  });
  const th = side === "above" ? ids[ids.length - 1] : ids[0];
  if (th) showThread(th.id, true);
}

// ---------------------------------------------------------------- the card: a thread, or a new comment

export function phone(): boolean {
  return !window.matchMedia("(min-width: 760px)").matches;
}

export function showThread(id: number, reveal: boolean) {
  S.composer = null;
  S.openThread = id;
  S.menuOpen = false;
  S.historyOpen = false;
  // The list closes when a thread is chosen: the card goes where the pin is, often under the list.
  S.listOpen = false;
  if (S.selecting) setSelecting(false);
  const th = S.threads.find((x) => x.id === id);
  syncFrame();
  if (th && th.anchor.kind !== "page") {
    // Every way a thread opens (its pin, the list, the kind's own marker) lets the kind react; from the list it is also brought into view.
    surface()?.opened?.(th.anchor);
    if (reveal) surface()?.reveal(th.anchor);
  }
  rerender();
  focusPop();
}

export function closePop() {
  S.composer = null;
  S.openThread = null;
  S.menuOpen = false;
  syncFrame();
  renderThreads();
}

export function focusPop() {
  if (phone()) return;
  requestAnimationFrame(() => $("pop").querySelector<HTMLTextAreaElement>("textarea")?.focus());
}

function popText(): string {
  return $("pop").querySelector("textarea")?.value.trim() ?? "";
}

/** A new comment about the whole page, docked at the edge like its pin will be. */
export function askPage() {
  if (S.selecting) setSelecting(false);
  S.composer = { chips: [], page: true };
  S.openThread = null;
  S.menuOpen = false;
  S.listOpen = false;
  S.historyOpen = false;
  rerender();
  focusPop();
}

export function renderPop() {
  const pop = $("pop");
  const th = S.openThread !== null ? S.threads.find((x) => x.id === S.openThread) ?? null : null;
  const key = S.composer ? (S.composer.page ? "page" : "new") : th ? `t${th.id}${site()?.peer ?? ""}` : "";
  if (!key || S.route.view !== "page") {
    pop.hidden = true;
    pop.dataset.key = "";
    return;
  }
  if (pop.dataset.key !== key) {
    // A new comment keeps what was typed when another element is added to it.
    const keep = key === "new" && pop.dataset.key === "new" ? popText() : "";
    pop.dataset.key = key;
    const ta = el("textarea", { rows: 2, value: keep });
    ta.addEventListener("input", () => {
      ta.style.height = "auto";
      ta.style.height = `${Math.min(ta.scrollHeight, 160)}px`;
      paintPopSend();
    });
    ta.addEventListener("keydown", (e) => {
      if (submitsChat(e)) {
        e.preventDefault();
        void sendPop();
      }
    });
    const send = el("button", { type: "submit", class: "sp-send pop-send" }, icon(ICON_UP));
    const form = el("form", { class: "pop-foot" }, ta, send);
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      void sendPop();
    });
    form.hidden = readOnly();
    pop.replaceChildren(el("div", { class: "pop-head" }), el("div", { class: "pop-body" }), form);
    if (!th) focusPop();
  }
  const head = pop.querySelector(".pop-head")!;
  const body = pop.querySelector<HTMLElement>(".pop-body")!;
  const ta = pop.querySelector("textarea")!;
  const send = pop.querySelector<HTMLButtonElement>(".pop-send")!;
  ta.placeholder = S.composer ? t(S.composer.page ? "thread.pagePlaceholder" : "thread.placeholder") : t("thread.reply");
  ta.setAttribute("aria-label", ta.placeholder);
  send.title = t("chat.send");
  send.setAttribute("aria-label", send.title);
  const close = el("button", { type: "button", class: "sp-icon-btn sm", title: t("nav.close") }, icon(ICON_X));
  close.setAttribute("aria-label", t("nav.close"));
  close.addEventListener("click", closePop);
  const notes: HTMLElement[] = [];
  if (readOnly()) notes.push(el("p", { class: "sp-hint pop-note", textContent: whereText() }));
  else if (!S.config.space) notes.push(el("p", { class: "sp-hint pop-note", textContent: `${t("space.off")} ${t("space.offHelp")}` }));
  if (S.composer) {
    const title = S.composer.page ? t("thread.newPage") : t("thread.new");
    pop.setAttribute("aria-label", title);
    head.replaceChildren(avatar(S.composer.page ? "page" : "me"), el("b", { class: "who", textContent: title }), el("span", { class: "grow" }), close);
    const kids: HTMLElement[] = [];
    if (!S.composer.page) {
      kids.push(el("ul", { class: "pop-chips" }, ...S.composer.chips.map((c, i) => {
        const rm = el("button", { type: "button", class: "chip-x", title: t("chip.remove") }, icon(ICON_X));
        rm.setAttribute("aria-label", `${t("chip.remove")} ${i + 1}`);
        rm.addEventListener("click", () => {
          S.composer!.chips.splice(i, 1);
          if (!S.composer!.chips.length) S.composer = null;
              syncFrame();
          renderThreads();
        });
        const li = el("li", { class: "chip", title: c.selector });
        if (S.composer!.chips.length > 1) li.append(el("span", { class: "chip-n", textContent: String(i + 1) }));
        li.append(el("span", { class: "chip-l", textContent: chipLabel(c) }), rm);
        return li;
      })));
    }
    if (!S.threads.some((x) => threadMessages(x.id).length)) kids.push(el("p", { class: "sp-hint pop-note", textContent: whereText() }));
    body.replaceChildren(...kids, ...notes);
  } else if (th) {
    const list = threadMessages(th.id);
    const label = th.anchor.kind === "page" ? t("thread.newPage") : chipLabel(th.anchor);
    pop.setAttribute("aria-label", label);
    const resolve = el("button", { type: "button", class: "sp-icon-btn sm", title: th.resolved ? t("thread.reopen") : t("thread.resolveHelp") }, icon(th.resolved ? ICON_UNDO : ICON_CHECK));
    resolve.setAttribute("aria-label", th.resolved ? t("thread.reopen") : t("thread.resolve"));
    resolve.addEventListener("click", () => void resolveThread(th, !th.resolved));
    const more = el("button", { type: "button", class: "sp-icon-btn sm", title: t("thread.more") }, icon(ICON_MORE));
    more.setAttribute("aria-label", t("thread.more"));
    more.setAttribute("aria-expanded", String(S.menuOpen));
    more.addEventListener("click", () => {
      S.menuOpen = !S.menuOpen;
      renderPop();
    });
    const tools = el("div", { class: "pop-tools" }, ...(readOnly() ? [] : [resolve, more]), close);
    if (S.menuOpen) {
      const del = el("button", { type: "button", class: "menu-item danger-txt", textContent: t("thread.delete") });
      del.disabled = threadRunning(th.id);
      del.addEventListener("click", () => void deleteThread(th));
      tools.append(el("div", { class: "menu", role: "menu" }, del));
    }
    const tag = el("span", { class: th.anchor.kind === "page" ? "anchor-l page" : "chip sm anchor-l" }, el("span", { class: "chip-l", textContent: label }));
    head.replaceChildren(tag, el("span", { class: "grow" }), tools);
    const kids: HTMLElement[] = [];
    const flags = el("div", { class: "anchor" });
    if (th.resolved) flags.append(el("span", { class: "sp-badge ok", textContent: t("thread.resolved") }));
    const hint = anchorHint(th);
    pop.dataset.hint = hint;
    if (hint) flags.append(el("span", { class: "sp-hint", textContent: hint }));
    if (flags.childNodes.length) kids.push(flags);
    for (const m of list) kids.push(...threadEntry(m));
    body.replaceChildren(...kids, ...notes);
    if (list.some((m) => m.status === "running")) body.scrollTop = body.scrollHeight;
  }
  paintPopSend();
  pop.hidden = false;
  placePop();
}

/** Where messages go, in words, for the first comment on a page. */
export function whereText(): string {
  const peer = site()?.peer;
  if (peer) return t("machine.readOnly", { machine: peer });
  return S.conversation.mode === "continue"
    ? S.conversation.agent ? t("chat.whereContinue", { agent: agentName(S.conversation.agent) }) : t("chat.whereContinueUnknown")
    : t("chat.whereNew");
}

/** One message of a thread: the person's words (with any extra picks), then the agent's answer. */
function threadEntry(m: Message): HTMLElement[] {
  const out: HTMLElement[] = [];
  const me = el("div", { class: "tm me" });
  me.append(el("div", { class: "tm-head" }, avatar("me"), el("b", { class: "who", textContent: t("thread.me") }), el("span", { class: "sp-hint when", textContent: ago(m.createdAt) })));
  const extra = m.chips.slice(1);
  if (extra.length) me.append(el("div", { class: "msg-chips" }, ...extra.map((c) => el("span", { class: "chip sm" }, el("span", { class: "chip-l", textContent: chipLabel(c) })))));
  if (m.text) me.append(el("div", { class: "tm-text", textContent: m.text }));
  out.push(me);
  const ai = el("div", { class: "tm ai" });
  const head = el("div", { class: "tm-head" }, avatar("ai"), el("b", { class: "who", textContent: agentName(m.agent) || t("msg.waiting") }));
  if (m.status === "running") head.append(el("span", { class: "sp-badge run", textContent: t("msg.running") }));
  else {
    head.append(el("span", { class: "sp-hint when", textContent: ago(m.finishedAt ?? m.createdAt) }));
    if (m.status !== "done") head.append(el("span", { class: `sp-badge ${m.status === "failed" ? "bad" : "off"}`, textContent: t(`msg.${m.status}` as Key) }));
  }
  if (m.version !== null) head.append(el("span", { class: "sp-chip", textContent: t("msg.published", { v: m.version }) }));
  ai.append(head);
  if (m.reply) ai.append(richText(m.reply));
  if (m.status === "running") {
    const now = m.steps.length ? m.steps[m.steps.length - 1]! : t("msg.waiting");
    const row = el("div", { class: "tm-progress" }, el("span", { class: "sp-hint step-now", textContent: now }));
    const stop = el("button", { class: "sp-btn ghost sm", type: "button", textContent: t("chat.stop") });
    stop.addEventListener("click", () => void api(`${siteApi({ name: m.site })}/chat/stop`, { method: "POST" }).catch((e) => toast(t("toast.failed", { error: errorText(e) }), true)));
    if (!readOnly()) row.append(stop);
    ai.append(row);
  } else if (m.steps.length) {
    ai.append(el("details", { class: "msg-steps" }, el("summary", { textContent: t(m.steps.length === 1 ? "msg.steps.one" : "msg.steps", { n: m.steps.length }) }), el("ol", {}, ...m.steps.map((x) => el("li", { textContent: x })))));
  }
  if (m.status === "failed" && m.error) {
    const k = `err.${m.error}`;
    ai.append(el("p", { class: "msg-err", textContent: `${isKey(k) ? t(k) : m.error}${m.detail ? ` (${m.detail})` : ""}` }));
  }
  out.push(ai);
  return out;
}

/** An agent's reply: plain text with Markdown links, `code` and **bold** drawn as such; nothing else is interpreted. */
function richText(text: string): HTMLElement {
  const box = el("div", { class: "msg-reply" });
  const re = /\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]{1,500})\)|`([^`\n]{1,300})`|\*\*([^*\n]{1,300})\*\*/g;
  let at = 0;
  for (const m of text.matchAll(re)) {
    box.append(text.slice(at, m.index));
    if (m[1] && m[2]) box.append(el("a", { href: m[2], target: "_blank", rel: "noopener", textContent: m[1] }));
    else if (m[3]) box.append(el("code", { textContent: m[3] }));
    else if (m[4]) box.append(el("b", { textContent: m[4] }));
    at = m.index! + m[0].length;
  }
  box.append(text.slice(at));
  return box;
}

function running(): Message | undefined {
  return S.messages.find((m) => m.status === "running");
}

let sending = false;

function paintPopSend() {
  const pop = $("pop");
  const ta = pop.querySelector("textarea");
  const b = pop.querySelector<HTMLButtonElement>(".pop-send");
  if (!ta || !b) return;
  b.disabled = !canSend() || !ta.value.trim();
}

/** A message can go out now: the Space answers, and no message of the page is being worked on. */
const canSend = () => !sending && S.config.space && !running();

/** Beside its pin (right, else left), kept in view; a bottom sheet on a phone; near the top when it has no pin. */
export function placePop() {
  const pop = $("pop");
  if (pop.hidden) return;
  const sheet = phone();
  pop.classList.toggle("sheet", sheet);
  if (sheet) {
    pop.style.left = pop.style.top = "";
    return;
  }
  const { w: W, h: H } = stageSize();
  const s = S.composer ? composerSpot() : S.openThread !== null ? currentSpots.get(S.openThread) ?? null : null;
  const pw = pop.offsetWidth;
  const ph = pop.offsetHeight;
  let left: number;
  let top: number;
  if (!s || "off" in s) {
    left = (W - pw) / 2;
    top = 16;
  } else {
    left = s.left + PIN + 10;
    if (left + pw > W - 8) left = s.left - pw - 10;
    top = s.flip ? s.top + PIN - ph : s.top - 2;
  }
  pop.style.left = `${Math.round(clamp(left, 8, Math.max(8, W - pw - 8)))}px`;
  pop.style.top = `${Math.round(clamp(top, 8, Math.max(8, H - ph - 8)))}px`;
}

async function sendPop() {
  const s = site();
  const ta = $("pop").querySelector("textarea");
  if (!s || !ta || !canSend()) return;
  const text = ta.value.trim();
  if (!text) return;
  const body = S.composer
    ? S.composer.page ? { text, chips: [], page: true } : { text, chips: S.composer.chips }
    : S.openThread !== null ? { text, chips: [], thread: S.openThread } : null;
  if (!body) return;
  sending = true;
  paintPopSend();
  try {
    const r = await api<{ message: Message }>(`${siteApi(s)}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    ta.value = "";
    ta.style.height = "";
    if (S.composer) {
      S.composer = null;
      S.openThread = r.message.thread;
      if (S.selecting) setSelecting(false);
    }
    upsertMessage(r.message);
    syncFrame();
  } catch (e) {
    toast(t("toast.failed", { error: errorText(e) }), true);
  } finally {
    sending = false;
    paintPopSend();
  }
}

async function resolveThread(th: Thread, resolved: boolean, quiet = false) {
  try {
    const r = await api<{ thread: Thread }>(`${siteApi({ name: th.site })}/threads/${th.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ resolved }),
    });
    if (resolved && S.openThread === th.id) S.openThread = null;
    S.menuOpen = false;
    upsertThread(r.thread);
    // Resolving hides the pin: say where the thread went, and let it be taken back.
    if (resolved && !quiet) toast(t("thread.resolvedToast"), false, { label: t("act.undo"), run: () => void resolveThread(r.thread, false, true).then(() => showThread(r.thread.id, false)) });
  } catch (e) {
    toast(t("toast.failed", { error: errorText(e) }), true);
  }
}

async function deleteThread(th: Thread) {
  S.menuOpen = false;
  if (!(await confirmDialog(t("thread.deleteTitle"), t("thread.deleteText")))) {
    renderPop();
    return;
  }
  try {
    await api(`${siteApi({ name: th.site })}/threads/${th.id}`, { method: "DELETE" });
    dropThread(th.id);
    toast(t("thread.deleted"));
  } catch (e) {
    toast(t("toast.failed", { error: errorText(e) }), true);
  }
}

// ---------------------------------------------------------------- the dock and the list of all comments

function openCount(): number {
  return S.threads.filter((th) => !th.resolved).length;
}

export function renderDock() {
  const mode = $("comment-mode");
  mode.setAttribute("aria-pressed", String(S.selecting));
  mode.title = t(S.selecting ? "dock.commentOff" : "dock.comment");
  mode.setAttribute("aria-label", mode.title);
  const n = openCount();
  $("mode-dot").hidden = S.selecting || !S.threads.some((th) => threadRunning(th.id));
  const lt = $("list-toggle");
  lt.setAttribute("aria-expanded", String(S.listOpen));
  lt.title = n ? t("dock.listN", { n }) : t("dock.list");
  lt.setAttribute("aria-label", lt.title);
  const badge = $("list-n");
  badge.hidden = !n;
  badge.textContent = String(n);
  ($("page-ask") as HTMLButtonElement).disabled = !S.config.space;
}

export function renderList() {
  $("list").hidden = !S.listOpen;
  if (!S.listOpen) return;
  $<HTMLInputElement>("list-resolved").checked = S.showResolved;
  $("no-space").hidden = S.config.space || readOnly();
  const where = $("where");
  where.hidden = !S.config.space && !readOnly();
  where.textContent = whereText();
  const ul = $("threads");
  const all = [...S.threads].sort((a, b) => b.id - a.id);
  const shown = all.filter((th) => S.showResolved || !th.resolved);
  if (!shown.length) {
    ul.replaceChildren(el("li", { class: "sp-hint threads-empty", textContent: all.length ? t("list.noOpen") : t("list.empty") }));
    return;
  }
  ul.replaceChildren(...shown.map((th) => {
    const list = threadMessages(th.id);
    const first = list[0];
    const last = list[list.length - 1];
    const head = el("div", { class: "row-head" }, el("span", { class: th.anchor.kind === "page" ? "anchor-l page" : "chip sm anchor-l" }, el("span", { class: "chip-l", textContent: th.anchor.kind === "page" ? t("thread.newPage") : chipLabel(th.anchor) })), el("span", { class: "grow" }));
    if (threadRunning(th.id)) head.append(el("span", { class: "sp-badge run", textContent: t("msg.running") }));
    else if (th.resolved) head.append(el("span", { class: "sp-badge ok", textContent: t("thread.resolved") }));
    else if (detached(th)) head.append(el("span", { class: "sp-badge off", textContent: t("thread.detached") }));
    const b = el("button", { type: "button", class: "row" }, head);
    if (first?.text) b.append(el("div", { class: "row-text", textContent: first.text }));
    const tail = last?.reply ? last.reply.split("\n").filter(Boolean).pop() ?? "" : "";
    if (tail) b.append(el("div", { class: "row-reply", textContent: tail }));
    b.append(el("div", { class: "sp-hint row-meta", textContent: `${last ? ago(last.createdAt) : ago(th.createdAt)} · ${t(list.length === 1 ? "list.messages.one" : "list.messages", { n: list.length })}` }));
    b.classList.toggle("current", S.openThread === th.id);
    b.addEventListener("click", () => showThread(th.id, true));
    return el("li", {}, b);
  }));
}

/** Esc: the menu, then the card, then comment mode, then the panels. */
export function escape() {
  if (S.menuOpen) {
    S.menuOpen = false;
    renderPop();
  } else if (S.composer || S.openThread !== null) closePop();
  else if (S.selecting) setSelecting(false);
  else if (S.historyOpen || S.listOpen) {
    S.historyOpen = false;
    S.listOpen = false;
    rerender();
  }
}

new ResizeObserver(() => {
  drawPins();
  placePop();
  renderDock();
}).observe($("stage"));
