/**
 * Document pages: doc.json at the root names the document and its tabs, each tab a Markdown file
 * (format.ts; markdown.ts renders it). The pages port serves the reader (src/web/pages/kinds/docs/public.ts)
 * at the root and each tab's Markdown at `_k/md/<tab>`; the app's viewer comments on its blocks.
 */
import type { Files } from "../../store.ts";
import type { Kind } from "../types.ts";
import { DOC_FILE, parseDoc, type DocView } from "./format.ts";

const views = new Map<string, DocView>();
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

/** The doc with its tabs' Markdown, cached by the content of doc.json and every tab. */
async function read(files: Files, readFile: (p: string) => Promise<Uint8Array | null>): Promise<DocView | null> {
  const entry = files[DOC_FILE];
  if (!entry) return null;
  const bytes = await readFile(DOC_FILE);
  if (!bytes) return null;
  const doc = parseDoc(dec(bytes), (p) => files[p]?.size);
  const key = [entry.sha, ...doc.tabs.map((t) => files[t.file]!.sha)].join(":");
  const hit = views.get(key);
  if (hit) return hit;
  const tabs = await Promise.all(
    doc.tabs.map(async (t) => {
      const md = await readFile(t.file);
      if (!md) throw new Error(`tab ${t.id}: ${t.file} cannot be read`);
      return { ...t, md: dec(md) };
    }),
  );
  const view: DocView = { ...doc, tabs };
  if (views.size > 100) views.clear();
  views.set(key, view);
  return view;
}

export const docs: Kind = {
  id: "docs",
  name: "document",
  marker: DOC_FILE,
  precedence: 30,
  rootFiles: "doc.json and the tabs' Markdown files",
  partNoun: "tab",
  errors: {
    docs_invalid: "doc.json is not valid",
    docs_file_missing: "a tab in doc.json names a Markdown file the page does not have",
    docs_duplicate_tab: "two tabs in doc.json have the same id",
    docs_too_large: "a tab's Markdown file is larger than 1 MB",
  },
  validate(files) {
    parseDoc(dec(files.get(DOC_FILE)!), (p) => files.get(p)?.byteLength);
  },
  async serveRoot(ctx) {
    let doc: DocView | null = null;
    try {
      doc = await read(ctx.files, ctx.readFile);
    } catch (e) {
      console.error(`[pages] doc of ${ctx.site.name}`, e);
    }
    if (!doc) return ctx.notice(502, "This document cannot be shown right now", "这份文档暂时显示不了");
    return ctx.page({ title: doc.title || ctx.site.name, entry: new URL("../../../../web/pages/kinds/docs/public.ts", import.meta.url), data: doc });
  },
  viewData: (ctx) => read(ctx.files, ctx.readFile),
  // `/_k/md/<tab>`: a tab's Markdown source, as a download named after its file.
  async serveExtra(ctx) {
    const id = /^md\/([A-Za-z0-9_-]{1,40})(?:\.md)?$/.exec(ctx.path)?.[1];
    if (!id) return null;
    const doc = await read(ctx.files, ctx.readFile).catch(() => null);
    const tab = doc?.tabs.find((t) => t.id === id);
    if (!tab) return null;
    const name = tab.file.split("/").pop()!;
    return ctx.send(tab.md, "text/markdown; charset=utf-8", { "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}` });
  },
  agentNote:
    "This page is a document: doc.json at its root holds the title (and optional subtitle, author, date) and the ordered tabs (id, title, file), and each tab's text is its own Markdown file. A comment names the tab, its file, the headings it sits under and the quoted words: find those words in that file and edit the Markdown there. Change doc.json only to add, remove, rename or reorder tabs, and keep tab ids and heading wording unless asked (comments are pinned by them). The publish-page skill's kinds/docs.md has the format.",
};
