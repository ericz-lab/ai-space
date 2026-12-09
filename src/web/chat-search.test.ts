import { expect, test } from "bun:test";
import { markWords, searchWords } from "./chat-search.ts";

test("the words of a query: phrases whole, repeats once", () => {
  expect(searchWords(' deploy  "the notes app" deploy ')).toEqual(["deploy", "the notes app"]);
  expect(searchWords("   ")).toEqual([]);
});

test("a snippet's hits are marked, in any letter case, the longer word first", () => {
  expect(markWords("Deploy the deployment", ["deploy", "deployment"])).toEqual([
    { text: "Deploy", hit: true },
    { text: " the ", hit: false },
    { text: "deployment", hit: true },
  ]);
  expect(markWords("帮我部署一下", ["部署"])).toEqual([{ text: "帮我", hit: false }, { text: "部署", hit: true }, { text: "一下", hit: false }]);
  expect(markWords("no hit", ["x"])).toEqual([{ text: "no hit", hit: false }]);
});
