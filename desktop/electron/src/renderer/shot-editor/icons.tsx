/** The screenshot editor's toolbar icons (index.tsx): inline SVG, 18 px, drawn in the button's colour. */
import type { ReactNode } from "react";
import type { Tool } from "../../shared/shot-editor.ts";

const Svg = ({ children, size = 18 }: { children: ReactNode; size?: number }) => (
  <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
    {children}
  </svg>
);

export const TOOL_ICONS: Record<Tool, () => ReactNode> = {
  select: () => (
    <Svg>
      <path d="M5.5 3.5l12 7.2-5.3 1.3 3.2 6-2.4 1.3-3.2-6-4.3 3.6z" />
    </Svg>
  ),
  rect: () => (
    <Svg>
      <rect x="4" y="5.5" width="16" height="13" rx="1.5" />
    </Svg>
  ),
  ellipse: () => (
    <Svg>
      <ellipse cx="12" cy="12" rx="8.5" ry="6.5" />
    </Svg>
  ),
  arrow: () => (
    <Svg>
      <path d="M5 19L18.5 5.5" />
      <path d="M10 5h9v9" />
    </Svg>
  ),
  line: () => (
    <Svg>
      <path d="M5 19L19 5" />
    </Svg>
  ),
  pen: () => (
    <Svg>
      <path d="M4 20l1-4.5L16 4.5a2.1 2.1 0 013 3L8 18.5z" />
      <path d="M14 6.5l3 3" />
    </Svg>
  ),
  marker: () => (
    <Svg>
      <path d="M9 15l-2.5 2.5v2h4L13 17" />
      <path d="M9 15l8.5-9.5a2 2 0 012.8 2.8L13 17z" />
      <path d="M3.5 21h17" strokeWidth="2.4" opacity="0.45" />
    </Svg>
  ),
  text: () => (
    <Svg>
      <path d="M5 6.5V5h14v1.5" />
      <path d="M12 5v14" />
      <path d="M9 19h6" />
    </Svg>
  ),
  mosaic: () => (
    <Svg>
      <rect x="4" y="4" width="16" height="16" rx="2" />
      <path d="M4 9.3h16M4 14.6h16M9.3 4v16M14.6 4v16" strokeWidth="1.2" />
      <rect x="9.3" y="4" width="5.3" height="5.3" fill="currentColor" stroke="none" />
      <rect x="4" y="9.3" width="5.3" height="5.3" fill="currentColor" stroke="none" />
      <rect x="14.6" y="9.3" width="5.4" height="5.3" fill="currentColor" stroke="none" />
      <rect x="9.3" y="14.6" width="5.3" height="5.4" fill="currentColor" stroke="none" />
    </Svg>
  ),
  step: () => (
    <Svg>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M10.4 9.4L12.6 8v8.2" />
    </Svg>
  ),
  crop: () => (
    <Svg>
      <path d="M7 3v14h14" />
      <path d="M3 7h14v14" />
    </Svg>
  ),
};

export const Undo = () => (
  <Svg>
    <path d="M9 14L4 9l5-5" />
    <path d="M4 9h10.5a5.5 5.5 0 010 11H11" />
  </Svg>
);
export const Redo = () => (
  <Svg>
    <path d="M15 14l5-5-5-5" />
    <path d="M20 9H9.5a5.5 5.5 0 000 11H13" />
  </Svg>
);
export const Trash = () => (
  <Svg>
    <path d="M4.5 7h15" />
    <path d="M9.5 7V4.5h5V7" />
    <path d="M6.5 7l1 13h9l1-13" />
  </Svg>
);
export const Close = () => (
  <Svg size={16}>
    <path d="M6 6l12 12M18 6L6 18" />
  </Svg>
);
export const Copy = () => (
  <Svg size={15}>
    <rect x="8.5" y="8.5" width="11.5" height="11.5" rx="2" />
    <path d="M15.5 8.5V6a2 2 0 00-2-2H6a2 2 0 00-2 2v7.5a2 2 0 002 2h2.5" />
  </Svg>
);
export const Save = () => (
  <Svg size={15}>
    <path d="M12 4v11" />
    <path d="M7.5 10.5L12 15l4.5-4.5" />
    <path d="M5 19.5h14" />
  </Svg>
);
export const Send = () => (
  <Svg size={15}>
    <path d="M4 8h3l1.6-2.4h6.8L17 8h3v11H4z" />
    <circle cx="12" cy="13.2" r="3.4" />
  </Svg>
);
