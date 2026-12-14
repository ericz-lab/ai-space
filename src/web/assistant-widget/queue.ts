/**
 * `window.SpaceAssistant` (docs/assistant.md#the-widget): there as soon as the loader runs, before
 * the Space has said whether this app has an assistant and before the heavy script is fetched. A
 * call made early is kept and replayed, in order, once the widget is there; `configure` and
 * `setScope` are state, kept and read when needed. When the Space says the widget is off, every
 * call does nothing. Tested in queue.test.ts.
 */

/** What the app hands the assistant (docs/assistant.md#the-widget). */
export type ContextFn = (args: { scope: string | null; signal: AbortSignal }) => unknown;
export type ReplyAction = { label: string; run: (reply: { text: string; sessionId: string | null }) => void };
export type AssistantSetup = { context?: ContextFn; actions?: ReplyAction[] };

/** The public API on `window.SpaceAssistant`. */
export type SpaceAssistantApi = {
  version: number;
  configure: (setup: AssistantSetup) => void;
  mount: (el: Element) => void;
  open: () => void;
  close: () => void;
  setScope: (scope: string | null) => void;
  refreshContext: () => void;
  offerSelection: (text: string) => void;
};

/** What the drawer (main.js) implements; the loader forwards to it once it is there. */
export type AssistantImpl = {
  open: () => void;
  close: () => void;
  mount: (el: Element) => void;
  /** The page shows something else: `setScope` (with the new scope) or `refreshContext`. */
  pageChanged: () => void;
  offerSelection: (text: string) => void;
  /** `configure` was called again: the actions may have changed. */
  configured: () => void;
};

type Op = { kind: "open" } | { kind: "close" } | { kind: "mount"; el: Element } | { kind: "page" } | { kind: "selection"; text: string };

export type AssistantState = {
  setup: () => AssistantSetup;
  scope: () => string | null;
  /** Whether a panel is open or asked to open, for the dock's button. */
  isOpen: () => boolean;
  setOpen: (open: boolean) => void;
  /** Where the app asked to mount the inline assistant, if it did. */
  inline: () => Element | null;
};

export type Queue = {
  api: SpaceAssistantApi;
  state: AssistantState;
  /** The Space answered: on (with whether the heavy script is to be fetched now) or off. */
  ready: (enabled: boolean) => void;
  /** The heavy script is there: replays what was asked so far, then forwards. */
  attach: (impl: AssistantImpl) => void;
};

export const API_VERSION = 1;

/**
 * The queue. `load` is called once, when the heavy script is first needed (an open, a mount) and the
 * Space said the widget is on; `inlineMounted` when the app mounts the inline assistant (the dock
 * action then goes); `openChanged` after the open state changed (the dock redraws).
 */
export function createQueue(hooks: { load: () => void; inlineMounted?: (el: Element) => void; openChanged?: () => void }): Queue {
  let enabled: boolean | null = null;
  let impl: AssistantImpl | null = null;
  let wantLoad = false;
  let loading = false;
  let open = false;
  let inlineEl: Element | null = null;
  let setup: AssistantSetup = {};
  let scope: string | null = null;
  const ops: Op[] = [];

  const load = () => {
    wantLoad = true;
    if (enabled !== true || loading || impl) return;
    loading = true;
    hooks.load();
  };
  const run = (op: Op) => {
    if (enabled === false) return;
    if (!impl) {
      if (op.kind === "open") { open = true; hooks.openChanged?.(); }
      if (op.kind === "close") {
        // A close before the drawer is there cancels the open that waits for it.
        open = false;
        hooks.openChanged?.();
        for (let i = ops.length - 1; i >= 0; i--) if (ops[i]!.kind === "open") ops.splice(i, 1);
        return;
      }
      ops.push(op);
      if (op.kind === "open" || op.kind === "mount") load();
      return;
    }
    if (op.kind === "open") impl.open();
    else if (op.kind === "close") impl.close();
    else if (op.kind === "mount") impl.mount(op.el);
    else if (op.kind === "page") impl.pageChanged();
    else impl.offerSelection(op.text);
  };

  const api: SpaceAssistantApi = {
    version: API_VERSION,
    configure(next) {
      if (!next || typeof next !== "object") return;
      setup = {
        ...setup,
        ...(typeof next.context === "function" ? { context: next.context } : {}),
        ...(Array.isArray(next.actions) ? { actions: next.actions.filter((a) => a && typeof a.label === "string" && typeof a.run === "function") } : {}),
      };
      impl?.configured();
    },
    mount(el) {
      if (!el || typeof (el as Element).appendChild !== "function") return;
      inlineEl = el;
      if (enabled !== false) hooks.inlineMounted?.(el);
      run({ kind: "mount", el });
    },
    open: () => run({ kind: "open" }),
    close: () => run({ kind: "close" }),
    setScope(next) {
      const s = next === null || next === undefined ? null : String(next);
      if (s === scope) return;
      scope = s;
      run({ kind: "page" });
    },
    refreshContext: () => run({ kind: "page" }),
    offerSelection: (text) => { if (typeof text === "string" && text.trim()) run({ kind: "selection", text }); },
  };

  return {
    api,
    state: {
      setup: () => setup,
      scope: () => scope,
      isOpen: () => open,
      setOpen: (v) => { if (v !== open) { open = v; hooks.openChanged?.(); } },
      inline: () => inlineEl,
    },
    ready(on) {
      enabled = on;
      if (!on) { ops.length = 0; if (open) { open = false; hooks.openChanged?.(); } return; }
      if (wantLoad) { wantLoad = false; load(); }
    },
    attach(next) {
      impl = next;
      loading = false;
      // Page changes before the drawer was there are one: the drawer reads the page when it starts.
      const pending = ops.splice(0).filter((op, i, all) => op.kind !== "page" || all.findIndex((o) => o.kind === "page") === i);
      for (const op of pending) run(op);
    },
  };
}
