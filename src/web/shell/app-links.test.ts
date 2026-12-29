import { expect, test } from "bun:test";
import { hrefAt, placeOf } from "./app-links.ts";
import { app } from "./test-lists.ts";

const board = app("seoul/market-board", { peer: "seoul", url: "https://market-board.other.net/?lang={lang}" });
const near = app("lens", { url: "https://lens.hub.example/?lang={lang}&accent={accent}", direct: { url: "https://lens.lan.example:8443/?lang={lang}&accent={accent}", space: "s" } });
const local = app("notes", { url: "http://127.0.0.1:9035/" });
const pack = app("moyu", { url: "/_space/apps/moyu?lang={lang}&accent={accent}" });
const lent = app("c/moyu", { connection: "c", url: "/_space/connections/c/apps/moyu?lang={lang}" });
const apps = [board, near, local, pack, lent];

test("a link on a card is known as the app it leads to, by any address the app has", () => {
  expect(placeOf("https://market-board.other.net/chart/ast_1", apps)).toEqual({ id: "seoul/market-board", page: "/chart/ast_1" });
  expect(placeOf("https://lens.hub.example/#/app/3", apps)).toEqual({ id: "lens", page: "/#/app/3" });
  expect(placeOf("https://lens.lan.example:8443/list?x=1", apps)).toEqual({ id: "lens", page: "/list?x=1" });
  expect(placeOf("http://127.0.0.1:9035/a", apps)).toEqual({ id: "notes", page: "/a" });
  expect(placeOf("/_space/apps/moyu?path=%2F%3Fdeck%3D2%23study&lang={lang}&accent={accent}&local=1", apps)).toEqual({ id: "moyu", page: "/?deck=2#study" });
  expect(placeOf("/_space/connections/c/apps/moyu?path=%2Fday%2F3&mesh=1", apps)).toEqual({ id: "c/moyu", page: "/day/3" });
});

test("a link to an app's front page names no page, whatever the panel added to it", () => {
  for (const href of ["https://market-board.other.net", "https://market-board.other.net/", "https://market-board.other.net/?lang=zh"]) expect(placeOf(href, apps)).toEqual({ id: "seoul/market-board" });
  for (const href of ["/_space/apps/moyu", "/_space/apps/moyu?path=%2F&lang=zh&accent=8b5cf6.a394ff&local=1"]) expect(placeOf(href, apps)).toEqual({ id: "moyu" });
  // An app whose own address is a page further in: its site's root is another page.
  const deep = app("deep", { url: "https://deep.example/home?lang={lang}" });
  expect(placeOf("https://deep.example/home?lang=en", [deep])).toEqual({ id: "deep" });
  expect(placeOf("https://deep.example/", [deep])).toEqual({ id: "deep", page: "/" });
});

test("an address of no app is none", () => {
  for (const href of ["https://www.cnbc.com/2026/12/29/a.html", "https://other.net/", "http://market-board.other.net/", "http://127.0.0.1:9036/", "/_space/apps/gone?path=%2F", "/_space/open/lens?path=%2F", "/?page=orders", "#order=12", "mailto:a@b.c", "javascript:alert(1)", ""]) expect(placeOf(href, apps)).toBeNull();
});

test("apps in folders of one origin are told apart, and of two at one address the card's own is meant", () => {
  const host = "https://apps.example", root = app("root", { url: `${host}/` }), ops = app("ops", { url: `${host}/ops/` });
  const both = [root, ops];
  expect(placeOf(`${host}/ops/x`, both)).toEqual({ id: "ops", page: "/ops/x" });
  expect(placeOf(`${host}/ops-old/x`, both)).toEqual({ id: "root", page: "/ops-old/x" });
  expect(placeOf(`${host}/ops/x`, [ops, { ...ops, id: "david/ops" }], "david/ops")).toEqual({ id: "david/ops", page: "/ops/x" });
});

test("an app's address at a page keeps the panel's hints, and a page never leaves the app", () => {
  const at = (page?: string) => hrefAt("https://board.other.net/?lang=zh&accent=8b5cf6.a394ff", page);
  expect(at()).toBe("https://board.other.net/?lang=zh&accent=8b5cf6.a394ff");
  expect(at("/chart/ast_1")).toBe("https://board.other.net/chart/ast_1?lang=zh&accent=8b5cf6.a394ff");
  expect(at("/?tf=1d&lang=en#rule")).toBe("https://board.other.net/?tf=1d&lang=en&accent=8b5cf6.a394ff#rule");
  expect(at("//evil.example/x")).toStartWith("https://board.other.net//evil.example/x");
  expect(hrefAt("/_space/apps/moyu?lang=zh&local=1", "/#calendar")).toBe("/_space/apps/moyu?lang=zh&local=1&path=%2F%23calendar");
});
