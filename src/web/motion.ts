/** Whether the person asked the system for less motion; false where there is no `matchMedia` (tests, a worker). */
export const reducedMotion = (): boolean => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/** How a scroll the panel starts itself should move: at once when the person asked for less motion. */
export const scrollBehavior = (): ScrollBehavior => (reducedMotion() ? "auto" : "smooth");
