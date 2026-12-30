import { expect, test } from "bun:test";
import { Soon } from "./soon.ts";

test("a draft is saved once, a moment after the last change", async () => {
  const soon = new Soon(20);
  const saved: string[] = [];
  soon.set(() => saved.push("a"));
  soon.set(() => saved.push("ab"));
  expect(saved).toEqual([]);
  await Bun.sleep(60);
  expect(saved).toEqual(["ab"]);
  soon.now();
  expect(saved).toEqual(["ab"]);
});

test("a conversation left before that saves it at once, and what was sent is not saved again", async () => {
  const soon = new Soon(20);
  const saved: string[] = [];
  soon.set(() => saved.push("written"));
  soon.now();
  expect(saved).toEqual(["written"]);
  soon.set(() => saved.push("sent"));
  soon.drop();
  soon.now();
  await Bun.sleep(60);
  expect(saved).toEqual(["written"]);
});
