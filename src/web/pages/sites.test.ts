import { expect, test } from "bun:test";
import { pagePath } from "./shared/frames.ts";
import { asSite, loopback, previewAt, type SentSite, siteApi } from "./sites.ts";

const sent = { name: "plan", url: "http://127.0.0.1:8703/p/plan/", current: 3 } as SentSite;

test("a page here keeps its name and address", () => {
  const s = asSite(sent, undefined, "https://hub.example");
  expect(s).toMatchObject({ id: "plan", url: sent.url });
  expect(siteApi(s)).toBe("/api/pages/sites/plan");
  expect(previewAt(s, 2)).toBe("/pages/preview/plan@2/");
});

test("a page on another machine goes through this one; a hostname of its own is kept", () => {
  const s = asSite(sent, "mac", "https://hub.example");
  expect(s).toMatchObject({ id: "mac/plan", peer: "mac", url: "https://hub.example/pages/preview/mac/plan@3/" });
  expect(siteApi(s)).toBe("/api/peers/mac/pages/sites/plan");
  expect(asSite({ ...sent, url: "https://pages.example/p/plan/" }, "mac", "https://hub.example").url).toBe("https://pages.example/p/plan/");
  expect(loopback("http://plan.localhost:8703/")).toBe(true);
  expect(loopback("http://localhost.example/")).toBe(false);
});

test("a comment finds its file under every preview address", () => {
  for (const at of ["/pages/preview/plan@3", `/pages/open/${"a1".repeat(16)}/plan@3`, `/pages/open/${"a1".repeat(16)}/mac/plan@3`]) {
    expect(pagePath(`${at}/a/b.html`)).toBe("/a/b.html");
  }
});
