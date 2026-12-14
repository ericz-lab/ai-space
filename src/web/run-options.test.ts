import { expect, test } from "bun:test";
import { MESSAGES } from "./messages.ts";
import { EFFORT_KEY, EFFORTS, PERM_KEY } from "./run-options.ts";

test("every effort and permission has a name in every language", () => {
  for (const lang of Object.keys(MESSAGES) as (keyof typeof MESSAGES)[]) {
    for (const e of EFFORTS) expect(MESSAGES[lang][EFFORT_KEY[e]!]).toBeTruthy();
    for (const p of ["ask", "edit", "full"] as const) expect(MESSAGES[lang][PERM_KEY[p]]).toBeTruthy();
  }
});

test("the names as they read", () => {
  expect(EFFORTS.map((e) => MESSAGES.en[EFFORT_KEY[e]!])).toEqual(EFFORTS.map((e) => MESSAGES.en[`orders.effort.${e}`]));
  expect(MESSAGES.en[PERM_KEY.ask]).toBe("Ask");
  expect(EFFORT_KEY.unknown).toBeUndefined();
});
