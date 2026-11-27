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
