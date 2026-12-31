import { expect, test } from "bun:test";
import type { AskedRequest } from "../../space/work/types.ts";
import { askParts, refusalOf, standing, toolWord, wholeMinutes } from "./work-rules.ts";

const ask = (shown: string): AskedRequest => ({ run: "r", id: "1", tool: "Bash", title: "ls", detail: "", shown });

test("the question on the page stays until the person asks for the new one", () => {
  expect(standing(ask("a"), null)).toBe("same");
  expect(standing(ask("a"), { requests: [ask("b"), ask("a")] })).toBe("same");
  expect(standing(ask("a"), { requests: [ask("b")] })).toBe("changed");
  expect(standing(ask("a"), { requests: [] })).toBe("gone");
});

test("an answer without a reply may have arrived; a read without one has not", () => {
  const coded = Object.assign(new Error("x"), { code: "changed" });
  expect(refusalOf(coded, true)).toBe("changed");
  expect(refusalOf(new TypeError("Failed to fetch"), true)).toBe("unsure");
  expect(refusalOf(new Error("HTTP 502"), true)).toBe("unsure");
  expect(refusalOf(new TypeError("Failed to fetch"), false)).toBe("broken");
  expect(refusalOf(new Error("the answer: must be an object"), true)).toBe("other");
});

test("how long, in whole minutes", () => {
  expect([59_000, 61_000, 3_700_000, 90_000_000].map(wholeMinutes)).toEqual([null, 60_000, 3_660_000, 90_000_000]);
});

test("a tool is named by what it does; one not known by its name", () => {
  expect(askParts("Bash: echo a: b")).toEqual({ word: "work.tool.run", rest: "echo a: b" });
  expect(askParts("Take the tent: yes?")).toEqual({ word: null, rest: "Take the tent: yes?" });
  expect(toolWord("mail_send")).toBeNull();
});
