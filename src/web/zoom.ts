/**
 * The page's own zoom, which the shell's text size sets on the document (shell/interface.css). A pointer,
 * `getBoundingClientRect()` and the window count in the screen's pixels; a style, `offsetWidth` and
 * `clientWidth` in the page's, which are this many of those.
 */
export const pageZoom = (): number => (typeof document === "undefined" ? 1 : Number(getComputedStyle(document.documentElement).zoom) || 1);
