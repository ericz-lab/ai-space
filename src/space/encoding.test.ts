import { expect, test } from "bun:test";
import { gbkText } from "./encoding.ts";

const utf8 = (s: string) => new TextEncoder().encode(s);

test("GBK is read as GBK, also a short text that is valid UTF-8 by accident", () => {
  expect(gbkText(new Uint8Array([0xc4, 0xe3, 0xba, 0xc3]))).toBe("你好");
  // 图.png
  expect(gbkText(new Uint8Array([0xcd, 0xbc, 0x2e, 0x70, 0x6e, 0x67]))).toBe("图.png");
});

test("UTF-8 that people write stays UTF-8, and a Western encoding is not taken for Chinese", () => {
  for (const s of ["", "a.png", "中文.html", "déjà vu", "Ångström – ½", "Привет, мир", "Ελληνικά", "שלום", "مرحبا", "日本語", "😀", "café".normalize("NFD"), "й".normalize("NFD"), "x\u0323\u0302"]) expect([s, gbkText(utf8(s))]).toEqual([s, null]);
  expect(gbkText(new Uint8Array([0x64, 0xe9, 0x6a, 0xe0, 0x20, 0x76, 0x75]))).toBeNull();
});
