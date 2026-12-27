/**
 * The built-in agents' marks, one line drawing each on a 64 px grid, in the colour of what they stand
 * on (`currentColor`). They differ by shape and never by hue: colour is left for what a person can
 * press and for what waits for them (docs/design-guidelines.md#42-rules). Pure, so the panel draws
 * them as text-coloured icons and builtin-avatars.ts serves them as pictures.
 */
export const BUILTIN_MARKS: Readonly<Record<string, string>> = {
  // A star.
  assistant: '<path d="M32 12Q35 29 52 32Q35 35 32 52Q29 35 12 32Q29 29 32 12Z" fill="currentColor"/>',
  // A compass: which way each order goes.
  director: '<circle cx="32" cy="32" r="17"/><path d="M39.5 24.5L35 35L24.5 39.5L29 29Z" fill="currentColor" stroke-width="2"/>',
  // A wrench.
  engineer: '<path d="M43.7 17.3A10.5 10.5 0 0 0 30.6 30.6L17.7 43.5A4.8 4.8 0 0 0 24.5 50.3L37.4 37.4A10.5 10.5 0 0 0 50.7 24.3L44.6 30.4L38.6 29.4L37.6 23.4Z"/>',
  // A plaster.
  "ui-fixer": '<g transform="rotate(-45 32 32)"><rect x="12" y="23" width="40" height="18" rx="9"/><path d="M25 23V41M39 23V41"/></g><path d="M32 29V29.02M32 35V35.02" stroke-width="4"/>',
  // A pencil.
  "page-editor": '<path d="M17 47L19.5 36.5L40 16A4.6 4.6 0 0 1 46.6 16L48 17.4A4.6 4.6 0 0 1 48 24L27.5 44.5ZM36 20L44 28"/>',
  // A pulse.
  operator: '<path d="M11 33H21L27 18L36 46L42 33H53"/>',
  // Layers: what the apps stand on.
  "platform-engineer": '<path d="M32 13L52 24L32 35L12 24ZM12 33L32 44L52 33M12 42L32 53L52 42"/>',
  // Code.
  developer: '<path d="M23 22L13 32L23 42M41 22L51 32L41 42M35.5 18L28.5 46"/>',
};

/** The built-in agent whose own picture `icon` is, here or on another machine; an icon pack's picture is not. */
export const markOfIcon = (icon: string | null | undefined): string | undefined => {
  const name = icon === "/assistant.svg" ? "assistant" : /\/agents\/space\/([a-z-]+)\/avatar(?:\?|$)/.exec(icon ?? "")?.[1];
  return name && Object.hasOwn(BUILTIN_MARKS, name) ? name : undefined;
};
