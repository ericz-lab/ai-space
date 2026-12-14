// AGENTS.md is loaded by every coding agent at the start of every session, so it stays short: its
// Repository Map has one line per directory and the file-by-file detail lives in
// docs/repository-map.md. This test keeps both true to the tree, so neither drifts silently.
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSyncSteady } from "../src/space/testing.ts";

const ROOT = resolve(import.meta.dir, "..");
/** The hard limit on AGENTS.md; the aim is 8 KB. Move detail into docs/ rather than raising it. */
const AGENTS_MAX_BYTES = 12 * 1024;

const agents = await Bun.file(join(ROOT, "AGENTS.md")).text();
const repoMap = await Bun.file(join(ROOT, "docs/repository-map.md")).text();

/** Committed files, or null outside a git checkout (an exported tree). */
function trackedFiles(): string[] | null {
  const r = spawnSyncSteady(["git", "ls-files", "-z"], { cwd: ROOT });
  if (r.exitCode !== 0) return null;
  return r.stdout.toString().split("\0").filter(Boolean);
}
const tracked = trackedFiles();

/** The lines of AGENTS.md's Repository Map section: `- \`path\` - what it is; docs/x.md`. */
function mapLines(md: string): string[] {
  const lines = md.split("\n");
  const start = lines.indexOf("## Repository Map");
  if (start < 0) return [];
  const end = lines.findIndex((l, i) => i > start && l.startsWith("## "));
  return lines.slice(start + 1, end < 0 ? undefined : end).filter((l) => l.startsWith("- `"));
}

/** The path each map line is for. */
function mapPaths(md: string): string[] {
  return mapLines(md).map((l) => l.match(/^- `([^`]+)`/)![1]!);
}

const CODE = /\.(ts|tsx|js|jsx|css|py|swift|kt|sh)$/;

/** Directories that must have a map line: top level, and the folders of src/space, src/cli and src/web that hold code. */
function requiredDirs(files: string[]): string[] {
  const dirs = new Set<string>();
  for (const f of files) {
    const parts = f.split("/");
    if (parts.length > 1) dirs.add(`${parts[0]}/`);
    const [a, b, c] = parts;
    if (a === "src" && (b === "space" || b === "cli") && parts.length > 3) dirs.add(`src/${b}/${c}/`);
    if (a === "src" && b === "web" && parts.length > 3 && CODE.test(f)) dirs.add(`src/web/${c}/`);
  }
  return [...dirs].sort();
}

/**
 * Repository paths a text names: `docs/x.md` and `mobile/ios/README.md` anywhere, and backticked
 * paths that start with a top-level directory. Placeholders (`<app>`, `*`, `$X`) and anchors are left out.
 */
function namedPaths(text: string, topDirs: string[]): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(/(?<![\w./-])((?:docs|[\w-]+\/[\w./-]*)\/[\w.-]+\.md)\b/g)) found.add(m[1]!);
  for (const m of text.matchAll(/`([^`\s]+)`/g)) {
    const t = m[1]!.replace(/#.*$/, "").replace(/[.,:;]+$/, "");
    if (/[<>*{}$%~\\]|^\/|:\/\//.test(t)) continue;
    if (topDirs.some((d) => t.startsWith(d))) found.add(t);
  }
  return [...found].sort();
}

describe("AGENTS.md", () => {
  test(`stays under ${AGENTS_MAX_BYTES} bytes`, () => {
    expect(Buffer.byteLength(agents)).toBeLessThanOrEqual(AGENTS_MAX_BYTES);
  });

  test("its Repository Map has a line for every directory", () => {
    if (!tracked) return;
    const listed = new Set(mapPaths(agents));
    expect(listed.size).toBeGreaterThan(0);
    expect(requiredDirs(tracked).filter((d) => !listed.has(d))).toEqual([]);
  });

  test("its Repository Map names only paths that exist", () => {
    const top = tracked ? requiredDirs(tracked).filter((d) => d.split("/").length === 2) : [];
    const missing = [...mapPaths(agents), ...namedPaths(mapLines(agents).join("\n"), top)].filter((p) => !existsSync(join(ROOT, p)));
    expect(missing).toEqual([]);
  });
});

/** docs/repository-map.md as sections: each `### path` heading with the text under it. */
function sections(md: string): { heading: string; body: string }[] {
  return md.split(/^### /m).slice(1).map((part) => {
    const nl = part.indexOf("\n");
    return { heading: part.slice(0, nl).trim(), body: part.slice(nl + 1) };
  });
}

/** Whether a path a section names exists: from the root, from the section's directory, or below it. */
function exists(path: string, heading: string): boolean {
  if (existsSync(join(ROOT, path))) return true;
  if (heading.endsWith("/") && existsSync(join(ROOT, heading, path))) return true;
  const within = tracked?.filter((f) => f.startsWith(heading)) ?? [];
  return within.some((f) => f.endsWith(`/${path}`) || (path.endsWith("/") && f.includes(`/${path}`)));
}

/**
 * Source files a section names by their bare name (`contract.ts`). They may sit anywhere below the
 * section's directory, so this only proves a file of that name is still in the tree: a rename or a
 * removal shows. Configuration and generated files (`runtimes.yaml`, `payload.json`) are not checked.
 */
function namedFiles(text: string): string[] {
  return [...new Set([...text.matchAll(/`([\w.-]+\.(?:ts|tsx|css|swift|kt|py|sh|html))`/g)].map((m) => m[1]!))].sort();
}

describe("docs/repository-map.md", () => {
  const parts = sections(repoMap);
  const top = tracked ? requiredDirs(tracked).filter((d) => d.split("/").length === 2) : [];

  test("has a section for every line of AGENTS.md's map", () => {
    const headings = parts.map((p) => p.heading);
    // A line is covered by its own section, its parent's (src/web/ for src/web/pets/) or its children's (mobile/).
    const covered = (p: string) => headings.some((h) => h === p || p.startsWith(h) || h.startsWith(p));
    expect(mapPaths(agents).filter((p) => !covered(p))).toEqual([]);
  });

  test("names only paths that exist", () => {
    // Each heading is a path, except the ignored folder that exists only on a running machine.
    const ignored = new Set(["data/"]);
    const missing: string[] = [];
    for (const { heading, body } of parts) {
      if (!ignored.has(heading) && !existsSync(join(ROOT, heading))) missing.push(heading);
      for (const p of namedPaths(body, top)) if (!exists(p, heading)) missing.push(`${heading}: ${p}`);
      if (tracked) for (const f of namedFiles(body)) if (!tracked.some((t) => t === f || t.endsWith(`/${f}`))) missing.push(`${heading}: ${f}`);
      // The docs sections are the index of the docs: a doc they list by its bare name is in that folder.
      if (heading.startsWith("docs/")) for (const m of body.matchAll(/`([\w-]+\.md)`/g)) if (!existsSync(join(ROOT, heading, m[1]!))) missing.push(`${heading}: ${m[1]}`);
    }
    expect(missing).toEqual([]);
  });

  test("names every doc, and every source file of a folder it has a section for", () => {
    if (!tracked) return;
    const byHeading = new Map(parts.map((p) => [p.heading, p.body]));
    const unnamed = mustBeNamed(tracked, new Set(byHeading.keys())).filter((f) => {
      if (byHeading.has(f)) return false; // a file with a section of its own (src/space/config.ts)
      const body = byHeading.get(f.slice(0, f.lastIndexOf("/") + 1)) ?? "";
      return !body.includes(`\`${f.slice(f.lastIndexOf("/") + 1)}\``) && !body.includes(f);
    });
    expect(unnamed).toEqual([]);
  });
});

/**
 * The files docs/repository-map.md must name one by one, each in the section of its own folder (by its
 * bare name, `api.ts`, or its path) or in a section of its own: every doc under docs/ (those sections
 * are the only complete index of them), and every source file of src/cli/, src/space/ and src/web/
 * whose folder has a section. A folder without one (src/web/pages/kinds/, src/space/develop/fixtures/)
 * is described as a whole in its parent's section, so its files are not listed. Tests (`*.test.ts`)
 * are left out: a section names the tests worth knowing, not every one.
 */
function mustBeNamed(files: string[], headings: Set<string>): string[] {
  const source = /\.(ts|tsx|css|py|swift|html)$/;
  return files.filter((f) => {
    const dir = f.slice(0, f.lastIndexOf("/") + 1);
    if (f.startsWith("docs/")) return f.endsWith(".md");
    if (!/^src\/(cli|space|web)\//.test(f) || !source.test(f) || /\.test\.tsx?$/.test(f)) return false;
    return headings.has(dir);
  });
}
