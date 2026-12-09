/**
 * The plain kind: a page with index.html at its root, served as it is. Nothing to check beyond what
 * every upload gets, no viewer of its own (the app shows it in one frame), no parts.
 */
import type { Kind } from "./types.ts";

export const page: Kind = {
  id: "page",
  name: "page",
  marker: "index.html",
  precedence: 0,
  rootFiles: "index.html",
};
