/** The bar's line icons, drawn like the panel's (16 px, 1.25 stroke, src/web/SettingsNav.tsx). */
import type { ReactNode } from "react";

const Svg = ({ children, size = 16 }: { children: ReactNode; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {children}
  </svg>
);

export const IconHome = () => (
  <Svg>
    <path d="M2.4 7.2L8 2.6L13.6 7.2" />
    <path d="M3.8 6.2V13.2H12.2V6.2" />
  </Svg>
);
export const IconBack = () => (
  <Svg>
    <path d="M10 3L5 8L10 13" />
  </Svg>
);
export const IconForward = () => (
  <Svg>
    <path d="M6 3L11 8L6 13" />
  </Svg>
);
export const IconReload = () => (
  <Svg>
    <path d="M13 8A5 5 0 1 1 11.5 4.4" />
    <path d="M12.2 1.8V4.8H9.2" />
  </Svg>
);
export const IconBrowser = () => (
  <Svg>
    <path d="M9 2.6H13.4V7" />
    <path d="M13.4 2.6L7.6 8.4" />
    <path d="M11.6 9.6V13.4H2.6V4.4H6.4" />
  </Svg>
);
export const IconClose = ({ size = 12 }: { size?: number }) => (
  <Svg size={size}>
    <path d="M4 4L12 12M12 4L4 12" />
  </Svg>
);
export const IconChevron = () => (
  <Svg size={12}>
    <path d="M4 6L8 10L12 6" />
  </Svg>
);
export const IconGear = () => (
  <Svg>
    <circle cx="8" cy="8" r="2.2" />
    <path d="M8 1.6V3.2M8 12.8V14.4M1.6 8H3.2M12.8 8H14.4M3.5 3.5L4.6 4.6M11.4 11.4L12.5 12.5M3.5 12.5L4.6 11.4M11.4 4.6L12.5 3.5" />
  </Svg>
);
export const IconLink = () => (
  <Svg>
    <path d="M6.6 9.4L9.4 6.6" />
    <path d="M7.4 4.6L8.6 3.4A2.6 2.6 0 0 1 12.6 7.4L11.4 8.6" />
    <path d="M8.6 11.4L7.4 12.6A2.6 2.6 0 0 1 3.4 8.6L4.6 7.4" />
  </Svg>
);
export const IconComputer = () => (
  <Svg size={22}>
    <rect x="1.8" y="2.6" width="12.4" height="8.4" rx="1.4" />
    <path d="M5.6 13.6H10.4M8 11V13.6" />
  </Svg>
);
export const IconGlobe = () => (
  <Svg size={22}>
    <circle cx="8" cy="8" r="6.2" />
    <path d="M1.8 8H14.2M8 1.8C9.8 3.6 10.6 5.8 10.6 8S9.8 12.4 8 14.2C6.2 12.4 5.4 10.2 5.4 8S6.2 3.6 8 1.8Z" />
  </Svg>
);
export const IconSpaces = () => (
  <Svg>
    <rect x="2" y="2.4" width="12" height="4.4" rx="1.2" />
    <rect x="2" y="9.2" width="12" height="4.4" rx="1.2" />
    <path d="M4.6 4.6H4.62M4.6 11.4H4.62" />
  </Svg>
);

/** Windows and Linux: the window's own buttons, drawn by the page (the window has no frame). */
export const IconMinimize = () => (
  <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
    <path d="M1 5.5H9" stroke="currentColor" strokeWidth="1" />
  </svg>
);
export const IconMaximize = () => (
  <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
    <rect x="1.5" y="1.5" width="7" height="7" stroke="currentColor" strokeWidth="1" />
  </svg>
);
export const IconWinClose = () => (
  <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
    <path d="M1.5 1.5L8.5 8.5M8.5 1.5L1.5 8.5" stroke="currentColor" strokeWidth="1" />
  </svg>
);
/** The library: everything, as the panel's dock drew it (a 2×2 grid). */
export const IconLibrary = () => (
  <Svg>
    <rect x="2.3" y="2.3" width="4.6" height="4.6" rx="1.2" />
    <rect x="9.1" y="2.3" width="4.6" height="4.6" rx="1.2" />
    <rect x="2.3" y="9.1" width="4.6" height="4.6" rx="1.2" />
    <rect x="9.1" y="9.1" width="4.6" height="4.6" rx="1.2" />
  </Svg>
);
/** The panel's screens: a monitor, as the panel's dock drew one. */
export const IconScreens = () => (
  <Svg>
    <rect x="2" y="2.8" width="12" height="8.2" rx="1.6" />
    <path d="M8 11V13.6M5.4 13.6H10.6" />
  </Svg>
);
export const IconPlus = ({ size = 12 }: { size?: number }) => (
  <Svg size={size}>
    <path d="M8 3.2V12.8M3.2 8H12.8" />
  </Svg>
);
/** Restore Down: two overlapping squares (a maximized window). */
export const IconRestore = () => (
  <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1" aria-hidden="true">
    <rect x="0.5" y="2.5" width="7" height="7" />
    <path d="M2.5 2.5V0.5H9.5V7.5H7.5" />
  </svg>
);
