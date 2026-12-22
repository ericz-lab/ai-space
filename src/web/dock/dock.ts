import { createDockCore, type Dock, type DockAction, resolveDock, titleOf } from "./core.ts";
import css from "./dock.css";
import { type Box, OBSTACLES, clampPosition, liftAbove, pageLang, pageTheme, parsePosition, positionKey } from "./page.ts";

/**
 * The one floating button on an app page (docs/feedback.md#one-button-for-every-widget), shared by
 * every widget that wants one. A widget's bundle imports `spaceDock()` and registers its action;
 * whichever bundle runs first makes the dock and draws it, the others find it on `window.__spaceDock`.
 *
 * The drawing is Fix this's button as it always was: 36 px (44 px on touch) at 60 % opacity, dimmed
 * while the page scrolls, gone in full screen and in frames, dragged with a 4 px click threshold,
 * back to its corner on a double-click, its spot kept per app. In its corner it rises above a control
 * or a toast of the page it would cover. With one action the button is that
 * action. With more, it is the primary one, and the others slide out above it as small satellites
 * on hover or keyboard focus.
 */

let mine: Dock | null = null;

/** The page's dock, made and drawn on first use. A dock of another version on the page makes this bundle draw its own. */
export function spaceDock(): Dock {
  if (mine) return mine;
  const w = window as Window & { __spaceDock?: unknown };
  mine = resolveDock(w, () => {
    const core = createDockCore();
    drawDock(core);
    return core;
  }).dock;
  return mine;
}

function drawDock(core: ReturnType<typeof createDockCore>): void {
  // In a frame there is no floating button (the Develop page's Preview tab has its own picking).
  if (window.top !== window) return;

  const local = (() => { try { return window.localStorage; } catch { return undefined; } })();
  const read = (k: string) => { try { return local?.getItem(k) ?? null; } catch { return null; } };
  const write = (k: string, v: string | null) => { try { if (v === null) local?.removeItem(k); else local?.setItem(k, v); } catch { /* blocked */ } };
  const coarse = () => window.matchMedia?.("(pointer: coarse)").matches ?? false;
  const size = () => (coarse() ? 44 : 36);
  const margin = () => (coarse() ? 20 : 16);

  let host: HTMLElement | null = null;
  const root = document.createElement("div");
  root.className = "root";
  const group = document.createElement("div");
  group.className = "dock";
  const fab = document.createElement("button");
  fab.type = "button";
  fab.className = "fab";
  const sats = document.createElement("div");
  sats.className = "sats";
  group.append(sats, fab);
  root.append(group);

  let pos: { right: number; bottom: number } | null = null;
  let posApp: string | null = null;
  const loadPos = () => {
    const app = core.app();
    if (!app || app === posApp) return;
    posApp = app;
    pos = parsePosition(read(positionKey(app)));
  };
  let drag: { x: number; y: number; right: number; bottom: number; moved: boolean; id: number } | null = null;
  // In its corner (never on a spot the person dragged it to) the button rises above what it would cover.
  let lift = 0;
  const spot = () => {
    const p = clampPosition(pos ?? { right: margin(), bottom: margin() }, size(), window.innerWidth, window.innerHeight);
    return pos ? p : { right: p.right, bottom: p.bottom + lift };
  };
  const place = () => {
    const p = spot();
    group.style.right = `${p.right}px`;
    group.style.bottom = pos ? `${p.bottom}px` : `calc(${p.bottom}px + env(safe-area-inset-bottom))`;
    return p;
  };
  const anyOpen = () => core.actions().some((a) => { try { return a.isOpen(); } catch { return false; } });
  const movedOpen = () => {
    for (const a of core.actions()) {
      try { if (a.isOpen()) a.moved?.(); } catch { /* the widget's own */ }
    }
  };
  /** The box of the page's control under a point: the topmost page element there, if it is one. Space's own hosts are skipped. */
  const obstacleAt = (x: number, y: number): Box | null => {
    for (const el of document.elementsFromPoint(x, y)) {
      if (el.tagName.startsWith("SPACE-")) continue;
      const hit = el.closest(OBSTACLES);
      if (!hit) return null;
      const r = hit.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    }
    return null;
  };
  /** Moves the button out of the way: not while it is dragged, a panel is open, or it is hidden or placed by hand. */
  const avoid = () => {
    if (!host || pos || drag || group.hidden || anyOpen()) return;
    const r = group.getBoundingClientRect();
    const next = liftAbove({ left: r.left, top: r.top + lift, width: r.width, height: r.height }, window.innerHeight, obstacleAt);
    if (next === lift) return;
    lift = next;
    place();
  };
  let avoidTimer: ReturnType<typeof setTimeout> | undefined;
  const avoidSoon = () => { clearTimeout(avoidTimer); avoidTimer = setTimeout(avoid, 150); };

  // The host goes on the page with the first action, once there is a body to hold it.
  const ensureHost = () => {
    if (host) return true;
    const parent = document.body ?? null;
    if (!parent) return false;
    host = document.createElement("space-dock");
    host.style.cssText = "all: initial; position: fixed; z-index: 2147483000; inset: 0; pointer-events: none;";
    const shadow = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = css;
    shadow.append(style, root);
    parent.append(host);
    return true;
  };

  let expanded = false;
  let collapseTimer: ReturnType<typeof setTimeout> | undefined;
  const setExpanded = (on: boolean) => {
    clearTimeout(collapseTimer);
    on = on && !coarse() && core.secondaryActions().length > 0;
    if (on === expanded) return;
    expanded = on;
    group.classList.toggle("expanded", on);
  };

  const satButtons = new Map<string, HTMLButtonElement>();
  const icons = new WeakMap<Element, string>();
  /** The widget's own static icon, set only when it changed. */
  const setIcon = (b: Element, icon: string) => {
    if (icons.get(b) === icon) return;
    icons.set(b, icon);
    b.innerHTML = icon;
  };
  const redraw = () => {
    const list = core.actions();
    if (!list.length && !host) return;
    if (!ensureHost()) {
      document.addEventListener("DOMContentLoaded", redraw, { once: true });
      return;
    }
    loadPos();
    const lang = pageLang(document);
    root.dataset.theme = pageTheme(document, window);
    root.classList.toggle("coarse", coarse());
    const stepAside = list.some((a) => { try { return a.hidesDock?.() ?? false; } catch { return false; } });
    group.hidden = !list.length || stepAside || !!document.fullscreenElement;
    const primary = list[0];
    if (!primary) return;
    const open = (a: DockAction) => { try { return a.isOpen(); } catch { return false; } };
    const label = (a: DockAction) => { try { return titleOf(a.label(), a.shortcut, lang); } catch { return a.id; } };
    setIcon(fab, primary.icon);
    fab.dataset.action = primary.id;
    fab.setAttribute("aria-label", label(primary));
    fab.title = label(primary);
    fab.setAttribute("aria-expanded", String(open(primary)));
    fab.classList.toggle("open", anyOpen());
    const rest = list.slice(1);
    // A satellite keeps its element while its action stays, so keyboard focus survives a redraw.
    sats.replaceChildren(
      ...rest.map((a) => {
        let b = satButtons.get(a.id);
        if (!b) {
          const id = a.id;
          b = document.createElement("button");
          b.type = "button";
          b.dataset.action = id;
          b.addEventListener("click", () => { setExpanded(false); core.toggle(id); });
          satButtons.set(id, b);
        }
        b.className = `sat${open(a) ? " open" : ""}`;
        setIcon(b, a.icon);
        b.setAttribute("aria-label", label(a));
        b.title = label(a);
        b.setAttribute("aria-expanded", String(open(a)));
        return b;
      }),
    );
    for (const id of [...satButtons.keys()]) if (!rest.some((a) => a.id === id)) satButtons.delete(id);
    if (!rest.length) setExpanded(false);
    place();
    avoidSoon();
  };
  core.subscribe(redraw);

  // Drag: a press that moves more than 4 px moves the button; a press that does not is a click.
  fab.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const p = place();
    drag = { x: e.clientX, y: e.clientY, right: p.right, bottom: p.bottom, moved: false, id: e.pointerId };
    fab.setPointerCapture(e.pointerId);
  });
  fab.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true;
    group.classList.add("dragging");
    setExpanded(false);
    pos = clampPosition({ right: drag.right - dx, bottom: drag.bottom - dy }, size(), window.innerWidth, window.innerHeight);
    place();
    movedOpen();
  });
  // When a press last ended here: its own click, which follows at once, was already answered.
  let releasedAt = -Infinity;
  const clickMain = () => {
    const primary = core.primary();
    if (primary) core.toggle(primary.id);
  };
  fab.addEventListener("pointerup", (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const moved = drag.moved;
    drag = null;
    releasedAt = performance.now();
    group.classList.remove("dragging");
    const app = core.app();
    if (moved) { if (app) write(positionKey(app), JSON.stringify(pos)); }
    else clickMain();
  });
  fab.addEventListener("pointercancel", (e) => { if (drag && e.pointerId === drag.id) { drag = null; group.classList.remove("dragging"); } });
  fab.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); clickMain(); }
  });
  // Firefox makes a click of space when it is let go, whatever its keydown did.
  fab.addEventListener("keyup", (e) => { if (e.key === " ") e.preventDefault(); });
  // A click without a press or a key: a screen reader, voice control, a script.
  fab.addEventListener("click", (e) => {
    if (e.detail === 0 && performance.now() - releasedAt > 500) clickMain();
  });
  // Double-click puts it back in its corner.
  fab.addEventListener("dblclick", () => {
    pos = null;
    const app = core.app();
    if (app) write(positionKey(app), null);
    place();
    movedOpen();
    avoidSoon();
  });

  // Satellites: out on hover with a mouse or pen, or when the keyboard reaches the group.
  group.addEventListener("pointerenter", (e) => { if (e.pointerType !== "touch" && !drag) setExpanded(true); });
  group.addEventListener("pointerleave", (e) => {
    if (e.pointerType === "touch") return;
    clearTimeout(collapseTimer);
    collapseTimer = setTimeout(() => { if (!group.querySelector(":focus-visible")) setExpanded(false); }, 250);
  });
  group.addEventListener("focusin", (e) => {
    const t = e.target as Element | null;
    if (t?.matches?.(":focus-visible")) setExpanded(true);
  });
  group.addEventListener("focusout", (e) => {
    if (!group.contains(e.relatedTarget as Node | null)) setExpanded(false);
  });

  // Quiet while the page scrolls.
  let scrollTimer: ReturnType<typeof setTimeout> | undefined;
  window.addEventListener("scroll", () => {
    if (anyOpen()) return;
    group.classList.add("dim");
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => group.classList.remove("dim"), 600);
    avoidSoon();
  }, { passive: true, capture: true });
  // A control or toast that comes or goes near the corner; the page's own changes only (the dock is in a shadow root).
  const watchPage = new MutationObserver(avoidSoon);
  const watchPageBody = () => { if (document.body) watchPage.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style", "hidden", "open"] }); };
  if (document.body) watchPageBody();
  else document.addEventListener("DOMContentLoaded", watchPageBody, { once: true });

  // Follow the page: theme, language, size, full screen.
  const watch = new MutationObserver(() => redraw());
  watch.observe(document.documentElement, { attributes: true, attributeFilter: ["lang", "data-theme", "class", "data-color-scheme", "data-mode"] });
  const watchBody = () => { if (document.body) watch.observe(document.body, { attributes: true, attributeFilter: ["data-theme", "class"] }); };
  if (document.body) watchBody();
  else document.addEventListener("DOMContentLoaded", watchBody, { once: true });
  window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener?.("change", redraw);
  window.addEventListener("resize", () => { if (host) { place(); movedOpen(); avoidSoon(); } });
  document.addEventListener("fullscreenchange", redraw);

  core.attach({
    anchor: () => {
      if (!host || group.hidden) return null;
      return { ...spot(), size: size() };
    },
    focus: () => { if (host && !group.hidden) fab.focus(); },
  });
}
