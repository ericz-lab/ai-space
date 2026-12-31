import { stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { closedNote, lookAt, pathIn, shellDir, shownPath } from "../files.ts";
import { slashed } from "../shell-path.ts";
import type { ToolContext, ToolOutcome } from "../types.ts";
import { type Found, pathMatcher, walk } from "../walk.ts";
import { defineTool, failed } from "./define.ts";

const MAX_FILES = 100;

/** `/work/src/**\/*.ts` is the pattern `**\/*.ts` in `/work/src`. */
function split(pattern: string): { base: string; rest: string } {
  const parts = pattern.split("/"), at = parts.findIndex((p) => /[*?[{]/.test(p));
  const cut = at < 0 ? parts.length - 1 : at;
  const base = parts.slice(0, cut).join("/");
  // `C:` alone is wherever that drive was last.
  return { base: !base || (parts[0] === base && base.endsWith(":")) ? `${base}/` : base, rest: parts.slice(cut).join("/") || "*" };
}

async function glob(given: string, dir: string | undefined, ctx: ToolContext): Promise<ToolOutcome> {
  let root = dir === undefined ? shellDir(ctx) : pathIn(ctx, dir), pattern = slashed(given.trim());
  if (isAbsolute(pattern) || pattern.startsWith("~")) {
    const { base, rest } = split(pattern);
    root = pathIn(ctx, base);
    pattern = rest;
  }
  while (pattern.startsWith("../")) {
    root = join(root, "..");
    pattern = pattern.slice(3);
  }
  const info = await lookAt(ctx, root);
  if (typeof info === "string") return failed(info);
  if (!info.isDirectory()) return failed(`${root} is a file. Give Glob a directory as path, or Read the file.`);
  // Without `**` the pattern says how deep it looks, and a directory is an answer too: that is how one is listed.
  const dirs = !pattern.includes("**");
  const pick = (found: Found[], match: (path: string) => boolean) => found.filter((f) => (dirs || f.kind !== "dir") && match(f.path));
  const seen = await walk(root, { signal: ctx.signal });
  let hits = pick(seen.found, pathMatcher(root, pattern)), note = "", { cut, closed } = seen;
  if (!hits.length && !pattern.includes("/")) {
    hits = pick(seen.found, pathMatcher(root, pattern, true));
    if (hits.length) note = `Nothing fits "${pattern}" in ${root} itself; these are in directories below it.`;
  }
  if (!hits.length) {
    const all = await walk(root, { signal: ctx.signal, all: true, maxMs: 5000 });
    hits = pick(all.found, pathMatcher(root, pattern, !pattern.includes("/")));
    cut ||= all.cut;
    closed = all.closed;
    if (hits.length) note = "Only files that .gitignore leaves out fit.";
  }
  // What is below them is no part of the list of one directory.
  const shut = hits.length && !pattern.includes("/") && !note ? "" : closedNote(ctx, closed);
  if (!hits.length) return { content: `No file fits "${pattern}" in ${root}.${cut ? " The directory is too large to search whole; give a path further down." : ' Try a wider pattern, such as "**/*name*".'}${shut && ` ${shut}`}`, detail: { numFiles: 0, filenames: [] } };
  const timed = await Promise.all(hits.slice(0, 5000).map(async (f) => ({ ...f, at: await stat(f.path).then((s) => s.mtimeMs, () => 0) })));
  timed.sort((a, b) => b.at - a.at || (a.path < b.path ? -1 : 1));
  const names = timed.slice(0, MAX_FILES).map((f) => shownPath(ctx, f.path) + (f.kind === "dir" ? "/" : ""));
  const more = hits.length > names.length ? `The ${names.length} newest of ${hits.length}. Use a narrower pattern or path to see the others.` : "";
  const notes = [note, more, cut ? "The directory is too large to search whole, so files may be missing here." : "", shut].filter(Boolean).join(" ");
  return { content: `${names.join("\n")}${notes ? `\n\n[${notes}]` : ""}`, detail: { numFiles: hits.length, filenames: names } };
}

export const globTool = defineTool({
  name: "Glob",
  description: `Finds files by name, newest first.
- Patterns: "**/*.ts" (any depth), "src/**/*.{ts,tsx}", "*config*" (this directory only), "*" (lists a directory).
- Files that .gitignore leaves out, .git and node_modules are skipped, unless path is inside them.
- To search in the text of files, use Grep. Use this instead of find or ls in Bash.`,
  params: {
    pattern: { type: "string", required: true, about: 'The pattern, such as "**/*.test.ts".', also: ["glob", "glob_pattern", "query"] },
    path: { type: "string", about: "The directory to look in. Leave it out for the working directory.", also: ["directory", "dir", "target_directory"] },
  },
  parallel: true,
  access(input, ctx) {
    const pattern = slashed(input.pattern.trim());
    if (isAbsolute(pattern) || pattern.startsWith("~")) return { kind: "read", paths: [pathIn(ctx, split(pattern).base)] };
    const up = /^(?:\.\.\/)*/.exec(pattern)![0];
    return { kind: "read", paths: [join(input.path === undefined ? shellDir(ctx) : pathIn(ctx, input.path), up)] };
  },
  run: (input, ctx) => glob(input.pattern, input.path, ctx),
});
