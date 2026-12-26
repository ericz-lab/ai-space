import { type ReactNode, useState } from "react";

/**
 * One line of a settings section: what it is and how it stands. Pressed, it opens in place and holds
 * what changes it, so a page is read as lines first (Settings → Model gateway).
 */
export default function Fold({ icon, title, note, value, warn, start = false, children }: {
  /** Before the title, decorative. */
  icon?: ReactNode;
  title: string;
  /** Said small beside the title: the name behind a label. */
  note?: string;
  value: string;
  /** The value is a trouble the person should see without opening the line. */
  warn?: boolean;
  /** Open at first. */
  start?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(start);
  return (
    <div className="fold">
      <button type="button" className="setrow setlink fold-line" aria-expanded={open} onClick={() => setOpen(!open)}>
        {icon}
        <span className="fold-title">{title}{note && <small>{note}</small>}</span>
        <span className={warn ? "fold-value warn" : "fold-value"}>{value}</span>
        <span className="fold-mark" aria-hidden="true">›</span>
      </button>
      {open && <div className="fold-body">{children}</div>}
    </div>
  );
}
