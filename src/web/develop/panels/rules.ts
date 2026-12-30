/**
 * The panels' rules without React (docs/develop.md#panels): paths between the repository's top and
 * the session's directory, the changed-file marks of the Files tab, the panel's width, a size in words.
 */

/** A path from the repository's top as a path in the session's directory (`prefix` is that directory from the top); null when it lies outside. */
export function inSession(prefix: string, path: string): string | null {
  if (!prefix) return path;
  return path.startsWith(`${prefix}/`) ? path.slice(prefix.length + 1) : null;
}

/** The files changed (paths in the session's directory) and every directory above one, for the tree's marks. */
export function changedMarks(prefix: string, changed: string[]): { files: Set<string>; dirs: Set<string> } {
  const files = new Set<string>();
  const dirs = new Set<string>();
  for (const p of changed) {
    const rel = inSession(prefix, p);
    if (rel === null) continue;
    files.add(rel);
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
  }
  return { files, dirs };
}

export const PANEL_WIDTH = { min: 300, max: 900, initial: 380 } as const;

/** The panel's width kept within its bounds and at most `share` of the page's. */
export function clampWidth(w: number, page: number, share = 0.6): number {
  const max = Math.max(PANEL_WIDTH.min, Math.min(PANEL_WIDTH.max, Math.floor(page * share)));
  return Math.round(Math.min(max, Math.max(PANEL_WIDTH.min, Number.isFinite(w) ? w : PANEL_WIDTH.initial)));
}

/** A byte count in words: 812 B, 14.2 KB, 3.1 MB. */
export function sizeWords(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1023.5 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`; // above it rounds to 1024 KB
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** The text a "run in terminal" types: one line, never a newline that would run it. */
export function typedCommand(command: string): string {
  return command.replace(/\r?\n+$/, "").replace(/\r?\n/g, " ");
}
