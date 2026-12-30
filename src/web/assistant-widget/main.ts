import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { pageLang, pageTheme } from "../dock/page.ts";
import { Assistant, type Bus, type BusEvent } from "./App.tsx";
import type { LoaderHandoff } from "./loader.ts";
import css from "./widget.css";

/**
 * The assistant's heavy script, `/_space/assistant/main.js` (docs/assistant.md#the-widget), fetched
 * by the loader on the first open or mount. It takes over from the loader's queue: the drawer on the
 * right (a full-height sheet on a phone) or the same assistant inside the page's element, each in a
 * closed shadow root whose colours and language follow the page.
 */

function start(): void {
  const w = window as Window & { __spaceAssistantLoader?: LoaderHandoff; __spaceAssistantMain?: boolean };
  const loader = w.__spaceAssistantLoader;
  if (!loader || loader.v !== 1 || w.__spaceAssistantMain) return;
  w.__spaceAssistantMain = true;

  const listeners = new Set<(ev: BusEvent) => void>();
  /** The last selection offered while the assistant was never drawn: the first listener gets it. */
  let offered: BusEvent | undefined;
  const bus: Bus = {
    on: (fn) => {
      listeners.add(fn);
      const early = offered;
      offered = undefined;
      if (early) fn(early);
      return () => listeners.delete(fn);
    },
  };
  const emit = (ev: BusEvent) => {
    if (!listeners.size && ev.type === "selection") offered = ev;
    for (const fn of [...listeners]) fn(ev);
  };

  let open = false;
  let mode: "drawer" | "inline" = "drawer";
  let host: HTMLElement | null = null;
  let root: Root | null = null;
  let frame: HTMLDivElement | null = null;
  /** Where the keyboard was before the drawer opened, to go back there. */
  let before: Element | null = null;

  const makeHost = (parent: Element, inline: boolean) => {
    host?.remove();
    root?.unmount();
    host = document.createElement("space-assistant");
    host.style.cssText = inline ? "all: initial; display: block; width: 100%; height: 100%;" : "all: initial; position: fixed; z-index: 2147483001; inset: 0; pointer-events: none;";
    const shadow = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = `${css}\n${__SPACE_PANEL_CSS__}`;
    frame = document.createElement("div");
    frame.className = `root ${inline ? "inline-root" : "drawer-root"}`;
    shadow.append(style, frame);
    parent.append(host);
    root = createRoot(frame);
  };

  const close = (byOwnControl: boolean) => {
    if (!open) return;
    open = false;
    loader.state.setOpen(false);
    draw();
    if (!byOwnControl) return;
    // Back to where the person was: the floating button when it opened the drawer.
    const dock = loader.dock();
    const back = before;
    before = null;
    if (back && back.localName === "space-dock") dock?.focus();
    else if (back instanceof HTMLElement && back !== document.body && back.isConnected) back.focus();
    else dock?.focus();
  };

  const draw = () => {
    if (!root || !frame) return;
    frame.dataset.theme = pageTheme(document, window);
    frame.classList.toggle("open", open);
    root.render(
      createElement(Assistant, {
        config: loader.config,
        state: loader.state,
        mode,
        open: mode === "inline" || open,
        lang: pageLang(document),
        dock: loader.dock,
        bus,
        onClose: () => close(true),
      }),
    );
  };

  // Follow the page: theme and language.
  const watch = new MutationObserver(() => draw());
  watch.observe(document.documentElement, { attributes: true, attributeFilter: ["lang", "data-theme", "class", "data-color-scheme", "data-mode"] });
  if (document.body) watch.observe(document.body, { attributes: true, attributeFilter: ["data-theme", "class"] });
  window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener?.("change", draw);

  loader.attach({
    open() {
      if (mode === "inline") { emit({ type: "focus" }); return; }
      if (!host) makeHost(document.body ?? document.documentElement, false);
      if (!open) before = document.activeElement;
      open = true;
      loader.state.setOpen(true);
      draw();
    },
    close: () => close(false),
    mount(el) {
      mode = "inline";
      open = false;
      loader.state.setOpen(false);
      makeHost(el, true);
      draw();
    },
    pageChanged: () => emit({ type: "page" }),
    offerSelection: (text) => emit({ type: "selection", text }),
    configured: () => emit({ type: "configured" }),
  });
  // The loader's queue may have opened it already; with nothing asked, the drawer waits for its first open.
  if (!host && mode === "drawer" && loader.state.isOpen()) {
    makeHost(document.body ?? document.documentElement, false);
    open = true;
    draw();
  }
}

start();
