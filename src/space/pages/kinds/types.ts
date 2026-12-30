/**
 * A page kind on the server: how W-Pages recognises, checks, serves and explains one kind of page.
 * Every page is one kind, decided by the marker file at its root (the highest `precedence` wins
 * when several are there). `page` (index.html) is the plain kind; `design` (canvas.json) is the
 * reference for a kind with its own viewer. Register a kind in all.ts.
 */
import type { Files, Site, Store } from "../store.ts";

/** What a kind gets to answer a page's root. */
export type RootContext = {
  store: Store;
  site: Site;
  /** The version's files (path -> entry); read one with `readFile`. */
  files: Files;
  req: Request;
  /** True in the app's sandboxed preview (home thumbnails), false on the pages port. */
  preview: boolean;
  /** A file's bytes, or null when the version has no such file (or its object is missing). */
  readFile(path: string): Promise<Uint8Array | null>;
  /** The self-contained public page (shell.ts) as a response, with the right headers for where it is served. */
  page(input: { title: string; entry: URL; data: unknown }): Promise<Response>;
  /** A small notice page (e.g. 502 when the kind's file cannot be read). */
  notice(status: number, en: string, zh: string): Response;
  /** Any body with its content type (a derived file: tokens.css, a CSV), with the page's headers; empty for HEAD. */
  send(body: string | Uint8Array, contentType: string, headers?: Record<string, string>): Response;
};

/** Something wrong in a page that still publishes: a code (`<id>_...`) and an English sentence with the details; `paths`: the files it is about. */
export type Warning = { code: string; text: string; paths?: string[] };

export interface Kind {
  /** Stable id, stored nowhere but used in the API (`Site.kind`), the web registry and file names. */
  id: string;
  /** What one is called, in English, for lists such as the "no index" error ("design", "slide deck"). */
  name: string;
  /** The file at a page's root that makes it this kind. */
  marker: string;
  /** When several markers are present, the highest wins (`page` is 0). */
  precedence: number;
  /** What the editor agent finds at the root of the exported files ("index.html", "canvas.json and the board files"). */
  rootFiles: string;
  /** English text for each error code this kind's checks throw (codes are `<id>_...` or kind-specific). */
  errors?: Record<string, string>;
  /**
   * Checks the upload at publish (all paths are clean, relative); throws `PageError` with one of
   * `errors` when it cannot be shown. Problems that still publish (a chart naming a column its data
   * lacks: drawn as a note in its box) come back as warnings: the API returns them and the CLI
   * prints them.
   */
  validate?(files: ReadonlyMap<string, Uint8Array>): void | Warning[];
  /** People may change its marker file by hand in the viewer (`POST /api/pages/sites/:name/edit`). */
  editable?: true;
  /** The other files its marker file names. One an edit names that the current version lacks is taken from an earlier version (`Store.edit`). */
  names?(files: ReadonlyMap<string, Uint8Array>): string[];
  /** The page's own title from its files, for lists; the files have passed `validate`. */
  title?(files: ReadonlyMap<string, Uint8Array>): string;
  /** Answers `/` of the page, on the pages port and in the preview; null falls through to the files. */
  serveRoot?(ctx: RootContext): Promise<Response | null>;
  /**
   * Answers `/_k/<path>` under the page (GET and HEAD only; `path` is decoded, without `_k/`): a
   * part alone, a derived file. The prefix is reserved, so no published file collides. Null: 404.
   */
  serveExtra?(ctx: RootContext & { path: string }): Promise<Response | null>;
  /** What the app viewer needs to show a version (`GET /api/pages/sites/:name/view?v=`). */
  viewData?(ctx: { store: Store; files: Files; readFile(path: string): Promise<Uint8Array | null> }): Promise<unknown>;
  /** Said to the agent in every message about a page of this kind: what the kind is and what to edit. */
  agentNote?: string;
  /** How a comment on a part of this kind (`chip.part`) is named to the agent ("board", "slide"). */
  partNoun?: string;
}

