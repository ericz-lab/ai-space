/** The design's line glyphs, as the mock boards draw them. */
import type { TopicState } from "../../shared/types.ts";

export const Logo = () => (
  <svg className="as-logo" viewBox="0 0 512 512" aria-hidden="true">
    <g fill="#3F63CF">
      <circle cx="159" cy="159" r="97" />
      <circle cx="159" cy="353" r="97" />
      <circle cx="353" cy="353" r="97" />
    </g>
    <path d="M 340 71 H 443 V 175 A 71 71 0 0 1 372 246 H 269 V 142 A 71 71 0 0 1 340 71 Z" fill="#2CC8DC" />
  </svg>
);

export const Chevron = () => (
  <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <path d="M4.5 2.5L8 6l-3.5 3.5" />
  </svg>
);

export const BackArrow = () => (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <path d="M13 8H3M7 4L3 8l4 4" />
  </svg>
);

export const BackArrowSmall = () => (
  <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <path d="M11.5 7h-9M6 3.5L2.5 7 6 10.5" />
  </svg>
);

export const Arrow = () => (
  <svg className="as-say__arrow" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 8h10M9 4l4 4-4 4" />
  </svg>
);

export const Search = () => (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
    <circle cx="7" cy="7" r="4.75" />
    <path d="M10.5 10.5l3.25 3.25" />
  </svg>
);

export const Alert = () => (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
    <circle cx="8" cy="8" r="6.25" />
    <path d="M8 4.8v3.6" />
    <path d="M8 11h.01" strokeWidth="2" />
  </svg>
);

export const AppsGlyph = () => (
  <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.2">
    <rect x="1.5" y="1.5" width="4.5" height="4.5" rx="1.2" />
    <rect x="8" y="1.5" width="4.5" height="4.5" rx="1.2" />
    <rect x="1.5" y="8" width="4.5" height="4.5" rx="1.2" />
    <rect x="8" y="8" width="4.5" height="4.5" rx="1.2" />
  </svg>
);

export const ClockGlyph = () => (
  <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round">
    <circle cx="7" cy="7" r="5.5" />
    <path d="M7 4v3.2l2 1.3" />
  </svg>
);

export const SlidersGlyph = () => (
  <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round">
    <path d="M1.5 4h3M8.5 4h4M1.5 10h6M11.5 10h1" />
    <circle cx="6.5" cy="4" r="1.6" />
    <circle cx="9.5" cy="10" r="1.6" />
  </svg>
);

export const WcMinimize = () => (
  <svg viewBox="0 0 10 10">
    <path d="M0 5.5h10" stroke="currentColor" strokeWidth="1" />
  </svg>
);
export const WcMaximize = () => (
  <svg viewBox="0 0 10 10">
    <rect x=".5" y=".5" width="9" height="9" fill="none" stroke="currentColor" strokeWidth="1" />
  </svg>
);
export const WcClose = () => (
  <svg viewBox="0 0 10 10">
    <path d="M.5.5l9 9M9.5.5l-9 9" stroke="currentColor" strokeWidth="1" />
  </svg>
);

const Check = () => (
  <svg viewBox="0 0 8 8" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <path d="M1.6 4.2l1.6 1.5 3.2-3.4" />
  </svg>
);
const Cross = () => (
  <svg viewBox="0 0 8 8" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
    <path d="M2.3 2.3l3.4 3.4M5.7 2.3L2.3 5.7" />
  </svg>
);

/** The leaf state mark: red = needs you, green pulse = working, grey check = done, red cross = failed. */
export function LeafMark({ state }: { state: TopicState }) {
  if (state === "needs-you") return <i className="as-leafmark as-leafmark--warning" />;
  if (state === "working") return <i className="as-leafmark as-leafmark--live as-leafmark--pulse" />;
  if (state === "failed")
    return (
      <i className="as-leafmark as-leafmark--danger">
        <Cross />
      </i>
    );
  return (
    <i className="as-leafmark as-leafmark--success">
      <Check />
    </i>
  );
}

/** settings.html's left nav glyphs, by section. */
export const NAV_ICONS = {
  general: (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
      <path d="M2 4.5h3.5M9.5 4.5H14M2 11.5h7.5M13.5 11.5h.5" />
      <circle cx="7.5" cy="4.5" r="2" />
      <circle cx="11.5" cy="11.5" r="2" />
    </svg>
  ),
  keys: (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <rect x="1.75" y="3.75" width="12.5" height="8.5" rx="1.75" />
      <path d="M4.5 6.5h.01M7 6.5h.01M9.5 6.5h.01M11.5 6.5h.01M5.5 9.5h5" />
    </svg>
  ),
  voice: (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2.5 6v4h2.5l3.5 3V3L5 6z" />
      <path d="M11 5.5a3.5 3.5 0 0 1 0 5M12.75 3.75a6 6 0 0 1 0 8.5" />
    </svg>
  ),
  look: (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="8" cy="8" r="5.75" />
      <path d="M8 2.25v11.5A5.75 5.75 0 0 0 8 2.25z" fill="currentColor" />
    </svg>
  ),
  device: (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <rect x="2.75" y="3" width="10.5" height="7.5" rx="1.25" />
      <path d="M1.25 13h13.5" />
    </svg>
  ),
  advanced: (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5" />
    </svg>
  ),
  about: (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
      <circle cx="8" cy="8" r="5.75" />
      <path d="M8 7.25v3.5M8 5.25h.01" />
    </svg>
  ),
} as const;

/** apps.html's "加一个" plate. */
export const Plus = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
    <path d="M12 6.5v11M6.5 12h11" />
  </svg>
);

/** The app bar's tools: back, forward, reload, open in the browser. */
export const NavBack = () => (
  <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M8.5 3L4.5 7l4 4" />
  </svg>
);

export const NavForward = () => (
  <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M5.5 3l4 4-4 4" />
  </svg>
);

export const Reload = () => (
  <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M11.5 7A4.5 4.5 0 1 1 10 3.6" />
    <path d="M10.5 1.5v2.5H8" />
  </svg>
);

export const OpenOutside = () => (
  <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M6 2.5H3.5a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1V8" />
    <path d="M8.5 2.5h3v3M11.5 2.5L7 7" />
  </svg>
);

// ------------------------------------------------------------------ the thread (thread-*.html)

/** The small microphone beside a spoken order's time. */
export const MicSmall = () => (
  <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" aria-hidden="true">
    <rect x="4.25" y="1.25" width="3.5" height="5.75" rx="1.75" />
    <path d="M2.5 5.75a3.5 3.5 0 0 0 7 0M6 9.25v1.5" />
  </svg>
);

export const Mic = () => (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
    <rect x="5.75" y="1.75" width="4.5" height="7.5" rx="2.25" />
    <path d="M3.5 7.5a4.5 4.5 0 0 0 9 0M8 12v2" />
  </svg>
);

export const PlusSmall = () => (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
    <path d="M8 3v10M3 8h10" />
  </svg>
);

export const SendArrow = () => (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M8 13V3.5M4 7.25L8 3.25l4 4" />
  </svg>
);

export const Shield = () => (
  <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" aria-hidden="true">
    <path d="M7 1.5l4.5 1.7v3.4c0 2.9-1.9 4.9-4.5 5.9-2.6-1-4.5-3-4.5-5.9V3.2z" />
  </svg>
);

/** A pill's chevron: up, as its menu opens upward. */
export const PillChevron = () => (
  <svg className="as-pill__chev" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M2.5 6.25L5 3.75l2.5 2.5" />
  </svg>
);

export const MenuCheck = ({ on }: { on: boolean }) => (
  <svg className={`as-menu__check${on ? "" : " as-menu__check--none"}`} viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M2.5 7.3l2.9 2.7 6.1-6.3" />
  </svg>
);

/** A helper card's chevron: down when closed, up when open. */
export const HelperChevron = ({ open }: { open: boolean }) => (
  <svg className="as-helper__chev" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={open ? "M3.5 8.5L7 5l3.5 3.5" : "M3.5 5.5L7 9l3.5-3.5"} />
  </svg>
);

/** The glyph of a "做了…" line, by what it was. */
export function StepGlyph({ kind }: { kind: "read" | "edit" | "web-search" | "web-open" | "command" | "app" | "more" }) {
  const p = { viewBox: "0 0 14 14", fill: "none", stroke: "currentColor", strokeWidth: 1.2, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true };
  if (kind === "read")
    return (
      <svg {...p}>
        <path d="M3 1.5h5.5L11 4v8.5H3z" />
        <path d="M8.5 1.5V4H11M5 7h4M5 9.5h3" />
      </svg>
    );
  if (kind === "edit")
    return (
      <svg {...p}>
        <path d="M9.5 2l2.5 2.5L5.5 11 2.5 11.5 3 8.5z" />
      </svg>
    );
  if (kind === "web-search" || kind === "web-open")
    return (
      <svg {...p}>
        <circle cx="7" cy="7" r="5.25" />
        <path d="M1.75 7h10.5M7 1.75c1.5 1.5 2.2 3.3 2.2 5.25S8.5 10.75 7 12.25C5.5 10.75 4.8 8.95 4.8 7S5.5 3.25 7 1.75z" />
      </svg>
    );
  if (kind === "command")
    return (
      <svg {...p}>
        <path d="M2.5 3.5L6 7l-3.5 3.5M7.5 10.5h4" />
      </svg>
    );
  if (kind === "app")
    return (
      <svg {...p}>
        <rect x="1.75" y="1.75" width="4" height="4" rx="1" />
        <rect x="8.25" y="1.75" width="4" height="4" rx="1" />
        <rect x="1.75" y="8.25" width="4" height="4" rx="1" />
        <rect x="8.25" y="8.25" width="4" height="4" rx="1" />
      </svg>
    );
  return (
    <svg {...p}>
      <circle cx="3.5" cy="7" r=".6" fill="currentColor" />
      <circle cx="7" cy="7" r=".6" fill="currentColor" />
      <circle cx="10.5" cy="7" r=".6" fill="currentColor" />
    </svg>
  );
}

/** The leaf mark of a helper card, by how its work stands. */
export function HelperMark({ state }: { state: "running" | "waiting" | "done" | "failed" | "stopped" }) {
  if (state === "running") return <LeafMark state="working" />;
  if (state === "waiting") return <LeafMark state="needs-you" />;
  if (state === "failed") return <LeafMark state="failed" />;
  return <LeafMark state="done" />;
}
