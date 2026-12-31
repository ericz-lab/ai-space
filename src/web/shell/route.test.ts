import { expect, test } from "bun:test";
import { type Route, parseRoute, routeHash } from "./route.ts";

const ROUTES: Route[] = [
  { at: "start" },
  { at: "start", agent: "space/director", machine: "david" },
  { at: "talk", id: "david/3f2a" },
  { at: "app", id: "ai-todo" },
  { at: "dashboard", id: "home" },
  { at: "all" },
  { at: "inbox" },
  { at: "work" },
  { at: "work", id: "mac/3f2a" },
  { at: "settings" },
  { at: "settings", section: "permissions" },
  { at: "tool", name: "develop", ref: "12" },
  { at: "tool", name: "terminal" },
];

test("a route's fragment reads back as the route", () => {
  for (const r of ROUTES) expect(parseRoute(routeHash(r))).toEqual(r);
});

test("a fragment of the old panel is not a route, and an unknown one is the start", () => {
  expect(parseRoute("#order=12")).toBeNull();
  expect(parseRoute("#/nothing/here")).toEqual({ at: "start" });
  expect(parseRoute("#/talk/%E0%A4%A")).toEqual({ at: "talk", id: "%E0%A4%A" });
});
