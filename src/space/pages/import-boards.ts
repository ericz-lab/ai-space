/**
 * `space pages import whiteboard` (docs/pages.md#importing-the-whiteboard-apps-boards): each board of
 * the Whiteboard app as a whiteboard page. Its database is copied first and the copy is read; the
 * app is never written to. A page keeps `whiteboard/<board id>` as its import key: a second run adds
 * a version for a board that changed in the app since, unless the page was changed here meanwhile.
 */
import { Database } from "bun:sqlite";
import { copyFile, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { siteUrl, type Config } from "./config.ts";
import { PageError } from "./errors.ts";
import { fromApp } from "./kinds/whiteboard/from-app.ts";
import { sha256 } from "./objects.ts";
import { checkUpload, slug, type Store, type Upload } from "./store.ts";

export type BoardsReport = {
  source: string;
  dryRun: boolean;
  boards: { id: string; title: string; name: string; shapes: number; state: "new" | "updated" | "same"; url: string; left: string[] }[];
  skipped: { item: string; reason: string }[];
};

const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
type BoardRow = { id: string; name: string; doc: string; revision: number; shapes: number };

export async function importBoards(opts: { store: Store; config: Config; from: string; dryRun?: boolean }): Promise<BoardsReport> {
  const { store, config } = opts;
  const st = await stat(opts.from).catch(() => null);
  const path = st?.isDirectory() ? join(opts.from, "main.db") : opts.from;
  if (!(await stat(path).catch(() => null))?.isFile()) throw new PageError("import_source", 400, `${path}: no such file`);
  const report: BoardsReport = { source: path, dryRun: opts.dryRun === true, boards: [], skipped: [] };
  const tmp = await mkdtemp(join(tmpdir(), "boards-import-"));
  try {
    const copy = join(tmp, "source.db");
    await copyFile(path, copy);
    for (const ext of ["-wal", "-shm"]) await copyFile(`${path}${ext}`, `${copy}${ext}`).catch(() => {});
    const src = new Database(copy);
    try {
      if (!src.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'boards'").get()) throw new PageError("import_source", 400, `${path}: not a Whiteboard database (no boards table)`);
      for (const b of src.query<BoardRow, []>("SELECT id, name, doc, revision, shapes FROM boards ORDER BY updated_at").all()) {
        const item = `board ${b.id}${b.name ? ` (${b.name})` : ""}`;
        if (!b.shapes) {
          report.skipped.push({ item, reason: "it is empty" });
          continue;
        }
        const files: Upload[] = [];
        const named = new Map<string, string>();
        const image = (asset: string): string | null => {
          const seen = named.get(asset);
          if (seen) return seen;
          const a = src.query<{ mime: string; bytes: Uint8Array }, [string]>("SELECT mime, bytes FROM assets WHERE id = ?").get(asset);
          const ext = a ? EXT[a.mime] : undefined;
          if (!a || !ext) return null;
          const file = `images/${asset.slice(0, 16)}.${ext}`;
          named.set(asset, file);
          files.push({ path: file, bytes: new Uint8Array(a.bytes) });
          return file;
        };
        let left: string[];
        try {
          const made = fromApp(b.doc, b.name, image);
          left = made.left;
          files.unshift({ path: "board.json", bytes: new TextEncoder().encode(`${JSON.stringify(made.board, null, 1)}\n`) });
          checkUpload(files);
        } catch (e) {
          report.skipped.push({ item, reason: e instanceof PageError ? `${e.code}: ${e.detail ?? ""}` : (e as Error).message });
          continue;
        }
        const key = `whiteboard/${b.id}`;
        const note = `Whiteboard app, revision ${b.revision}`;
        const wish = slug(b.name);
        const hint = wish.length > 2 && wish !== "page" ? wish : `board-${b.id}`;
        const here = store.byImportKey(key);
        let name = here?.name ?? hint;
        let state: "new" | "updated" | "same" = here ? "same" : "new";
        if (here) {
          const latest = store.versions(here.name)[0]!;
          const now = store.files(here.name)!.files["board.json"]?.sha;
          if (now !== sha256(files[0]!.bytes)) {
            if (!latest.note.startsWith("Whiteboard app, revision ") || !latest.current) {
              report.skipped.push({ item, reason: `the page ${here.name} was changed here since it was imported; it is kept` });
              continue;
            }
            state = "updated";
          }
        }
        if (!report.dryRun && state !== "same") {
          const site = await store.publish({ ...(here ? { name: here.name } : { hint }), uploads: files, note });
          if (!here) store.setImportKey(site.name, key);
          name = site.name;
        }
        report.boards.push({ id: b.id, title: b.name, name, shapes: b.shapes, state, url: siteUrl(config, name), left });
      }
    } finally {
      src.close();
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
  return report;
}
