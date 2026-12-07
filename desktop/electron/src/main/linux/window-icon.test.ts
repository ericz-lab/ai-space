import { expect, test } from "bun:test";
import { linuxWindowIcon } from "./window-icon.ts";

test("the packaged Linux app's icon beside its executable", () => {
  const seen: string[] = [];
  const has = (p: string) => (seen.push(p), true);
  expect(linuxWindowIcon("linux", "/opt/ai-space/ai-space", has)).toBe("/opt/ai-space/ai-space.png");
  expect(seen).toEqual(["/opt/ai-space/ai-space.png"]);
});

test("no icon when the file is missing (a development build) or off Linux", () => {
  expect(linuxWindowIcon("linux", "/x/node_modules/electron/dist/electron", () => false)).toBeUndefined();
  expect(linuxWindowIcon("darwin", "/Applications/AI Space.app/Contents/MacOS/AI Space", () => true)).toBeUndefined();
  expect(linuxWindowIcon("win32", "C:\\ai-space\\ai-space.exe", () => true)).toBeUndefined();
});
