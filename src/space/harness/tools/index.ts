import type { Tool } from "../types.ts";

/** The tools every agent of the harness starts from: files, search, commands and web pages. */
export function baseTools(): Tool[] {
  return [];
}
