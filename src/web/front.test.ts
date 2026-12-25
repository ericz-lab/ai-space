import { expect, test } from "bun:test";
import { frontOf } from "./front.ts";

const browser = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/143.0.0.0 Safari/537.36";
const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) AISpaceMobile/1.4";
const android = "Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 Chrome/130 Mobile Safari/537.36 AISpaceMobile/1.4";

test("a browser gets the shell at /, on a computer and on a phone", () => {
  expect(frontOf({ path: "/", userAgent: browser })).toBe("shell");
  expect(frontOf({ path: "/", userAgent: iphone.replace(/ AISpaceMobile.*/, " Mobile Safari/604.1") })).toBe("shell");
});

test("the desktop client and the phone clients keep the old panel at /", () => {
  expect(frontOf({ path: "/", userAgent: `${browser} AISpaceDesktop/0.5.9`, host: "desktop" })).toBe("classic");
  expect(frontOf({ path: "/", userAgent: iphone })).toBe("classic");
  expect(frontOf({ path: "/", userAgent: android })).toBe("classic");
});

test("/classic and /next say which one, whoever asks", () => {
  for (const seat of [{ userAgent: browser }, { userAgent: iphone }, { userAgent: browser, host: "desktop" }]) {
    expect(frontOf({ path: "/classic", ...seat })).toBe("classic");
    expect(frontOf({ path: "/next", ...seat })).toBe("shell");
  }
});
