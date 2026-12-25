import { describe, expect, test } from "bun:test";
import type { DashboardView } from "../../space/dashboards/types.ts";
import { BoardDraft, type SaveAnswer, addItem, canFrame, columnsFor, moveItem, openLive, resizeItem } from "./board-rules.ts";

const item = (id: string) => ({ id, ref: `app:${id}`, w: 1, h: 1 });
const board = (ids: string[], updatedAt: number): DashboardView => ({ id: "home", title: "Home", items: ids.map(item), createdAt: 1, updatedAt });
const ids = (d: DashboardView) => d.items.map((i) => i.id).join("");

test("four columns, two on a tablet, one on a phone", () => {
  expect([1080, 700, 343].map(columnsFor)).toEqual([4, 2, 1]);
});

test("a card moves within the ends of the list, and a size within the grid", () => {
  const abc = ["a", "b", "c"].map(item);
  expect(moveItem(abc, "a", 2).map((i) => i.id)).toEqual(["b", "c", "a"]);
  expect(moveItem(abc, "a", -1)).toBe(abc);
  expect(moveItem(abc, "c", 9)).toBe(abc);
  expect(resizeItem(abc, "b", 7, 0.2)[1]).toMatchObject({ w: 4, h: 1 });
});

test("a fifth whole app takes the place of the one opened longest ago", () => {
  expect(openLive(["a", "b", "c", "d"], "e")).toEqual(["b", "c", "d", "e"]);
  expect(openLive(["a", "b", "c", "d"], "a")).toEqual(["b", "c", "d", "a"]);
});

test("an app is framed only on the page's own site", () => {
  const cases: [string, string, boolean][] = [
    ["/_space/apps/todo", "https://space.example.com/next", false],
    ["/_space/connections/c/apps/todo", "http://127.0.0.1:8700/next", false],
    ["https://todo.example.com/", "https://space.example.com/next", true],
    ["https://todo.lan.example.com:8443/", "https://space.example.com/next", true],
    ["https://example.org/", "https://space.example.com/next", false],
    ["http://127.0.0.1:4010/", "http://127.0.0.1:8700/next", true],
    ["http://127.0.0.1:4010/", "http://localhost:8700/next", false],
    ["http://todo.example.com/", "https://space.example.com/next", false],
    ["/_space/apps/todo", "aispace-ui://space-1/next", false],
    ["javascript:alert(1)", "https://space.example.com/next", false],
  ];
  for (const [href, page, ok] of cases) expect([href, page, canFrame(href, page)]).toEqual([href, page, ok]);
});

describe("editing", () => {
  function draft(answers: SaveAnswer[]) {
    const sent: { base: number; ids: string }[] = [];
    const d = new BoardDraft(board(["a", "b"], 1), async (base, next) => {
      sent.push({ base: base.updatedAt, ids: next.items.map((i) => i.id).join("") });
      return answers.shift()!;
    }, () => {});
    return { d, sent };
  }
  const add = (id: string) => (b: { title: string; items: ReturnType<typeof item>[] }) => ({ ...b, items: addItem(b.items, item(id)) });

  test("an edit shows before it is saved, and is made again on what an agent changed meanwhile", async () => {
    const { d, sent } = draft([{ newer: board(["a", "b", "x"], 5) }, { saved: board(["a", "b", "x", "c"], 6) }]);
    d.edit(add("c"));
    expect(ids(d.view)).toBe("abc");
    await Bun.sleep(0);
    expect(sent).toEqual([{ base: 1, ids: "abc" }, { base: 5, ids: "abxc" }]);
    expect([ids(d.view), d.error]).toEqual(["abxc", null]);
  });

  test("without an answer the edit stays and can be sent again; a refused one is dropped", async () => {
    const { d } = draft([{ failed: "offline" }, { saved: board(["a", "b", "c"], 2) }, { refused: "there is no app d" }]);
    d.edit(add("c"));
    await Bun.sleep(0);
    expect([ids(d.view), d.error, d.waiting]).toEqual(["abc", "offline", true]);
    await d.save();
    expect([d.error, d.waiting]).toEqual([null, false]);
    d.edit(add("d"));
    await Bun.sleep(0);
    expect([ids(d.view), d.error, d.waiting]).toEqual(["abc", "there is no app d", false]);
  });

  test("a card whose save arrived but whose answer was lost is not there twice", async () => {
    const saved = board(["a", "b", "c"], 5);
    const { d, sent } = draft([{ failed: "offline" }, { newer: saved }, { saved: { ...saved, updatedAt: 6 } }]);
    d.edit(add("c"));
    await Bun.sleep(0);
    d.heard(saved);
    expect(ids(d.view)).toBe("abc");
    await d.save();
    expect(sent.at(-1)).toEqual({ base: 5, ids: "abc" });
  });

  test("an older list read late does not undo a save", async () => {
    const { d } = draft([{ saved: board(["a", "b", "c"], 9) }]);
    d.edit(add("c"));
    await Bun.sleep(0);
    d.heard(board(["a", "b"], 1));
    expect(ids(d.view)).toBe("abc");
    d.heard(board(["z"], 10));
    expect(ids(d.view)).toBe("z");
  });
});
