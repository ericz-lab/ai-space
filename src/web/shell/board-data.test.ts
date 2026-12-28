import { expect, test } from "bun:test";
import { Shared, missingWidgets } from "./board-data.ts";

test("news during a read makes one more read, so an answer from before it does not stay", async () => {
  const answers: ((v: string) => void)[] = [];
  const list = new Shared(() => new Promise<string>((done) => answers.push(done)), { fresh: 0 });
  list.subscribe(() => {});
  const all = Promise.all([list.load(), list.load()]);
  answers[0]!("version 1");
  await Bun.sleep(0);
  expect([answers.length, list.get().data]).toEqual([2, "version 1"]);
  answers[1]!("version 2");
  await all;
  expect([answers.length, list.get().data]).toEqual([2, "version 2"]);
});

test("a card's widget the list does not have is looked for again; other cards are not widgets", () => {
  expect(missingWidgets(["widget:todo/today", "widget:new/first", "app:new", "component:c1"], [{ id: "todo/today" }])).toEqual(["widget:new/first"]);
});
