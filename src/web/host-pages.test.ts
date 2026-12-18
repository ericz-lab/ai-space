import { describe, expect, test } from "bun:test";
import { hostPageId, openHostPage, pageAddress, parseHostPageLink, reloadHostPage } from "./host-pages.ts";

describe("a host's built-in pages", () => {
  test("one per built-in, one per agent for a chat", () => {
    expect(hostPageId("?page=settings&section=models")).toBe("builtin:settings");
    expect(hostPageId("?page=chat&agent=notes%2Fwriter&session=s1")).toBe("chat:notes/writer");
    expect(hostPageId("?page=chat", "space/assistant")).toBe("chat:space/assistant");
    expect(hostPageId("?page=chat")).toBeNull();
    expect(hostPageId("?page=nope")).toBeNull();
  });

  test("the host's commands by fragment; any other fragment is left to the panel's links", () => {
    expect(parseHostPageLink("#page=inbox")).toEqual({ do: "open", search: "?page=inbox" });
    expect(parseHostPageLink("#page=settings&section=client%3Avoice")).toEqual({ do: "open", search: "?page=settings&section=client%3Avoice" });
    expect(parseHostPageLink("#page-close=builtin%3Aterminal")).toEqual({ do: "close", id: "builtin:terminal" });
    expect(parseHostPageLink("#page-reload=chat%3Anotes%2Fwriter")).toEqual({ do: "reload", id: "chat:notes/writer" });
    for (const h of ["#page=nope", "#page-close=", "#page-close=app%3Anotes", "#page-close=%E0", "#inbox", "#library", "#screen=2", ""]) expect(parseHostPageLink(h)).toBeNull();
  });

  test("opened again it stays as it is; only an ask that says more mounts it afresh", () => {
    let r = openHostPage([], "?page=terminal", 1);
    expect(r).toEqual({ pages: [{ id: "builtin:terminal", page: "terminal", search: "?page=terminal", key: 1 }], id: "builtin:terminal" });
    const once = r.pages;
    r = openHostPage(once, "?page=terminal", 2);
    expect(r.pages).toBe(once);
    // A Settings page's section moves the page, it does not mount it again.
    r = openHostPage(openHostPage(once, "?page=settings", 3).pages, "?page=settings&section=models", 4);
    expect(r.pages.map((p) => p.key)).toEqual([1, 3]);
    // An Orders page's order or group moves the page too: what its box holds is kept.
    const orders = openHostPage(once, "?page=orders", 10).pages;
    r = openHostPage(orders, "?page=orders&order=12", 11);
    expect(r).toEqual({ pages: orders, id: "builtin:orders" });
    expect(openHostPage(orders, "?page=orders&group=3", 12).pages).toBe(orders);
    expect(openHostPage(once, "?page=orders&order=12", 13).pages[1]).toEqual({ id: "builtin:orders", page: "orders", search: "?page=orders&order=12", key: 13 });
    // Another conversation, a shortcut to run: the page on that address.
    const chat = openHostPage([], "?page=chat&agent=a%2Fb&session=s1", 5).pages;
    expect(openHostPage(chat, "?page=chat&agent=a%2Fb&session=s1", 6).pages).toBe(chat);
    expect(openHostPage(chat, "?page=chat&agent=a%2Fb", 6).pages).toBe(chat);
    expect(openHostPage(chat, "?page=chat&agent=a%2Fb&session=s2", 6).pages[0]).toEqual({ id: "chat:a/b", page: "chat", search: "?page=chat&agent=a%2Fb&session=s2", key: 6 });
    expect(openHostPage(once, "?page=shortcuts&run=x", 7).pages.map((p) => p.id)).toEqual(["builtin:terminal", "builtin:shortcuts"]);
    expect(openHostPage(once, "?page=nope", 8)).toEqual({ pages: once, id: null });
    expect(reloadHostPage(once, "builtin:terminal", 9)[0]!.key).toBe(9);
  });

  test("an address of a built-in's page on the panel's own origin", () => {
    expect(pageAddress("/?page=settings", "http://127.0.0.1:8700")).toBe("?page=settings");
    expect(pageAddress("http://127.0.0.1:8700/index.html?page=chat&agent=x", "http://127.0.0.1:8700")).toBe("?page=chat&agent=x");
    for (const h of ["/?page=nope", "/apps/notes/?page=settings", "https://other.example/?page=settings", "/#inbox", "/"]) expect(pageAddress(h, "http://127.0.0.1:8700")).toBeNull();
  });
});
