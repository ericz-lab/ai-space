/**
 * The shared floating button's rules, without the DOM (docs/feedback.md#one-button-for-every-widget).
 *
 * App pages may load more than one widget that wants a floating button (Fix this today, the app's
 * assistant later). They share one: each widget registers an action with the dock, and the dock
 * draws a single button for all of them. Every widget's bundle carries this module, so the first
 * script to run creates the dock and puts it on `window.__spaceDock`; a later one finds it there
 * and only registers. The global carries a version: a script that finds a dock it does not speak
 * makes a private dock of its own and draws its own button, never nothing.
 */

/** The version of the contract on `window.__spaceDock`. Raise it on any change a dock built by an older bundle could not serve. */
export const DOCK_VERSION = 1;

/** Ids the platform's widgets register; another id works too. */
export type DockActionId = "assistant" | "fix" | (string & {});

/** One widget's entry in the dock. */
export type DockAction = {
  /** "assistant" (primary) or "fix" (secondary). Registering an id again replaces the earlier one. */
  id: DockActionId;
  /** An inline SVG drawn on the button (static markup of the widget's own, never page data). */
  icon: string;
  /** The action's name in the page's language, read on every redraw. */
  label: () => string;
  /** The widget's own key, shown after the name (`Alt+Shift+F`); the widget listens for it itself. */
  shortcut?: string;
  /** The highest priority is the primary action: the main button is that action. */
  priority: number;
  open: () => void;
  /** Closes the widget's panel. The dock calls it when another action opens: one panel at a time. */
  close: () => void;
  isOpen: () => boolean;
  /** True while the action is out of the dock ("Hide on this page"); absent is false. */
  hidden?: () => boolean;
  /** True while the whole dock steps aside (picking an element on the page); absent is false. */
  hidesDock?: () => boolean;
  /** Called while the button is dragged with this action's panel open, to move the panel along. */
  moved?: () => void;
};

/** Where the button sits, in px from the viewport's right and bottom edges, and its size. */
export type DockAnchor = { right: number; bottom: number; size: number };

/** What `window.__spaceDock` holds. */
export type Dock = {
  v: number;
  /** Adds (or replaces) an action and redraws; returns its removal. `app` names the app the position is kept for; the first one given wins. */
  register: (action: DockAction, opts?: { app?: string }) => () => void;
  /** The actions shown now (registered, not hidden), primary first. */
  actions: () => DockAction[];
  primary: () => DockAction | null;
  /** The shown actions other than the primary, for the primary widget to draw in its own header (on touch there is no hover). */
  secondaryActions: () => DockAction[];
  /** Opens an action and closes every other open one. */
  open: (id: DockActionId) => void;
  close: (id: DockActionId) => void;
  toggle: (id: DockActionId) => void;
  /** Redraws the button: call it after an action's label, open state or hidden state changed. */
  update: () => void;
  /** Where the button is drawn, null when it is not on the page. */
  anchor: () => DockAnchor | null;
  /** Gives the main button the keyboard focus (after a panel closes by its own close button or Esc). */
  focus: () => void;
  /** The app the button's position is kept for (`space-feedback.pos.<app>`), null until one registers. */
  app: () => string | null;
  /** Runs after every change; returns its removal. The button's drawing listens here. */
  subscribe: (fn: () => void) => () => void;
};

/** What the drawing gives back to the core: its anchor and its focus. */
export type DockView = { anchor: () => DockAnchor | null; focus: () => void };

/** The shown actions, highest priority first; on equal priority the earlier registered first. */
export function orderActions(list: DockAction[]): DockAction[] {
  return list
    .map((a, i) => ({ a, i }))
    .filter(({ a }) => !safe(() => a.hidden?.() ?? false, false))
    .sort((x, y) => y.a.priority - x.a.priority || x.i - y.i)
    .map(({ a }) => a);
}

/** A button's tooltip and accessible name: the name with its key, in the page's language. */
export function titleOf(label: string, shortcut: string | undefined, lang: "en" | "zh"): string {
  if (!shortcut) return label;
  return lang === "zh" ? `${label}（${shortcut}）` : `${label} (${shortcut})`;
}

/** A widget's callback never takes the dock down with it. */
function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/** A dock without its drawing: registration, the primary action, one panel open at a time. */
export function createDockCore(): Dock & { attach: (view: DockView) => void } {
  const registered: DockAction[] = [];
  const listeners = new Set<() => void>();
  let app: string | null = null;
  let view: DockView | null = null;
  const emit = () => {
    for (const fn of [...listeners]) safe(fn, undefined);
  };
  const find = (id: DockActionId) => registered.find((a) => a.id === id);
  const isOpen = (a: DockAction) => safe(() => a.isOpen(), false);

  const dock: Dock & { attach: (view: DockView) => void } = {
    v: DOCK_VERSION,
    register(action, opts) {
      if (!app && opts?.app) app = opts.app;
      const at = registered.findIndex((a) => a.id === action.id);
      if (at >= 0) registered[at] = action;
      else registered.push(action);
      emit();
      return () => {
        const i = registered.indexOf(action);
        if (i < 0) return;
        registered.splice(i, 1);
        emit();
      };
    },
    actions: () => orderActions(registered),
    primary: () => orderActions(registered)[0] ?? null,
    secondaryActions: () => orderActions(registered).slice(1),
    open(id) {
      const target = find(id);
      if (!target) return;
      for (const a of registered) if (a !== target && isOpen(a)) safe(() => a.close(), undefined);
      if (!isOpen(target)) safe(() => target.open(), undefined);
      emit();
    },
    close(id) {
      const target = find(id);
      if (target && isOpen(target)) safe(() => target.close(), undefined);
      emit();
    },
    toggle(id) {
      const target = find(id);
      if (!target) return;
      if (isOpen(target)) dock.close(id);
      else dock.open(id);
    },
    update: emit,
    anchor: () => view?.anchor() ?? null,
    focus: () => view?.focus(),
    app: () => app,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    attach(v) {
      view = v;
    },
  };
  return dock;
}

/** Whether a value left on the global is a dock this bundle can register with. */
export function isCompatibleDock(value: unknown): value is Dock {
  if (!value || typeof value !== "object") return false;
  const d = value as Partial<Dock>;
  return d.v === DOCK_VERSION && typeof d.register === "function" && typeof d.secondaryActions === "function" && typeof d.open === "function";
}

/**
 * The dock this bundle registers with: the page's shared one when it speaks this version, else a
 * new one. A new one goes on the global only when the global is free, so a dock of another version
 * keeps serving the scripts that made it while this bundle draws a button of its own.
 */
export function resolveDock(win: { __spaceDock?: unknown }, make: () => Dock): { dock: Dock; shared: boolean } {
  const found = win.__spaceDock;
  if (isCompatibleDock(found)) return { dock: found, shared: true };
  const dock = make();
  if (found === undefined || found === null) {
    win.__spaceDock = dock;
    return { dock, shared: true };
  }
  return { dock, shared: false };
}
