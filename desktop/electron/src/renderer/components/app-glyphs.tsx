/**
 * The 应用 page's glyphs (apps-glyph.html, the ink variant): one 24-unit line drawing per app,
 * keyed by the app's id as `/api/apps` lists it (checked against this Mac's Space). An app without
 * one shows its own icon. Copied from the design's board; keep them in step with it.
 */
import type { CSSProperties, ReactNode } from "react";

/** Parts that hide a line under them take the ground they sit on (the hover wash too, apps-glyph.css). */
const UNDER: CSSProperties = { fill: "var(--ag-under, var(--bg))" };

const PATHS: Record<string, ReactNode> = {
  "ai-usage": (
    <>
      <path d="M4 20h16M7.5 16.5v-4.5M12 16.5V6.5M16.5 16.5V9.5"/>
    </>
  ),
  "cubby": (
    <>
      <rect x="4" y="4" width="7" height="7" rx="1.5"/><circle cx="16.5" cy="7.5" r="3.5"/><path d="M7.5 13.2l3.6 6.3H3.9z"/><path d="M16.5 13l3.5 3.5-3.5 3.5-3.5-3.5z"/>
    </>
  ),
  "decree": (
    <>
      <path d="M5 4.5h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-8l-4.5 3.5v-3.5H5a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2z"/><path d="M8.5 9.5v3M11 8v6M13.5 9v4M16 10.25v1.5"/>
    </>
  ),
  "ai-design": (
    <>
      <rect x="3" y="4" width="15" height="11.5" rx="2"/><path d="M6.5 8h5M6.5 11h3"/><path d="M13.5 12.5l7 2.6-3 1.2-1.3 3z" style={UNDER}/>
    </>
  ),
  "hive": (
    <>
      <path d="M8.40 4.50L11.78 6.45L11.78 10.35L8.40 12.30L5.02 10.35L5.02 6.45zM15.60 4.50L18.98 6.45L18.98 10.35L15.60 12.30L12.22 10.35L12.22 6.45zM12.00 10.70L15.38 12.65L15.38 16.55L12.00 18.50L8.62 16.55L8.62 12.65z"/>
    </>
  ),
  "minigame-forge": (
    <>
      <path d="M7 7.5h10a4 4 0 0 1 4 4v2a3 3 0 0 1-5.3 1.9L14.5 14h-5l-1.2 1.4A3 3 0 0 1 3 13.5v-2a4 4 0 0 1 4-4z"/><path d="M7.5 9.75v3.5M5.75 11.5h3.5"/><circle cx="15.5" cy="10.5" r=".6" fill="currentColor"/><circle cx="17.5" cy="12.5" r=".6" fill="currentColor"/>
    </>
  ),
  "model-watch": (
    <>
      <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/>
    </>
  ),
  "channels-desk": (
    <>
      <rect x="6.5" y="2.5" width="11" height="19" rx="2.5"/><path d="M10.5 9.25v5.5l4.25-2.75z"/><path d="M11 18.5h2"/>
    </>
  ),
  "persona-dial": (
    <>
      <path d="M5 4v16M12 4v16M19 4v16"/><circle cx="5" cy="14.5" r="2" style={UNDER}/><circle cx="12" cy="8.5" r="2" style={UNDER}/><circle cx="19" cy="15.5" r="2" style={UNDER}/>
    </>
  ),
  "r2-monitor": (
    <>
      <ellipse cx="12" cy="6" rx="7" ry="2.5"/><path d="M5 6v12c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5V6"/><path d="M5 12c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5"/>
    </>
  ),
  "space-ops": (
    <>
      <rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8.5 20.5h7M12 17v3.5"/><path d="M6 10.5h2.5l1.5-3 2.5 6 1.5-3H18"/>
    </>
  ),
  "task-shelf": (
    <>
      <circle cx="12" cy="12.5" r="8"/><path d="M12 8.5v4l2.8 1.8M9.5 2.5h5"/>
    </>
  ),
  "ai-todo": (
    <>
      <rect x="4" y="4" width="16" height="16" rx="3.5"/><path d="M8.5 12.2l2.4 2.4 4.6-5"/>
    </>
  ),
  "wpages": (
    <>
      <path d="M12 20.5H5.5v-17H13l4.5 4.5v2.5"/><path d="M13 3.5V8h4.5"/><path d="M8.5 11h4M8.5 14h2.5"/><path d="M14 20.5l.5-2.5 5-5 2 2-5 5z"/>
    </>
  ),
};

/** The glyph of an app, or null when the design has none for it. */
export function AppGlyph({ id }: { id: string }) {
  const p = PATHS[id];
  if (!p) return null;
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {p}
    </svg>
  );
}

export const hasGlyph = (id: string) => id in PATHS;

/** 加一个: a plain plus in the same drawing. */
export const AddGlyph = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 5v14M5 12h14" />
  </svg>
);
