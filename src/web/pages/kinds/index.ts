/**
 * The page kinds in the app page. To add a kind: write web/kinds/<id>/index.ts exporting a
 * `WebKind` and list it in all.ts (one line); its server side is listed in src/kinds/all.ts.
 */
import * as all from "./all.ts";
import type { WebKind } from "./types.ts";

export const WEB_KINDS: readonly WebKind[] = Object.values(all) as WebKind[];

export function webKind(id: string): WebKind {
  return WEB_KINDS.find((k) => k.id === id) ?? WEB_KINDS.find((k) => k.id === "page")!;
}
