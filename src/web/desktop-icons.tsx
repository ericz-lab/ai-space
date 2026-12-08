import type { ReactNode } from "react";
import type { Os } from "./desktop-rules.ts";

// The Desktop window's icons: one line family (24 px grid, 1.75 stroke, as design-guidelines.md §8
// asks of built-in controls) and the systems' glyphs, filled and monochrome. Decorative: the button
// around each one carries the name.

const LINES: Record<string, ReactNode> = {
  display: (
    <>
      <rect x="3" y="4" width="18" height="12.5" rx="2" />
      <path d="M8.5 20h7M12 16.5V20" />
    </>
  ),
  keyboard: (
    <>
      <rect x="2.5" y="6" width="19" height="12" rx="2" />
      <path d="M6.5 10h.01M10 10h.01M14 10h.01M17.5 10h.01M6.5 13.5h.01M17.5 13.5h.01M9.5 14h5" />
    </>
  ),
  eye: (
    <>
      <path d="M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12z" />
      <circle cx="12" cy="12" r="2.75" />
    </>
  ),
  lock: (
    <>
      <rect x="5" y="10.5" width="14" height="10" rx="2" />
      <path d="M8.5 10.5V7.5a3.5 3.5 0 0 1 7 0v3" />
    </>
  ),
  expand: <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />,
  shrink: <path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" />,
  up: <path d="M6 15l6-6 6 6" />,
  down: <path d="M6 9l6 6 6-6" />,
  close: <path d="M6 6l12 12M18 6L6 18" />,
  power: <path d="M12 3.5v8M7.05 6.6a7 7 0 1 0 9.9 0" />,
  more: <path d="M5.5 12h.01M12 12h.01M18.5 12h.01" />,
  copy: (
    <>
      <rect x="8.5" y="8.5" width="11" height="11" rx="2" />
      <path d="M15.5 8.5V6a1.5 1.5 0 0 0-1.5-1.5H6A1.5 1.5 0 0 0 4.5 6v8A1.5 1.5 0 0 0 6 15.5h2.5" />
    </>
  ),
  check: <path d="M5 12.5l4.5 4.5L19 7.5" />,
  retry: <path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3M19.5 4.5v4h-4" />,
  back: <path d="M15 5l-7 7 7 7" />,
  paste: (
    <>
      <rect x="5.5" y="4.5" width="13" height="16" rx="2" />
      <path d="M9 4.5V3.5h6v1M9 11h6M9 14.5h4" />
    </>
  ),
};

export type IconName = keyof typeof LINES;

export function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  return (
    <svg className="desk-ico" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {LINES[name]}
    </svg>
  );
}

const OS: Record<Exclude<Os, "unknown">, ReactNode> = {
  // A penguin's outline with its belly and eyes cut out.
  linux: (
    <path
      fillRule="evenodd"
      d="M12 2.5c-2.6 0-4 2.1-4 4.8 0 1.4-.6 2.6-1.5 3.9-1.1 1.7-2 3.6-2 5.6 0 1.2.4 2.2 1.1 3l-1 .9c-.3.3-.1.8.3.8h3.3c1.1.6 2.4.9 3.8.9s2.7-.3 3.8-.9h3.3c.4 0 .6-.5.3-.8l-1-.9c.7-.8 1.1-1.8 1.1-3 0-2-.9-3.9-2-5.6-.9-1.3-1.5-2.5-1.5-3.9 0-2.7-1.4-4.8-4-4.8zM12 11.4c-1.9 0-3.2 2.3-3.2 4.9 0 1.9 1.3 3.1 3.2 3.1s3.2-1.2 3.2-3.1c0-2.6-1.3-4.9-3.2-4.9zM10.6 6.1a.85.85 0 1 0 0 1.7.85.85 0 0 0 0-1.7zM13.4 6.1a.85.85 0 1 0 0 1.7.85.85 0 0 0 0-1.7z"
    />
  ),
  mac: (
    <path d="M16.4 12.7c0-2.3 1.9-3.4 2-3.5-1.1-1.6-2.8-1.8-3.4-1.8-1.4-.1-2.8.9-3.5.9-.7 0-1.8-.8-3-.8-1.5 0-3 .9-3.8 2.3-1.6 2.8-.4 7 1.2 9.3.8 1.1 1.7 2.4 2.9 2.3 1.2 0 1.6-.7 3-.7s1.8.7 3 .7c1.3 0 2.1-1.1 2.8-2.3.9-1.3 1.3-2.6 1.3-2.7 0 0-2.5-1-2.5-3.7zM14.1 5.8c.6-.8 1.1-1.9 1-3-.9 0-2.1.6-2.7 1.4-.6.7-1.1 1.8-1 2.9 1 .1 2.1-.5 2.7-1.3z" />
  ),
  windows: <path d="M3 5.4l7.4-1v7.1H3zM11.4 4.2L21 2.9v8.6h-9.6zM3 12.5h7.4v7.1L3 18.6zM11.4 12.5H21v8.6l-9.6-1.3z" />,
};

/** A system's glyph; a plain screen when the system is not known. */
export function OsGlyph({ os, size = 24 }: { os: Os; size?: number }) {
  if (os === "unknown") return <Icon name="display" size={size} />;
  return (
    <svg className="desk-ico" width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      {OS[os]}
    </svg>
  );
}
