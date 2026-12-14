/**
 * The panel's three states of a pane, one way each in every window (docs/design-guidelines.md
 * 10.2, "Controls"): nothing to show (`EmptyState`), still coming (`Loading`), and something to say
 * about it, a failure above all (`Notice`). Presentational only: the caller decides when each shows.
 */
import type { ReactNode } from "react";

/**
 * A list or pane with nothing in it: centred in its pane, an optional 28 px line icon, the title,
 * an optional hint and an optional action (a small button). `small` for a column narrower than
 * 280 px. Not for a page's own greeting (Home's first card, the chat's hello).
 */
export function EmptyState({ icon, title, hint, action, small, className }: {
  icon?: ReactNode;
  title: ReactNode;
  hint?: ReactNode;
  action?: { label: string; onClick: () => void };
  small?: boolean;
  className?: string;
}) {
  return (
    <div className={`empty-state${small ? " small" : ""}${className ? ` ${className}` : ""}`}>
      {icon && !small ? (
        <span className="empty-state-icon" aria-hidden="true">
          {icon}
        </span>
      ) : null}
      <p className="empty-state-title">{title}</p>
      {hint ? <p className="empty-state-hint">{hint}</p> : null}
      {action ? (
        <button type="button" className="btn2 sm" onClick={action.onClick}>
          {action.label}
        </button>
      ) : null}
    </div>
  );
}

/** The one spinner: 12, 16 (default) or 30 px, in the text's colour; static under reduced motion. */
export function Spinner({ size = "md", className }: { size?: "sm" | "md" | "lg"; className?: string }) {
  return <span className={`spin${size === "md" ? "" : ` ${size}`}${className ? ` ${className}` : ""}`} aria-hidden="true" />;
}

/**
 * Something still coming: the spinner centred in its pane, with an optional word. A list that
 * already had data keeps showing it while it refreshes, and shows no Loading at all.
 */
export function Loading({ label, small, className }: { label?: ReactNode; small?: boolean; className?: string }) {
  return (
    <div className={`loading${small ? " small" : ""}${className ? ` ${className}` : ""}`} role="status">
      <Spinner />
      {label ? <span>{label}</span> : null}
    </div>
  );
}

/**
 * One inline message, 12 px, its tone as the text's colour: `muted` for a remark, `warning` for
 * something to look at, `danger` for a failure to load or save (an alert, with what failed and,
 * where the caller can, a Retry link button).
 */
export function Notice({ tone = "muted", children, action, className }: {
  tone?: "muted" | "warning" | "danger";
  children: ReactNode;
  action?: { label: string; onClick: () => void };
  className?: string;
}) {
  return (
    <p className={`notice ${tone}${className ? ` ${className}` : ""}`} role={tone === "danger" ? "alert" : undefined}>
      <span className="notice-text">{children}</span>
      {action ? (
        <button type="button" className="linkbtn" onClick={action.onClick}>
          {action.label}
        </button>
      ) : null}
    </p>
  );
}
