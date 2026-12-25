import { expect, test } from "bun:test";
import { Shared } from "./board-data.ts";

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
