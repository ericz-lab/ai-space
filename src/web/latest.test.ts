import { expect, test } from "bun:test";
import { Latest } from "./latest.ts";

test("only the newest act in a place counts, however late the older ones are answered", async () => {
  const turns = new Latest();
  const shown: string[] = [];
  const pick = async (key: string, name: string, ms: number) => {
    const newest = turns.take(key);
    await Bun.sleep(ms);
    if (newest()) shown.push(name);
  };
  await Promise.all([pick("a", "slow", 20), pick("a", "quick", 1), pick("b", "another agent's", 10)]);
  expect(shown).toEqual(["quick", "another agent's"]);
});
