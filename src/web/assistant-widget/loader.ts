import type { Dock } from "../dock/core.ts";
import { spaceDock } from "../dock/dock.ts";
import { pageLang } from "../dock/page.ts";
import { type AssistantImpl, type AssistantState, createQueue, type SpaceAssistantApi } from "./queue.ts";
import { type AssistantConfig, parseConfig } from "./rules.ts";

/**
 * The assistant's loader, `/_space/assistant.js` (docs/assistant.md#the-widget): the one line an
 * app page adds. It puts `window.SpaceAssistant` on the page at once (calls made early are kept),
 * asks `/_space/assistant/config` whether this app has an assistant (off: nothing more happens),
 * and, for the launcher placement, registers the `assistant` action with the page's shared
 * floating button (src/web/dock/, priority 100: the main button, Fix this its satellite) and
 * Cmd/Ctrl+J. Everything heavy (`/_space/assistant/main.js`) is fetched on the first open or mount.
 * Never in a frame, never twice.
 */

/** What main.js finds on the page: the loader's state and the way to take over. */
export type LoaderHandoff = {
  v: number;
  config: AssistantConfig;
  state: AssistantState;
  attach: (impl: AssistantImpl) => void;
  /** The page's dock while the assistant is a dock action, else null (inline, or never registered). */
  dock: () => Dock | null;
};

const SCRIPT_ORIGIN = (() => {
  try {
    const src = (document.currentScript as HTMLScriptElement | null)?.src;
    return src ? new URL(src).origin : location.origin;
  } catch {
    return location.origin;
  }
})();

// A sparkle in a speech bubble: the widget's own static icon.
const ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11.5a7.5 7.5 0 0 1-11 6.6L4 19.5l1.4-4.3A7.5 7.5 0 1 1 20 11.5Z"/><path d="M12.5 7.8l.9 2.3 2.3.9-2.3.9-.9 2.3-.9-2.3-2.3-.9 2.3-.9Z"/></svg>';

const isMac = () => /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

function noop(): SpaceAssistantApi {
  const nothing = () => {};
  return { version: 1, configure: nothing, mount: nothing, open: nothing, close: nothing, setScope: nothing, refreshContext: nothing, offerSelection: nothing };
}

function start(): void {
  const w = window as Window & { __spaceAssistant?: boolean; SpaceAssistant?: SpaceAssistantApi; __spaceAssistantLoader?: LoaderHandoff };
  if (w.__spaceAssistant) return;
  w.__spaceAssistant = true;
  // In a frame there is no assistant; the page's calls still find the object.
  if (window.top !== window) {
    w.SpaceAssistant = noop();
    return;
  }

  let dock: Dock | null = null;
  let unregister: (() => void) | null = null;
  const queue = createQueue({
    load() {
      const s = document.createElement("script");
      s.src = `${SCRIPT_ORIGIN}/_space/assistant/main.js`;
      s.async = true;
      (document.head ?? document.documentElement).append(s);
    },
    inlineMounted() {
      // Mounted in the page: the drawer's action leaves the dock (Fix this stays the button).
      unregister?.();
      unregister = null;
      dock = null;
    },
    openChanged: () => dock?.update(),
  });

  // Through the dock when docked, so opening the assistant closes Fix this (one panel at a time).
  const api: SpaceAssistantApi = {
    ...queue.api,
    open: () => (dock ? dock.open("assistant") : queue.api.open()),
    close: () => (dock ? dock.close("assistant") : queue.api.close()),
  };
  w.SpaceAssistant = api;

  fetch("/_space/assistant/config", { credentials: "same-origin", headers: { accept: "application/json" } })
    .then((r) => (r.ok ? r.json() : null))
    .then((raw: unknown) => {
      const config = parseConfig(raw);
      if (!config) return queue.ready(false);
      w.__spaceAssistantLoader = { v: 1, config, state: queue.state, attach: queue.attach, dock: () => dock };
      if (config.placement === "launcher" && !queue.state.inline()) {
        dock = spaceDock();
        unregister = dock.register({
          id: "assistant",
          icon: ICON,
          // The loader's one word, kept here so it does not carry the drawer's dictionary.
          label: () => (pageLang(document) === "zh" ? "助手" : "Assistant"),
          shortcut: isMac() ? "⌘J" : "Ctrl+J",
          priority: 100,
          open: () => queue.api.open(),
          close: () => queue.api.close(),
          isOpen: () => queue.state.isOpen(),
        }, { app: config.app.name });
      }
      queue.ready(true);
      document.addEventListener("keydown", (e) => {
        if (e.code !== "KeyJ" || e.altKey || e.shiftKey || !(isMac() ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) || e.isComposing) return;
        if (!dock && !queue.state.inline()) return;
        e.preventDefault();
        if (dock) dock.toggle("assistant");
        else queue.api.open();
      }, true);
    })
    .catch(() => queue.ready(false));
}

start();
