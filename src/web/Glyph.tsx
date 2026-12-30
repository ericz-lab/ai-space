import type { ReactNode } from "react";

/**
 * The panel's line icons on a 16px grid, drawn in the text color (after DeepSeek Harness's tool
 * rows): window controls, composers, the tool rows of a chat's work (one per `ToolVariant`,
 * space/agents/steps.ts), Orders and Develop.
 */
const GLYPHS = {
  notice: <><circle cx="8" cy="8" r="1.8" /><path d="M5 5A4.2 4.2 0 0 0 5 11" /><path d="M11 5A4.2 4.2 0 0 1 11 11" /><path d="M2.8 2.8A7.3 7.3 0 0 0 2.8 13.2" /><path d="M13.2 2.8A7.3 7.3 0 0 1 13.2 13.2" /></>,
  bash: <><path d="M3 4L7 8L3 12" /><path d="M9 12H13" /></>,
  read: <><path d="M4.9 5.9H11.1" /><path d="M4.9 9H8.3" /><rect x="2.5" y="1.8" width="11" height="12.4" rx="1.2" /></>,
  write: <><path d="M8.9 2.2H4.2C3.1 2.2 2.2 3.1 2.2 4.2V11.8C2.2 12.9 3.1 13.8 4.2 13.8H11.8C12.9 13.8 13.8 12.9 13.8 11.8V7.9" /><path d="M7.8 8.2L13.9 2.1" /></>,
  edit: <><path d="M8.9 2.2H4.2C3.1 2.2 2.2 3.1 2.2 4.2V11.8C2.2 12.9 3.1 13.8 4.2 13.8H11.8C12.9 13.8 13.8 12.9 13.8 11.8V7.9" /><path d="M7.8 8.2L13.9 2.1" /></>,
  search: <><circle cx="6.6" cy="6.5" r="5.2" /><path d="M10.3 10.4L14.8 14.9" /></>,
  web: <><circle cx="8" cy="8" r="6.3" /><path d="M1.7 8H14.3" /><path d="M8 1.7C9.8 3.5 10.6 5.7 10.6 8S9.8 12.5 8 14.3C6.2 12.5 5.4 10.3 5.4 8S6.2 3.5 8 1.7Z" /></>,
  code: <><path d="M6.3 1.5L4.5 14.5" /><path d="M11.5 1.5L9.7 14.5" /><path d="M2.4 5.5H14.1" /><path d="M1.9 10.5H13.6" /></>,
  task: <path d="M8 1.8L9.5 6.5L14.2 8L9.5 9.5L8 14.2L6.5 9.5L1.8 8L6.5 6.5Z" />,
  plan: <><path d="M5.5 4H13.5" /><path d="M5.5 8H13.5" /><path d="M5.5 12H13.5" /><circle cx="2.8" cy="4" r=".6" /><circle cx="2.8" cy="8" r=".6" /><circle cx="2.8" cy="12" r=".6" /></>,
  monitor: <><path d="M1.5 8H4.4L6 4.5L8.6 11.5L10.4 8H14.5" /></>,
  other: <><circle cx="8" cy="8" r="1.8" /><path d="M8 1.5V4.2M8 11.8V14.5M1.5 8H4.2M11.8 8H14.5M3.4 3.4L5.3 5.3M10.7 10.7L12.6 12.6M3.4 12.6L5.3 10.7M10.7 5.3L12.6 3.4" /></>,
  chevron: <path d="M4 6L7.3 9.3C7.7 9.7 8.3 9.7 8.7 9.3L12 6" />,
  history: <><path d="M2.6 8A5.4 5.4 0 1 0 4.2 4.2" /><path d="M2.4 2.4V4.6H4.6" /><path d="M8 5V8L10.2 9.4" /></>,
  compose: <><path d="M7.4 2.6H4.4C3.4 2.6 2.6 3.4 2.6 4.4V11.6C2.6 12.6 3.4 13.4 4.4 13.4H11.6C12.6 13.4 13.4 12.6 13.4 11.6V8.6" /><path d="M11.6 1.9L14.1 4.4L8.4 10.1L5.6 10.4L5.9 7.6Z" /></>,
  popout: <><path d="M9.6 2.6H13.4V6.4" /><path d="M13.4 2.6L7.8 8.2" /><path d="M11.4 9.6V11.6C11.4 12.6 10.6 13.4 9.6 13.4H4.4C3.4 13.4 2.6 12.6 2.6 11.6V6.4C2.6 5.4 3.4 4.6 4.4 4.6H6.4" /></>,
  stop: <rect x="4" y="4" width="8" height="8" rx="1.6" fill="currentColor" />,
  send: <><path d="M8 13.2V3.2" /><path d="M3.6 7.4L8 3L12.4 7.4" /></>,
  down: <><path d="M8 2.8V12.8" /><path d="M3.6 8.6L8 13L12.4 8.6" /></>,
  attach: <path d="M13.2 7.6L8.1 12.7C6.7 14.1 4.5 14.1 3.1 12.7C1.7 11.3 1.7 9.1 3.1 7.7L8.4 2.4C9.3 1.5 10.8 1.5 11.7 2.4C12.6 3.3 12.6 4.8 11.7 5.7L6.6 10.8C6.1 11.3 5.4 11.3 4.9 10.8C4.4 10.3 4.4 9.6 4.9 9.1L9.6 4.4" />,
  question: <><circle cx="8" cy="8" r="6.3" /><path d="M6.2 6.3C6.2 5.2 7 4.5 8 4.5S9.8 5.2 9.8 6.2C9.8 7.5 8 7.7 8 9.1" /><path d="M8 11.3V11.4" /></>,
  plus: <><path d="M8 3V13" /><path d="M3 8H13" /></>,
  minus: <path d="M3 8H13" />,
  forward: <path d="M6 3.4L10.2 7.6C10.4 7.8 10.4 8.2 10.2 8.4L6 12.6" />,
  close: <><path d="M4 4L12 12" /><path d="M12 4L4 12" /></>,
  gear: <><circle cx="8" cy="8" r="2.2" /><path d="M8 1.6V3.2M8 12.8V14.4M1.6 8H3.2M12.8 8H14.4M3.5 3.5L4.6 4.6M11.4 11.4L12.5 12.5M3.5 12.5L4.6 11.4M11.4 4.6L12.5 3.5" /></>,
  check: <path d="M3.2 8.4L6.4 11.4L12.8 4.6" />,
  board: <><rect x="1.8" y="2.4" width="12.4" height="11.2" rx="1.6" /><path d="M6 2.4V13.6" /><path d="M10 2.4V13.6" /></>,
  topics: <><path d="M2.4 4.2C2.4 3.2 3.2 2.4 4.2 2.4H11.8C12.8 2.4 13.6 3.2 13.6 4.2V9.4C13.6 10.4 12.8 11.2 11.8 11.2H6.6L3.6 13.6V11.2C2.9 11 2.4 10.3 2.4 9.4Z" /><path d="M5.2 5.6H10.8" /><path d="M5.2 8.2H8.6" /></>,
  calendar: <><rect x="2" y="3" width="12" height="11" rx="1.6" /><path d="M2 6.6H14" /><path d="M5.2 1.6V4.2" /><path d="M10.8 1.6V4.2" /><path d="M8 8.6V10.4L9.4 11.2" /></>,
  rail: <><rect x="1.8" y="2.4" width="12.4" height="11.2" rx="1.6" /><path d="M10 2.4V13.6" /></>,
  // The Develop sidebar's own: the left rail (show or hide the sidebar), a folder to add, view options
  side: <><rect x="1.8" y="2.4" width="12.4" height="11.2" rx="1.6" /><path d="M6 2.4V13.6" /></>,
  split: <><rect x="1.8" y="2.4" width="12.4" height="11.2" rx="1.6" /><path d="M8 2.4V13.6" /></>,
  folder: <path d="M1.8 4.2C1.8 3.5 2.3 3 3 3H6L7.4 4.6H13C13.7 4.6 14.2 5.1 14.2 5.8V12C14.2 12.7 13.7 13.2 13 13.2H3C2.3 13.2 1.8 12.7 1.8 12Z" />,
  folderAdd: <><path d="M1.8 4.2C1.8 3.5 2.3 3 3 3H6L7.4 4.6H13C13.7 4.6 14.2 5.1 14.2 5.8V12C14.2 12.7 13.7 13.2 13 13.2H3C2.3 13.2 1.8 12.7 1.8 12Z" /><path d="M8 7V11M6 9H10" /></>,
  sliders: <><path d="M2.5 4.5H8.8M12.2 4.5H13.5M2.5 11.5H3.8M7.2 11.5H13.5" /><circle cx="10.5" cy="4.5" r="1.7" /><circle cx="5.5" cy="11.5" r="1.7" /></>,
  queue: <><path d="M2.6 4H13.4" /><path d="M2.6 8H9.4" /><path d="M2.6 12H7.4" /><path d="M11.6 9.8V14" /><path d="M9.8 12.2L11.6 14L13.4 12.2" /></>,
  keyboard: <><rect x="1.6" y="3.6" width="12.8" height="8.8" rx="1.6" /><path d="M4.4 6.4H4.5M7 6.4H7.1M9.6 6.4H9.7M12 6.4H12.1M5 10H11" /></>,
  back: <path d="M10 3.4L5.8 7.6C5.6 7.8 5.6 8.2 5.8 8.4L10 12.6" />,
  update: <><circle cx="8" cy="8" r="6.3" /><path d="M8 11.2V5" /><path d="M5.4 7.4L8 4.8L10.6 7.4" /></>,
  refresh: <><path d="M13.2 8A5.2 5.2 0 1 1 11.6 4.3" /><path d="M11.9 1.9V4.6H9.2" /></>,
  group: <><circle cx="6" cy="5.6" r="2.4" /><path d="M1.8 13.4C1.8 11 3.7 9.4 6 9.4S10.2 11 10.2 13.4" /><path d="M10.4 3.4C11.7 3.6 12.6 4.6 12.6 5.8S11.7 8 10.4 8.2" /><path d="M11.8 9.8C13.3 10.3 14.2 11.6 14.2 13.4" /></>,
  branch: <><circle cx="4.5" cy="3.5" r="1.6" /><circle cx="4.5" cy="12.5" r="1.6" /><circle cx="11.5" cy="5.5" r="1.6" /><path d="M4.5 5.1V10.9" /><path d="M11.5 7.1C11.5 9.6 9.4 10.4 4.5 10.9" /></>,
  fork: <><circle cx="4.5" cy="3.2" r="1.6" /><circle cx="4.5" cy="12.8" r="1.6" /><circle cx="11.5" cy="3.2" r="1.6" /><path d="M4.5 4.8V11.2" /><path d="M11.5 4.8V6.4C11.5 8.2 10.1 9.2 8.3 9.2H6.6C5.4 9.2 4.5 10 4.5 11.2" /></>,
  goal: <><circle cx="8" cy="8" r="6.2" /><circle cx="8" cy="8" r="3.4" /><circle cx="8" cy="8" r=".7" fill="currentColor" /></>,
  shield: <><path d="M6.8 2.1C7.7 1.8 8.7 1.8 9.6 2.1L14.1 3.8V7.1C14.1 11.6 10.8 13.6 8.2 14.6C5.6 13.6 2.3 11.6 2.3 7.1V3.8L6.8 2.1Z" /><path d="M8.2 5.5V8.6" /><path d="M8.2 10.6V10.7" /></>,
  // The shell's rail (shell/Rail.tsx)
  menu: <><path d="M2.5 5.6H13.5" /><path d="M2.5 10.4H13.5" /></>,
  dashboard: <><rect x="1.8" y="2.6" width="7.2" height="4.6" rx="1.1" /><rect x="11.2" y="2.6" width="3" height="4.6" rx="1.1" /><rect x="1.8" y="9.4" width="3" height="4" rx="1.1" /><rect x="7" y="9.4" width="7.2" height="4" rx="1.1" /></>,
  store: <><path d="M3.2 5.4H12.8L13.5 13.4H2.5Z" /><path d="M5.6 7.2V4.6C5.6 3.2 6.6 2.2 8 2.2S10.4 3.2 10.4 4.6V7.2" /></>,
  screen: <><rect x="1.8" y="2.6" width="12.4" height="8.4" rx="1.4" /><path d="M8 11V13.6" /><path d="M5.2 13.6H10.8" /></>,
  grid: <><rect x="2.4" y="2.4" width="4.4" height="4.4" rx="1" /><rect x="9.2" y="2.4" width="4.4" height="4.4" rx="1" /><rect x="2.4" y="9.2" width="4.4" height="4.4" rx="1" /><rect x="9.2" y="9.2" width="4.4" height="4.4" rx="1" /></>,
  inbox: <><path d="M2.2 9L4 3.6C4.2 3 4.7 2.6 5.3 2.6H10.7C11.3 2.6 11.8 3 12 3.6L13.8 9V12C13.8 12.8 13.2 13.4 12.4 13.4H3.6C2.8 13.4 2.2 12.8 2.2 12Z" /><path d="M2.2 9H5.4L6.4 10.8H9.6L10.6 9H13.8" /></>,
  key: <><circle cx="5" cy="8" r="2.8" /><path d="M7.8 8H14" /><path d="M11.4 8V10.4" /><path d="M14 8V10.8" /></>,
  more: <><path d="M3.4 8H3.5" /><path d="M8 8H8.1" /><path d="M12.6 8H12.7" /></>,
  pin: <><path d="M5.4 2.4H10.6" /><path d="M6.4 2.4V6.6L4.2 9.4H11.8L9.6 6.6V2.4" /><path d="M8 9.4V14" /></>,
} satisfies Record<string, ReactNode>;
/** A glyph's name. */
export type GlyphName = keyof typeof GLYPHS;
export const Glyph = ({ name, className, size = 14, weight = 1.1 }: { name: GlyphName; className?: string; size?: number; weight?: number }) =>
  <svg className={className} width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={weight} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{GLYPHS[name]}</svg>;
