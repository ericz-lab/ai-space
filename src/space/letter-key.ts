/**
 * The letter of a key press, for a shortcut (⌘K, Alt+N), in lower case; "" when it has none. The letter printed on
 * the key where it can be known, else the one at that place of a US keyboard: a Russian or Greek layout prints none a
 * shortcut could name, and Option on a Mac makes another character of it (`å`, `Dead`). `printed`: what the layout
 * prints on each key, by its code, where the browser says so. Shared by the panel and the frames in it. Pure, and it
 * names nothing outside itself: a component's frame gets it as text (components/frame.ts).
 */
export function letterOf(e: { key: string; code: string; altKey: boolean }, printed?: ReadonlyMap<string, string>): string {
  const latin = (s: string | undefined) => (s && /^[a-z]$/i.test(s) ? s.toLowerCase() : "");
  const sign = (s: string | undefined) => !!s && /^[!-~]$/.test(s);
  if (latin(e.key)) return latin(e.key);
  // A Latin layout with a comma where a US keyboard has a letter (Dvorak) means the comma. With Alt it may be made of any key.
  if (!e.altKey && sign(e.key)) return "";
  const own = printed?.get(e.code);
  if (latin(own) || sign(own)) return latin(own);
  return latin(/^Key([A-Z])$/.exec(e.code)?.[1]);
}
