/**
 * The page kinds, server side. To add a kind: write `<id>/index.ts` here exporting a `Kind`
 * and list it in all.ts (one line). Its web side is listed in src/web/pages/kinds/all.ts.
 */
import { BASE_ERROR_TEXT } from "../errors.ts";
import * as all from "./all.ts";
import type { Kind } from "./types.ts";

/** Highest precedence first. */
export const KINDS: readonly Kind[] = (Object.values(all) as Kind[]).sort((a, b) => b.precedence - a.precedence);

export type { Kind } from "./types.ts";

/** The kind of a set of root paths: the highest-precedence marker present; null when there is none. */
export function kindOf(has: (path: string) => boolean): Kind | null {
  return KINDS.find((k) => has(k.marker)) ?? null;
}

export function kindById(id: string): Kind {
  return KINDS.find((k) => k.id === id) ?? KINDS.find((k) => k.id === "page")!;
}

/** SQL for a version row's kind from its file map (`v.files` JSON; a quoted root key is unique). */
export function kindSql(files = "v.files"): string {
  const marked = KINDS.filter((k) => k.id !== "page");
  if (!marked.length) return "'page'";
  return `CASE ${marked.map((k) => `WHEN instr(${files}, '${JSON.stringify(k.marker).replace(/'/g, "''")}:') > 0 THEN '${k.id}'`).join(" ")} ELSE 'page' END`;
}

/** What a page's root may hold, from the kinds: "index.html (page), canvas.json (design)". */
export const MARKERS_TEXT = [...KINDS].reverse().map((k) => `${k.marker} (${k.name})`).join(", ");

/** English text for every error code, the kinds' included (the CLI and logs; the page has its own). */
export const ERROR_TEXT: Record<string, string> = Object.assign({}, BASE_ERROR_TEXT, ...KINDS.map((k) => k.errors ?? {}), {
  no_index: `a page needs one of these at its root: ${MARKERS_TEXT}`,
});
