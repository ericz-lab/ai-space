import { expect, test } from "bun:test";
import { namesPath, replyImageType } from "./reply-images.ts";

test("a picture is named by its path as written, or as an address spells it", () => {
  expect(namesPath("![a](/w/a.png)", "/w/a.png")).toBe(true);
  expect(namesPath("[a](file:///w/a%20b.png)", "/w/a b.png")).toBe(true);
  expect(namesPath("[a](file:///C:/w/a%20b.png)", "C:/w/a b.png")).toBe(true);
  expect(namesPath(JSON.stringify({ text: "![a](C:\\w\\a.png)" }), "C:\\w\\a.png")).toBe(true);
  expect(namesPath("![a](/w/a%20b.png)", "/w/a b.png")).toBe(true);
  expect(namesPath("![a](/w/a.png)", "/w/b.png")).toBe(false);
});
test("only an absolute, plain path to a picture is served", () => {
  expect(replyImageType("/w/a.PNG")).toBe("image/png");
  for (const path of ["w/a.png", "/w/../a.png", "/w//a.png", "/w/a.txt", "/w/\0.png"]) expect(replyImageType(path)).toBeNull();
});
