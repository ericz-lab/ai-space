/**
 * Document pages: a page whose root has `doc.json` is a document read in tabs, each tab one
 * Markdown file of the page.
 *
 * ```json
 * {
 *   "title": "Shift planner v2",
 *   "subtitle": "Design and rollout",
 *   "author": "Store systems team",
 *   "date": "2026-11-25",
 *   "tabs": [
 *     { "id": "overview", "title": "Overview", "file": "overview.md" },
 *     { "id": "design", "title": "Design", "file": "tabs/design.md" }
 *   ]
 * }
 * ```
 *
 * `title` and `tabs` are required; of each tab `id` (stable: comments are pinned to it), with
 * `title` defaulting to the id and `file` to `<id>.md`. Pure: the server validates with it, and
 * both viewers resolve links and images with it.
 */
import { PageError } from "../../errors.ts";

export type DocTab = { id: string; title: string; file: string };
export type Doc = { title: string; subtitle?: string; author?: string; date?: string; tabs: DocTab[] };
/** What the viewers get: the doc with each tab's Markdown. */
export type DocView = Omit<Doc, "tabs"> & { tabs: (DocTab & { md: string })[] };

export const DOC_FILE = "doc.json";
export const MAX_TABS = 40;
/** One tab's Markdown at most (bytes). */
export const MAX_TAB_BYTES = 1_000_000;
const ID = /^[A-Za-z0-9_-]{1,40}$/;

const bad = (detail: string) => new PageError("docs_invalid", 400, detail);
const str = (v: unknown, n: number): string | undefined => (typeof v === "string" && v.trim() ? v.trim().slice(0, n) : undefined);

/** A path inside the page from `base` (a folder, "" for the root) and a relative href; null when it leaves the page. */
export function joinPath(base: string, rel: string): string | null {
  const out = rel.startsWith("/") ? [] : base.split("/").filter(Boolean);
  for (const s of rel.replace(/\\/g, "/").split("/")) {
    if (s === "" || s === ".") continue;
    if (s === "..") {
      if (!out.length) return null;
      out.pop();
    } else out.push(s);
  }
  return out.join("/");
}

/** The folder of a file in the page ("" at the root). */
export const dirOf = (file: string) => (file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "");

function tabFile(v: unknown, id: string): string {
  const raw = v === undefined ? `${id}.md` : v;
  if (typeof raw !== "string" || !raw.trim()) throw bad(`tab ${id}: file`);
  const path = joinPath("", raw.trim().replace(/^\.\//, ""));
  if (!path || raw.trim().split(/[\\/]/).includes("..")) throw bad(`tab ${id}: file ${raw}`);
  if (!/\.(md|markdown)$/i.test(path)) throw bad(`tab ${id}: ${path} is not a Markdown file (.md)`);
  return path;
}

/** Reads and checks `doc.json`; `size` gives a file's bytes (undefined: the page has no such file). Throws a `docs_*` PageError. */
export function parseDoc(text: string, size: (path: string) => number | undefined): Doc {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw bad(`not JSON: ${(e as Error).message}`.slice(0, 200));
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw bad("not an object");
  const r = raw as Record<string, unknown>;
  const title = str(r.title, 200);
  if (!title) throw bad("title: the document's title is required");
  if (!Array.isArray(r.tabs) || !r.tabs.length) throw bad("tabs: a list of at least one tab");
  if (r.tabs.length > MAX_TABS) throw bad(`tabs: at most ${MAX_TABS}`);
  const tabs: DocTab[] = [];
  for (const [i, t] of (r.tabs as unknown[]).entries()) {
    const o = (t && typeof t === "object" ? t : {}) as Record<string, unknown>;
    const id = typeof o.id === "string" ? o.id : "";
    if (!ID.test(id)) throw bad(`tab ${i + 1}: id ${JSON.stringify(o.id ?? null)} (letters, digits, - and _, up to 40)`);
    if (tabs.some((x) => x.id === id)) throw new PageError("docs_duplicate_tab", 400, id);
    const file = tabFile(o.file, id);
    const bytes = size(file);
    if (bytes === undefined) throw new PageError("docs_file_missing", 400, `${id}: ${file}`);
    if (bytes > MAX_TAB_BYTES) throw new PageError("docs_too_large", 400, `${id}: ${file} is ${bytes} bytes (at most ${MAX_TAB_BYTES})`);
    tabs.push({ id, title: str(o.title, 120) ?? id, file });
  }
  const doc: Doc = { title, tabs };
  const subtitle = str(r.subtitle, 300);
  const author = str(r.author, 120);
  const date = str(r.date, 40);
  if (subtitle) doc.subtitle = subtitle;
  if (author) doc.author = author;
  if (date) doc.date = date;
  return doc;
}

/** The anchor of a heading: lower case, letters and digits of any script, words joined by `-`. */
export function slugify(text: string): string {
  const s = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .trim()
    .replace(/\s+/g, "-");
  return s.slice(0, 80) || "section";
}
