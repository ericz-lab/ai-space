import { expect, test } from "bun:test";
import { ERROR_TEXT } from "../../space/pages/kinds/index.ts";
import { DICTS, isKey } from "./i18n.ts";

test("every language has the same keys", () => {
  expect(Object.keys(DICTS.zh).sort()).toEqual(Object.keys(DICTS.en).sort());
});

test("every API error code has a text in the page", () => {
  for (const code of Object.keys(ERROR_TEXT)) expect(isKey(`err.${code}`)).toBe(true);
});

test("every data-i18n key in index.html exists", async () => {
  const html = await Bun.file(new URL("./index.html", import.meta.url)).text();
  const keys = [...html.matchAll(/data-i18n(?:-aria|-title|-ph)?="([^"]+)"/g)].map((m) => m[1]!);
  expect(keys.length).toBeGreaterThan(10);
  for (const k of keys) expect(isKey(k)).toBe(true);
});
