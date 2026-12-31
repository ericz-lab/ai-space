import { expect, test } from "bun:test";
import { readWindow, spacesLink } from "./client-window.ts";

const given = { name: "Studio", state: "ok", status: "Connected", room: 84, back: true, forward: false } as const;

test("the window is read as the client writes it, and nothing else counts as one", () => {
  expect(readWindow(JSON.stringify(given))).toEqual(given);
  for (const raw of [null, "", "{", "[]", JSON.stringify({ ...given, state: "fine" }), JSON.stringify({ ...given, room: "84" })]) expect(readWindow(raw)).toBeNull();
});

test("a client on a phone says so; one that does not is a computer's", () => {
  expect(readWindow(JSON.stringify({ ...given, room: 0, phone: true }))?.phone).toBe(true);
  expect(readWindow(JSON.stringify(given))?.phone).toBeUndefined();
});

test("the switcher's menu is asked for at whole px, as the client reads them", () => {
  expect(spacesLink(84.4, 39.6)).toBe("aispace://spaces?x=84&y=40");
});
