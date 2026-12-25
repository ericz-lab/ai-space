/**
 * The panel's one window shell (docs/design-guidelines.md, "Windows"). Every floating window
 * (Settings, Chat, Orders, Inbox, Store, Shortcuts, Tasks, Terminal, Remote Desktop) renders a
 * `Window` as its root, and every small question a `Dialog`, so they share one size scale, one
 * material, one head with the close button in the same corner, and the same keys:
 *
 * - Escape: one listener for all of them, on the top layer only (dialogs above windows, the newest
 *   first). A dialog cancels; a window steps back inside itself (`onEscape`), then closes. A window
 *   shown as a page (a tab of its own) never closes on Escape. Ignored while an input method
 *   composes and when something inside took the key already (`defaultPrevented`).
 * - Scrim: a click that started on it closes, unless `guard()` says the window holds something.
 * - Focus: on open, `initialFocus` or the surface; Tab cycles inside; on close it goes back to
 *   what had it before.
 * - Motion: today's fade and rise to enter, a 140 ms fade and sink to leave (none under reduced
 *   motion), then the window hides (`keepMounted`) or its children unmount.
 *
 * The pure rules are in window-rules.ts.
 */
import { type ElementType, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Glyph } from "./Glyph.tsx";
import { useLang } from "./i18n.ts";
import { reducedMotion } from "./motion.ts";
import { usePage } from "./page-context.ts";
import { EXIT_MS, type Layer, type WindowSize, acceptsEscape, cycleTarget, escapeOutcome, scrimCloses, topLayer } from "./window-rules.ts";

// ------------------------------------------------------------------ the stack of open layers

type Entry = Layer & {
  surface: () => HTMLElement | null;
  /** A page takes part in Escape (its own steps back) but traps no focus. */
  page: boolean;
  escape: (e: KeyboardEvent) => void;
};
const layers: Entry[] = [];
let order = 0;
let listening = false;
/** Who had the focus when a window or dialog opened, by its overlay. */
const openers = new WeakMap<Element, HTMLElement | null>();

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), iframe, [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';
const focusables = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.getClientRects().length > 0 && !el.closest("[inert]") && getComputedStyle(el).visibility !== "hidden");

function onKey(e: KeyboardEvent) {
  const top = topLayer(layers);
  if (!top) return;
  if (e.key === "Tab") {
    if (top.page || e.defaultPrevented) return;
    const surface = top.surface();
    if (!surface) return;
    const list = focusables(surface);
    const at = list.indexOf(document.activeElement as HTMLElement);
    const next = cycleTarget(list.length, surface.contains(document.activeElement) ? at : -1, e.shiftKey);
    if (next === null) return;
    e.preventDefault();
    (next < 0 ? surface : list[next]!).focus();
    return;
  }
  if (acceptsEscape(e)) top.escape(e);
}

function push(entry: Omit<Entry, "order">): () => void {
  const e: Entry = { ...entry, order: ++order };
  layers.push(e);
  if (!listening && typeof document !== "undefined") {
    document.addEventListener("keydown", onKey);
    listening = true;
  }
  return () => {
    const i = layers.indexOf(e);
    if (i >= 0) layers.splice(i, 1);
  };
}

/**
 * The element that had the focus as `overlay` opened. When it sits in a window that is closing at
 * the same moment (one window opening another), that window's own opener is the one to go back to.
 */
function rememberOpener(overlay: Element, active: Element | null) {
  let opener = active instanceof HTMLElement && active !== document.body ? active : null;
  const host = opener?.closest(".overlay");
  if (host && host !== overlay && (host.classList.contains("closing") || host.classList.contains("off"))) opener = openers.get(host) ?? null;
  openers.set(overlay, opener);
}

/**
 * Back to the opener, when the focus is still in the closing layer (or nowhere): never away from
 * where something else put it. After the commit: React puts the focus back where it was before a
 * commit that moved it during its mutations, which is when an effect's cleanup runs.
 */
const restoreFocus = (overlay: Element) => queueMicrotask(() => restoreNow(overlay));
function restoreNow(overlay: Element) {
  const opener = openers.get(overlay);
  openers.delete(overlay);
  const now = document.activeElement;
  if (!(now === null || now === document.body || overlay.contains(now))) return;
  if (opener?.isConnected) return opener.focus({ preventScroll: true });
  // No opener to go back to (a click on a button does not focus it in Safari or Chrome on a Mac):
  // the window still open under the closed layer takes the focus, so its keys keep working.
  topLayer(layers)?.surface()?.focus({ preventScroll: true });
}

const isTouch = () => typeof matchMedia === "function" && matchMedia("(hover: none)").matches;

/** Whether `open` was true a moment ago: keeps something mounted for the window's exit. */
export function useLinger(open: boolean, ms = EXIT_MS + 20): boolean {
  const [shown, setShown] = useState(open);
  useEffect(() => {
    if (open) return setShown(true);
    const id = setTimeout(() => setShown(false), reducedMotion() ? 0 : ms);
    return () => clearTimeout(id);
  }, [open]);
  return open || shown;
}

/** A ref for `initialFocus` only where a keyboard is likely: a touch screen would raise its keyboard. */
export const keyboardOnly = <T extends HTMLElement>(ref: RefObject<T | null>) => (isTouch() ? undefined : ref);

// ------------------------------------------------------------------ the icon button

export type IconName = "close" | "back" | "forward" | "plus" | "minus" | "history" | "popout" | "compose" | "stop" | "rail" | "refresh" | "fork" | "side" | "sliders" | "folderAdd" | "split";

/**
 * The one icon button of window heads (close, back, the head's icon actions): 28 px (44 px to a
 * finger), a line glyph, its name as both `aria-label` and `title`. `href` makes it a link.
 */
export function IconButton({ icon, label, onClick, href, pressed, disabled, className, buttonRef }: {
  icon: IconName;
  label: string;
  onClick?: (e: React.MouseEvent<HTMLElement>) => void;
  href?: string;
  pressed?: boolean;
  disabled?: boolean;
  className?: string;
  buttonRef?: RefObject<HTMLButtonElement | null>;
}) {
  const cls = `icon-btn${className ? ` ${className}` : ""}`;
  const glyph = <Glyph name={icon} size={16} weight={1.75} />;
  if (href)
    return (
      <a className={cls} href={href} target="_blank" rel="noopener noreferrer" title={label} aria-label={label} onClick={onClick}>
        {glyph}
      </a>
    );
  return (
    <button ref={buttonRef} type="button" className={cls} title={label} aria-label={label} aria-pressed={pressed} disabled={disabled} onClick={onClick}>
      {glyph}
    </button>
  );
}

// ------------------------------------------------------------------ the window

export type WindowProps = {
  open: boolean;
  onClose: () => void;
  /** The window's name: the head's title, and the dialog's accessible name. */
  title: string;
  subtitle?: ReactNode;
  /** Something before the title (an app's icon). */
  icon?: ReactNode;
  size: WindowSize;
  /** Shows the back button at the head's left. */
  onBack?: () => void;
  backLabel?: string;
  /** What a framed page puts in the shell's bar, between the title and the actions (shell/AppBar.tsx). */
  bar?: ReactNode;
  /** The head's right side, before the close button. */
  actions?: ReactNode;
  /** A step back inside the window on Escape; true when it took one (or the key belongs to what is inside). */
  onEscape?: () => boolean;
  /** True while a click on the scrim must not close: unsaved input, a live session, work under way. */
  guard?: () => boolean;
  /** What takes the focus on open; the surface when not given (or not shown). */
  initialFocus?: RefObject<HTMLElement | null> | undefined;
  /** Children stay mounted while closed (the window is hidden), so they keep their state. */
  keepMounted?: boolean;
  /** "none": the window draws its own column heads; the close button still stands at its top right. */
  head?: "none";
  /** The content has a bar of its own: in a host's tab, which shows the name and a close button, the window draws neither. */
  bareInTab?: boolean;
  className?: string;
  /** The surface's element; "aside" for the chat. */
  as?: "div" | "aside" | "section";
  surfaceRef?: RefObject<HTMLDivElement | null>;
  children?: ReactNode;
};

export function Window(p: WindowProps) {
  const { t } = useLang();
  const info = usePage();
  const page = info.page != null;
  // Only a host's page has a query here (page-context.ts); a browser's tab keeps the head and its way back to the launcher.
  const bare = !!p.bareInTab && info.search !== undefined;
  const titleId = useId();
  const overlayRef = useRef<HTMLDivElement>(null);
  const ownSurface = useRef<HTMLDivElement>(null);
  const surfaceRef = p.surfaceRef ?? ownSurface;
  const props = useRef(p);
  props.current = p;
  // Shown, or still leaving: the overlay is drawn while either holds.
  const [present, setPresent] = useState(p.open);
  const closing = !p.open && present;
  const shown = p.open || present;

  // Who had the focus as the window opened, read in the render that opens it: a child's autoFocus
  // moves it before any effect runs.
  const wasOpen = useRef(false);
  const opener = useRef<Element | null>(null);
  if (p.open && !wasOpen.current && typeof document !== "undefined") opener.current = document.activeElement;
  wasOpen.current = p.open;

  useEffect(() => {
    if (p.open) return setPresent(true);
    if (!present) return;
    const id = setTimeout(() => setPresent(false), page || reducedMotion() ? 0 : EXIT_MS);
    return () => clearTimeout(id);
  }, [p.open]);

  useLayoutEffect(() => {
    const overlay = overlayRef.current;
    const surface = surfaceRef.current;
    if (!p.open || !overlay || !surface) return;
    rememberOpener(overlay, opener.current);
    if (!surface.contains(document.activeElement)) {
      const want = p.initialFocus?.current;
      (want && want.getClientRects().length > 0 ? want : surface).focus({ preventScroll: true });
    }
    const pop = push({
      kind: "window",
      page,
      surface: () => surfaceRef.current,
      escape: (e) => {
        const cur = props.current;
        const out = escapeOutcome({ kind: "window", page }, !!cur.onEscape?.());
        if (out === "none") return;
        e.preventDefault();
        if (out === "close") cur.onClose();
      },
    });
    return () => {
      pop();
      if (!page) restoreFocus(overlay);
    };
  }, [p.open, page]);

  const pressedOnScrim = useRef(false);
  if (!shown && !p.keepMounted) return null;

  const Surface = (p.as ?? "div") as ElementType;
  if (info.embedded) {
    // A region of the shell: its content and head, nothing that floats. `overlayRef` stays empty, so no focus is taken.
    if (!shown && !p.keepMounted) return null;
    return (
      <Surface
        ref={surfaceRef}
        className={`${p.className ? `${p.className} ` : ""}win win-embedded`}
        role="region"
        {...(p.head === "none" ? { "aria-label": p.title } : { "aria-labelledby": titleId })}
        tabIndex={-1}
        style={shown ? undefined : { display: "none" }}
        onKeyDown={(e: ReactKeyboardEvent<HTMLElement>) => {
          // A dialog drawn over the page bubbles through React only: its Escape is its own.
          if (e.key === "Escape" && !e.defaultPrevented && e.currentTarget.contains(e.target as Node) && p.onEscape?.()) e.preventDefault();
        }}
      >
        {p.head === "none" ? null : (
          <div className="win-head">
            {p.onBack && <IconButton icon="back" label={p.backLabel ?? t("common.back")} className="win-back" onClick={() => p.onBack?.()} />}
            {info.icon}
            <div className="win-heading">
              <h2 className="win-title" id={titleId} title={p.title}>
                {p.title}
              </h2>
              {p.subtitle ? <span className="win-sub">{p.subtitle}</span> : null}
            </div>
            {p.bar}
            {p.actions && <div className="win-actions">{p.actions}</div>}
          </div>
        )}
        {p.children}
      </Surface>
    );
  }
  const close = <IconButton icon="close" label={t("common.close")} className={p.head === "none" ? "win-close win-x" : "win-close"} onClick={() => p.onClose()} />;
  return (
    <div
      ref={overlayRef}
      className={`overlay${shown ? "" : " off"}${closing ? " closing" : ""}`}
      onPointerDown={(e) => (pressedOnScrim.current = e.target === e.currentTarget)}
      onClick={(e) => {
        if (e.target !== e.currentTarget) return;
        if (scrimCloses({ pressedOnScrim: pressedOnScrim.current, page, guarded: !!props.current.guard?.() })) props.current.onClose();
      }}
    >
      <Surface
        ref={surfaceRef}
        className={`${p.className ? `${p.className} ` : ""}win win-${p.size}`}
        role="dialog"
        aria-modal={page ? undefined : "true"}
        {...(bare || p.head === "none" ? { "aria-label": p.title } : { "aria-labelledby": titleId })}
        tabIndex={-1}
      >
        {bare ? null : p.head === "none" ? (
          close
        ) : (
          <div className="win-head">
            {p.onBack && <IconButton icon="back" label={p.backLabel ?? t("common.back")} className="win-back" onClick={() => p.onBack?.()} />}
            {p.icon}
            <div className="win-heading">
              <h2 className="win-title" id={titleId} title={p.title}>
                {p.title}
              </h2>
              {p.subtitle ? <span className="win-sub">{p.subtitle}</span> : null}
            </div>
            {p.actions && <div className="win-actions">{p.actions}</div>}
            {close}
          </div>
        )}
        {shown || p.keepMounted ? p.children : null}
      </Surface>
    </div>
  );
}

// ------------------------------------------------------------------ the dialog

export type DialogProps = {
  title: ReactNode;
  /** The accessible name when the title is not plain text. */
  label?: string;
  subtitle?: ReactNode;
  /** "confirm" (an alertdialog: a yes or no) or "form" (fields). */
  kind?: "confirm" | "form";
  /** Escape and the scrim cancel through it; none: the dialog cannot be dismissed (the sign-in card). */
  onCancel?: () => void;
  /** Work under way: nothing dismisses the dialog. */
  busy?: boolean;
  /** Typed input the dialog holds: a click on the scrim does not cancel (Escape still does). */
  holding?: boolean;
  className?: string;
  /** The surface's element: "form" for the sign-in card. */
  as?: "div" | "form";
  onSubmit?: (e: React.FormEvent<HTMLFormElement>) => void;
  children?: ReactNode;
};

/**
 * A small question over the page or over a window: centred, 440 px at most, opaque enough to read,
 * no blur of its own (it may sit on a window's), a plain scrim. Focus goes to the first field, or to
 * the Cancel button (`data-cancel`) of a confirm; it comes back on close. Mounted while asked.
 */
export function Dialog(p: DialogProps) {
  const id = useId();
  const overlayRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLElement>(null);
  const props = useRef(p);
  props.current = p;
  const pressedOnScrim = useRef(false);
  const opener = useRef<Element | null>(null);
  if (opener.current === null && typeof document !== "undefined") opener.current = document.activeElement ?? document.body;

  useLayoutEffect(() => {
    const overlay = overlayRef.current;
    const surface = surfaceRef.current;
    if (!overlay || !surface) return;
    rememberOpener(overlay, opener.current);
    if (!surface.contains(document.activeElement)) {
      const field = surface.querySelector<HTMLElement>("input:not([disabled]):not([type=hidden]):not([type=checkbox]), textarea:not([disabled]), select:not([disabled])");
      const cancel = surface.querySelector<HTMLElement>("[data-cancel]");
      (field ?? cancel ?? surface).focus({ preventScroll: true });
    }
    const pop = push({
      kind: "dialog",
      page: false,
      surface: () => surfaceRef.current,
      escape: (e) => {
        const cur = props.current;
        // The window under it never sees this Escape, whatever the dialog does with it.
        e.preventDefault();
        if (escapeOutcome({ kind: "dialog", cancellable: !!cur.onCancel && !cur.busy }, false) === "cancel") cur.onCancel?.();
      },
    });
    return () => {
      pop();
      restoreFocus(overlay);
    };
  }, []);

  const Surface = (p.as ?? "div") as ElementType;
  const body = (
    <div
      ref={overlayRef}
      className="overlay win-dialog-scrim"
      onPointerDown={(e) => (pressedOnScrim.current = e.target === e.currentTarget)}
      onClick={(e) => {
        if (e.target !== e.currentTarget) return;
        const cur = props.current;
        if (cur.onCancel && scrimCloses({ pressedOnScrim: pressedOnScrim.current, page: false, guarded: !!cur.busy || !!cur.holding })) cur.onCancel();
      }}
    >
      <Surface
        ref={surfaceRef}
        className={`win-dialog${p.className ? ` ${p.className}` : ""}`}
        role={p.kind === "confirm" ? "alertdialog" : "dialog"}
        aria-modal="true"
        {...(p.label ? { "aria-label": p.label } : { "aria-labelledby": id })}
        tabIndex={-1}
        onSubmit={p.onSubmit}
      >
        <h2 className="win-dialog-title" id={id}>
          {p.title}
          {p.subtitle ? <span className="modal-sub">{p.subtitle}</span> : null}
        </h2>
        {p.children}
      </Surface>
    </div>
  );
  // Out of any window's surface: a blurred or moving surface would become the dialog's frame.
  return typeof document === "undefined" ? body : createPortal(body, document.body);
}

/** A yes-or-no question: Cancel, then the action, which is red when it destroys something. */
export function ConfirmDialog({ title, body, confirmLabel, cancelLabel, danger, busy, error, onConfirm, onCancel }: {
  title: ReactNode;
  body?: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
  busy?: boolean;
  error?: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useLang();
  return (
    <Dialog title={title} kind="confirm" busy={busy} onCancel={onCancel}>
      {body && <div className="win-dialog-body">{body}</div>}
      {error && <div className="form-err">{error}</div>}
      <div className="actions">
        <button type="button" className="btn2" data-cancel="" disabled={busy} onClick={onCancel}>
          {cancelLabel ?? t("common.cancel")}
        </button>
        <button type="button" className={`btn2 ${danger ? "danger" : "primary"}`} disabled={busy} onClick={onConfirm}>
          {confirmLabel}
        </button>
      </div>
    </Dialog>
  );
}

/** A confirm asked from code, in place of `window.confirm()`: `ask(...)` resolves to the answer; render `dialog`. */
export function useConfirm() {
  const [asked, setAsked] = useState<{ title: string; body?: string; confirmLabel: string; danger?: boolean; resolve: (ok: boolean) => void } | null>(null);
  const ask = (q: { title: string; body?: string; confirmLabel: string; danger?: boolean }) => new Promise<boolean>((resolve) => setAsked({ ...q, resolve }));
  const answer = (ok: boolean) => {
    asked?.resolve(ok);
    setAsked(null);
  };
  const dialog = asked ? <ConfirmDialog title={asked.title} body={asked.body} confirmLabel={asked.confirmLabel} danger={asked.danger} onConfirm={() => answer(true)} onCancel={() => answer(false)} /> : null;
  return { ask, dialog };
}
