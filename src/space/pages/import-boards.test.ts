import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.ts";
import type { PageError } from "./errors.ts";
import { importBoards } from "./import-boards.ts";
import { enc, memoryStore } from "./testing.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const rect = (x: number, y: number, w: number, h: number) => ({ min: { x, y }, max: { x: x + w, y: y + h } });
const shape = (id: string, x: number) => ({ id, type: "geo", geo: "rect", rect: rect(x, 0, 100, 60), label: id, style: {} });
const doc = (shapes: unknown[]) => JSON.stringify({ format: 1, next_id: 9, shapes });

/** A Whiteboard app's data folder with three boards: one with a picture, one with no name, one empty. */
function appData() {
  const dir = mkdtempSync(join(tmpdir(), "boards-data-"));
  dirs.push(dir);
  const db = new Database(join(dir, "main.db"));
  db.exec(`
    CREATE TABLE boards (id TEXT PRIMARY KEY, name TEXT NOT NULL, doc TEXT NOT NULL, revision INTEGER NOT NULL, shapes INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE assets (id TEXT PRIMARY KEY, mime TEXT NOT NULL, bytes BLOB NOT NULL);
  `);
  const add = db.query("INSERT INTO boards VALUES (?, ?, ?, ?, ?, ?)");
  add.run("b1", "Launch plan", doc([shape("s1", 0), { id: "s2", type: "image", rect: rect(0, 200, 40, 40), asset: "0123456789abcdef0123", style: {} }]), 3, 2, 1);
  add.run("b2", "", doc([shape("s1", 0)]), 1, 1, 2);
  add.run("b3", "Nothing", doc([]), 1, 0, 3);
  db.query("INSERT INTO assets VALUES (?, ?, ?)").run("0123456789abcdef0123", "image/png", enc("png"));
  return { dir, db };
}
const config = loadConfig("/d", 8700, {});
const states = (r: Awaited<ReturnType<typeof importBoards>>) => r.boards.map((b) => [b.name, b.state]);

describe("import whiteboard", () => {
  test("a dry run writes nothing; the import makes a page of each board; a second run adds nothing", async () => {
    const { dir, db } = appData();
    const { store } = memoryStore();
    const dry = await importBoards({ store, config, from: dir, dryRun: true });
    expect(states(dry)).toEqual([["launch-plan", "new"], ["board-b2", "new"]]);
    expect(dry.skipped).toEqual([{ item: "board b3 (Nothing)", reason: "it is empty" }]);
    expect(store.list()).toHaveLength(0);
    await importBoards({ store, config, from: join(dir, "main.db") });
    expect(store.get("launch-plan")).toMatchObject({ title: "Launch plan", kind: "whiteboard", current: 1 });
    expect(Object.keys(store.files("launch-plan")!.files).sort()).toEqual(["board.json", "images/0123456789abcdef.png"]);
    expect(states(await importBoards({ store, config, from: dir }))).toEqual([["launch-plan", "same"], ["board-b2", "same"]]);
    expect(store.get("launch-plan")!.current).toBe(1);
    db.close();
  });

  test("a board changed in the app since gets a version; one changed here is kept", async () => {
    const { dir, db } = appData();
    const { store } = memoryStore();
    await importBoards({ store, config, from: dir });
    db.query("UPDATE boards SET doc = ?, revision = revision + 1 WHERE id IN ('b1', 'b2')").run(doc([shape("s1", 500)]));
    await store.edit("board-b2", { file: "board.json", base: store.files("board-b2")!.files["board.json"]!.sha, uploads: [{ path: "board.json", bytes: enc(JSON.stringify({ title: "Mine", canvas: true, items: [] })) }] });
    const r = await importBoards({ store, config, from: dir });
    expect(states(r)).toEqual([["launch-plan", "updated"]]);
    expect(r.skipped.find((s) => s.item === "board b2")?.reason).toContain("changed here");
    expect([store.get("launch-plan")!.current, store.get("board-b2")!.title]).toEqual([2, "Mine"]);
    db.close();
  });

  test("an arrow at a picture that is gone ends at its point; the board is still imported", async () => {
    const { dir, db } = appData();
    const { store } = memoryStore();
    const arrow = { id: "a1", type: "arrow", start: { point: { x: 100, y: 30 }, bind: "s1" }, end: { point: { x: 20, y: 200.04 }, bind: "s2" }, style: {} };
    db.query("UPDATE boards SET doc = ? WHERE id = 'b1'").run(doc([arrow, shape("s1", 0), { id: "s2", type: "image", rect: rect(0, 200, 40, 40), asset: "missing", style: {} }]));
    const r = await importBoards({ store, config, from: dir });
    expect(states(r)).toContainEqual(["launch-plan", "new"]);
    expect(JSON.stringify(r)).toContain("image s2");
    const file = store.files("launch-plan")!.files["board.json"]!;
    const board = JSON.parse(new TextDecoder().decode((await store.objects.get(file.sha))!)) as { items: { id: string }[] };
    expect(board.items.find((i) => i.id === "a1")).toMatchObject({ from: "s1", to: [20, 200] });
    db.close();
  });

  test("a file that is not there, or is another database, is refused", async () => {
    const { store } = memoryStore();
    const dir = mkdtempSync(join(tmpdir(), "boards-data-"));
    dirs.push(dir);
    const code = (from: string) => importBoards({ store, config, from }).catch((e: PageError) => `${e.code}: ${e.detail}`);
    expect(await code(dir)).toContain("no such file");
    new Database(join(dir, "main.db")).close();
    expect(await code(dir)).toContain("not a Whiteboard database");
  });
});
