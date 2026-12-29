import { expect, test } from "bun:test";
import { type PageAddress, pageOfLink } from "./page-links.ts";
import { NO_PANE, panes, tabKey, withTab } from "./shell-rules.ts";

test("a link to a page of this machine names the page", () => {
  const at: PageAddress = { mode: "path", domain: "", example: "http://127.0.0.1:8703/p/name/" };
  expect(pageOfLink("http://127.0.0.1:8703/p/bot-detection-map/", at)).toBe("bot-detection-map");
  expect(pageOfLink("http://localhost:8703/p/plan", at)).toBe("plan");
  for (const other of ["http://127.0.0.1:8704/p/plan/", "https://127.0.0.1:8703/p/plan/", "http://127.0.0.1:8703/p/plan/a.html", "http://127.0.0.1:8703/p/plan/#part", "http://127.0.0.1:8703/p/", "http://127.0.0.1:8703/", "https://example.com/p/plan/", "not a link"]) expect(pageOfLink(other, at)).toBeNull();
  expect(pageOfLink("http://127.0.0.1:8703/p/plan/", null)).toBeNull();
});

test("pages at an address of their own, and on names of their own", () => {
  const under: PageAddress = { mode: "path", domain: "", example: "https://name.example.com/x/p/name/" };
  expect(pageOfLink("https://name.example.com/x/p/plan/", under)).toBe("plan");
  expect(pageOfLink("https://name.example.com/p/plan/", under)).toBeNull();
  const names: PageAddress = { mode: "subdomain", domain: "pages.example.com", example: "https://name.pages.example.com/" };
  expect(pageOfLink("https://plan.pages.example.com/", names)).toBe("plan");
  expect(pageOfLink("https://a.plan.pages.example.com/", names)).toBeNull();
  expect(pageOfLink("https://plan.example.com/", names)).toBeNull();
});

test("a page's tab is kept with the others and is open once", () => {
  const pane = withTab(withTab(withTab(NO_PANE, { kind: "page", id: "plan" }), { kind: "app", id: "plan" }), { kind: "page", id: "plan" });
  expect(pane.tabs.map(tabKey)).toEqual(["page:plan", "app:plan"]);
  expect(pane.at).toBe(0);
  expect(panes({ c1: pane }, "panes")).toEqual({ c1: pane });
});
