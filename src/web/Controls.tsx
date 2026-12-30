/**
 * The panel's shared controls with behaviour of their own (docs/design-guidelines.md 10.2,
 * "Controls"); the rest are CSS primitives in styles.css (`.btn2`, `.chip`, `.field`, `.switch`,
 * `.linkbtn`). Each is used the same way in every window:
 *
 * - `ConfirmButton`: something small or reversible acts on the second click (within 3 s); the
 *   armed button says the question in the danger tint; Escape or leaving it disarms.
 * - `SearchField`: the one search box, a glyph at its left, a clear button while it has text;
 *   Escape clears it first, and only an empty one lets Escape go on to the window.
 * - `Segmented`: a view switch (`role=tablist`), ← and → move between its tabs.
 * - `Toast`: the one short message at the bottom centre, above the dock and the first-use hint.
 */
import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { Glyph } from "./Glyph.tsx";
import { useLang } from "./i18n.ts";
import { Spinner } from "./States.tsx";
import { imeKey } from "./ime-keys.ts";

// ------------------------------------------------------------------ confirm on the second click

/** How long an armed ConfirmButton waits for its second click. */
export const ARM_MS = 3000;

/**
 * A button that acts on its second click: the first turns it into the question ("Delete?") for
 * 3 s. For something small or reversible (stop a run, remove a member, close a terminal tab); what
 * loses data asks with the shell's `ConfirmDialog` instead.
 */
export function ConfirmButton({ label, ask, onConfirm, className = "btn2 sm", disabled, icon, title, armed: startArmed = false }: {
  label: ReactNode;
  ask: string;
  onConfirm: () => void;
  className?: string;
  disabled?: boolean;
  icon?: ReactNode;
  /** The button's name when its label is only a glyph. */
  title?: string;
  /** Drawn armed (a static render: tests). */
  armed?: boolean;
}) {
  const [armed, setArmed] = useState(startArmed);
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), ARM_MS);
    return () => clearTimeout(timer);
  }, [armed]);
  return (
    <button
      type="button"
      className={`${className} confirm-btn${armed ? " armed" : ""}`}
      disabled={disabled}
      title={armed ? ask : title}
      aria-label={armed ? ask : title}
      onClick={(e) => {
        e.stopPropagation();
        if (armed) {
          setArmed(false);
          onConfirm();
        } else setArmed(true);
      }}
      onKeyDown={(e) => {
        // Escape takes the question back; the window under it does not close.
        if (e.key === "Escape" && armed && !imeKey(e)) {
          e.preventDefault();
          e.stopPropagation();
          setArmed(false);
        }
      }}
      onBlur={() => setArmed(false)}
    >
      {icon}
      {armed ? <span className="confirm-ask">{ask}</span> : label}
    </button>
  );
}

// ------------------------------------------------------------------ search

/** What Escape does in a search field: clear its text first, else nothing (the window takes it). */
export const searchEscape = (value: string): "clear" | "pass" => (value ? "clear" : "pass");

/** The one search box: glyph, field, a clear button while it has text. */
export function SearchField({ value, onChange, label, placeholder, inputRef, className, onKeyDown, autoFocus }: {
  value: string;
  onChange: (value: string) => void;
  /** The field's accessible name (and its placeholder when none is given). */
  label: string;
  placeholder?: string;
  inputRef?: RefObject<HTMLInputElement | null>;
  className?: string;
  onKeyDown?: (e: React.KeyboardEvent<HTMLInputElement>) => void;
  autoFocus?: boolean;
}) {
  const { t } = useLang();
  const own = useRef<HTMLInputElement>(null);
  const ref = inputRef ?? own;
  return (
    <div className={`search lib-search${className ? ` ${className}` : ""}`} onClick={() => ref.current?.focus()}>
      <Glyph name="search" size={15} weight={1.6} className="search-glyph" />
      <input
        ref={ref}
        type="search"
        value={value}
        placeholder={placeholder ?? label}
        aria-label={label}
        autoFocus={autoFocus}
        enterKeyHint="search"
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          onKeyDown?.(e);
          if (e.defaultPrevented || e.key !== "Escape" || imeKey(e)) return;
          if (searchEscape(value) === "clear") {
            e.preventDefault();
            onChange("");
          }
        }}
      />
      {value && (
        <button
          type="button"
          className="icon-btn search-clear"
          aria-label={t("common.clear")}
          title={t("common.clear")}
          onClick={(e) => {
            e.stopPropagation();
            onChange("");
            ref.current?.focus();
          }}
        >
          <Glyph name="close" size={14} weight={1.75} />
        </button>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ segmented control

/** The tab ← / → / Home / End move to from `at` among `count`, or null for any other key. */
export function segStep(key: string, at: number, count: number): number | null {
  if (count <= 0) return null;
  if (key === "ArrowRight") return (at + 1) % count;
  if (key === "ArrowLeft") return (at - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}

/**
 * The arrow keys of a tablist whose tabs a window draws itself (the Terminal's sessions): moves
 * the focus to the next `[role=tab]` and picks it.
 */
export function onTabKeys(e: React.KeyboardEvent<HTMLElement>, pick: (index: number) => void) {
  const tabs = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')];
  const at = tabs.indexOf(document.activeElement as HTMLElement);
  if (at < 0) return;
  const next = segStep(e.key, at, tabs.length);
  if (next === null) return;
  e.preventDefault();
  tabs[next]?.focus();
  pick(next);
}

export type SegItem<T extends string> = { id: T; label: ReactNode; icon?: ReactNode; badge?: ReactNode; title?: string };

/** A view switch: one track, the chosen view raised; tabs with ← and → between them. */
export function Segmented<T extends string>({ label, items, value, onChange, className, stretch }: {
  label: string;
  items: SegItem<T>[];
  value: T;
  onChange: (id: T) => void;
  className?: string;
  /** The tabs share the track's width (a narrow column). */
  stretch?: boolean;
}) {
  return (
    <div role="tablist" aria-label={label} className={`seg${stretch ? " stretch" : ""}${className ? ` ${className}` : ""}`} onKeyDown={(e) => onTabKeys(e, (i) => onChange(items[i]!.id))}>
      {items.map((it, i) => (
        <button key={it.id} type="button" role="tab" aria-selected={value === it.id} tabIndex={value === it.id || (i === 0 && !items.some((x) => x.id === value)) ? 0 : -1} title={it.title} className={value === it.id ? "on" : undefined} onClick={() => onChange(it.id)}>
          {it.icon}
          <span className="seg-label">{it.label}</span>
          {it.badge}
        </button>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------ toast

/** A short message at the bottom centre: an ink pill; an alert when it carries an action. */
export function Toast({ children, action, busy, className, onClose }: {
  children: ReactNode;
  action?: { label: string; onClick: () => void };
  busy?: boolean;
  className?: string;
  /** For one that stays until the person is done with it. */
  onClose?: () => void;
}) {
  const { t } = useLang();
  return (
    <div className={`toast lib-toast${className ? ` ${className}` : ""}`} role={action ? "alert" : "status"}>
      {busy && <Spinner size="sm" />}
      <span>{children}</span>
      {action && (
        <button type="button" onClick={action.onClick}>
          {action.label}
        </button>
      )}
      {onClose && (
        <button type="button" className="toast-x" aria-label={t("common.close")} title={t("common.close")} onClick={onClose}>
          <Glyph name="close" size={12} weight={1.5} />
        </button>
      )}
    </div>
  );
}
