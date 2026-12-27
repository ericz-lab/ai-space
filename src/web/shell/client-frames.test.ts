import { expect, test } from "bun:test";
import { framingOf, readFrames } from "./client-frames.ts";

const DESK = "https://desk.other.net";
const page = { origin: "http://127.0.0.1:8700" }, own = { manifestOnly: false };

test("an app on another site: a tab in a browser, a frame in the client, a sign-in first where the client could not", () => {
  const url = `${DESK}/?lang=zh`;
  expect(framingOf(own, url, page, readFrames(null))).toBe("tab");
  expect(framingOf(own, url, page, { open: [DESK], signIn: [] })).toBe("frame");
  expect(framingOf(own, url, page, { open: [DESK], signIn: [DESK] })).toBe("signIn");
  expect(framingOf({ manifestOnly: true }, url, page, { open: [DESK], signIn: [] })).toBe("tab");
  expect(framingOf(own, "/_space/connections/c/apps/ops", page, readFrames(null))).toBe("frame");
  expect(framingOf(undefined, url, page, readFrames(null))).toBe("tab");
});

test("words of another version of the client are none", () => {
  for (const raw of ["", "x", "[]", '{"open":"all"}']) expect(readFrames(raw)).toEqual({ open: [], signIn: [] });
});
