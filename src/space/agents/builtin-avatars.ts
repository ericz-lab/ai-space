import { ASSISTANT_NAME, DEVELOPER_NAME, DIRECTOR_NAME, ENGINEER_NAME, FIXER_NAME, PAGE_EDITOR_NAME } from "./builtin.ts";

/**
 * The built-in agents' own pictures, one family: a calm colour and one white glyph that still reads at
 * 22 px in a circle. They are served where an app's agent has its avatar (`/api/agents/space/<name>/avatar`,
 * panel/api.ts), so a hub shows a peer's the same way; an icon pack still replaces them. Space
 * Assistant's is also the file `/assistant.svg` (src/web/public/), which the panel shows by itself.
 */

const MARKS: Record<string, { ground: string; glyph: string }> = {
  // A star.
  [ASSISTANT_NAME]: { ground: "#4263c4", glyph: '<path d="M32 12Q35 29 52 32Q35 35 32 52Q29 35 12 32Q29 29 32 12Z" fill="#fff"/>' },
  // A compass: which way each order goes.
  [DIRECTOR_NAME]: { ground: "#665394", glyph: '<circle cx="32" cy="32" r="17"/><path d="M39.5 24.5L35 35L24.5 39.5L29 29Z" fill="#fff" stroke-width="2"/>' },
  // A wrench.
  [ENGINEER_NAME]: { ground: "#2b7575", glyph: '<path d="M43.7 17.3A10.5 10.5 0 0 0 30.6 30.6L17.7 43.5A4.8 4.8 0 0 0 24.5 50.3L37.4 37.4A10.5 10.5 0 0 0 50.7 24.3L44.6 30.4L38.6 29.4L37.6 23.4Z"/>' },
  // A plaster.
  [FIXER_NAME]: { ground: "#b05a52", glyph: '<g transform="rotate(-45 32 32)"><rect x="12" y="23" width="40" height="18" rx="9"/><path d="M25 23V41M39 23V41"/></g><path d="M32 29V29.02M32 35V35.02" stroke-width="4"/>' },
  // A pencil.
  [PAGE_EDITOR_NAME]: { ground: "#9a6b26", glyph: '<path d="M17 47L19.5 36.5L40 16A4.6 4.6 0 0 1 46.6 16L48 17.4A4.6 4.6 0 0 1 48 24L27.5 44.5ZM36 20L44 28"/>' },
  // Code.
  [DEVELOPER_NAME]: { ground: "#526277", glyph: '<path d="M23 22L13 32L23 42M41 22L51 32L41 42M35.5 18L28.5 46"/>' },
};

/** A built-in agent's picture as an SVG document; undefined for a name that is none. */
export function builtinAvatar(name: string): string | undefined {
  const mark = MARKS[name];
  return mark && `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="${mark.ground}"/><g fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round" stroke-linejoin="round">${mark.glyph}</g></svg>\n`;
}
