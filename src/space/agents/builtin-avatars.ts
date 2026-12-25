import { BUILTIN_MARKS } from "./builtin-marks.ts";

/**
 * The built-in agents' marks as pictures, white on one warm ink that is the same for all of them. They
 * are served where an app's agent has its avatar (`/api/agents/space/<name>/avatar`, panel/api.ts), so a
 * hub shows a peer's the same way; an icon pack still replaces them. Space Assistant's is also the file
 * `/assistant.svg` (src/web/public/), which the panel shows by itself.
 */
const GROUND = "#5d574c";

/** A built-in agent's picture as an SVG document; undefined for a name that is none. */
export function builtinAvatar(name: string): string | undefined {
  const mark = Object.hasOwn(BUILTIN_MARKS, name) ? BUILTIN_MARKS[name] : undefined;
  return mark && `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="${GROUND}"/><g color="#fff" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round">${mark}</g></svg>\n`;
}
