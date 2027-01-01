import { expect, test } from "bun:test";
import { parseUrl } from "./parse-url.ts";

test("an address is read as it is or against a base, and what is none is null", () => {
  expect(parseUrl("https://a.test/b")?.pathname).toBe("/b");
  expect(parseUrl("/b?c=1", "https://a.test")?.href).toBe("https://a.test/b?c=1");
  for (const none of ["/b", "", "https://", "http://a b"]) expect(parseUrl(none)).toBeNull();
  expect(parseUrl("https://[", "https://a.test")).toBeNull();
});
