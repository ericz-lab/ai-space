import { describe, expect, test } from "bun:test";
import type { Entry } from "../core/catalogue.ts";
import { builtinOf, builtinPage, BUILTIN_PAGES, chatPath, isSpaceUrl, type OpenAction, openEntry, openLink, pageNeedsLoad, pageSectionHash, pageTab, pageTabId, panelAddress, panelUrl, routeUrl, spaceAddress } from "./open.ts";

const ID = "5f0e8c2a-1b7d-4e2a-9c61-0d6a3b9e7f10";

describe("apps and agents", () => {
  const apps: Entry[] = [
    { kind: "app", ref: "notes", title: "Notes", link: "/apps/notes/" } as Entry,
    { kind: "app", ref: "mail", title: "Mail", link: "https://mail.example.com/", reach: "link" } as Entry,
  ];
  const ctx = { space: "https://space.example.com", lang: "en", apps, domain: "apps.example.com" };
  test("an app of the Space opens in its tab, another site in the browser", () => {
    expect(openLink("https://space.example.com/apps/notes/x", ctx)).toMatchObject({ kind: "tab", id: "app:notes" });
    expect(openLink("https://example.org/", ctx)).toEqual({ kind: "external", url: "https://example.org/" });
    expect(openEntry(apps[0]!, ctx)).toMatchObject({ kind: "tab", url: "https://space.example.com/apps/notes/" });
    expect(openEntry(apps[1]!, ctx)).toEqual({ kind: "external", url: "https://mail.example.com/" });
    expect(isSpaceUrl("https://x.apps.example.com/", ctx)).toBe(true);
  });
  test("an agent opens its floating chat in the panel, as its tile does in a browser, with a draft that is never sent", () => {
    expect(openEntry({ kind: "agent", ref: "notes/writer", title: "Writer" } as Entry, ctx)).toEqual({ kind: "panel", path: "/#chat=notes%2Fwriter" });
    expect(chatPath("a/b", "hi there")).toBe("/#chat=a%2Fb&text=hi+there");
  });
});

describe("the panel's own pages, as a browser opens them", () => {
  test("a built-in's page is a page of its own (a browser's new tab), whatever else its query says", () => {
    for (const b of BUILTIN_PAGES) expect(panelAddress(`/?page=${b}`)).toEqual({ page: b, search: `?page=${b}` });
    expect(panelAddress("/index.html?lang=en&page=settings")).toEqual({ page: "settings", search: "?lang=en&page=settings" });
    expect(panelAddress("/?page=shortcuts&run=1kg%20in%20lb")).toEqual({ page: "shortcuts", search: "?page=shortcuts&run=1kg%20in%20lb" });
  });
  test("a chat page is a page of its own, on its agent and conversation", () => {
    expect(panelAddress("/?page=chat&agent=notes%2Fwriter&session=s1")).toEqual({ page: "chat", search: "?page=chat&agent=notes%2Fwriter&session=s1" });
    expect(panelAddress("/?page=chat")).toEqual({ page: "chat", search: "?page=chat" });
  });
  test("a link into the panel stays in the panel (the launcher with that window over it); the page itself is the panel", () => {
    // The real Space's Orders notifications (src/space/orders/types.ts `orderUrl`, service.ts).
    expect(panelAddress("/#order=12")).toEqual({ hash: "order=12" });
    expect(panelAddress("/#orders=3")).toEqual({ hash: "orders" });
    expect(panelAddress("/#inbox")).toEqual({ hash: "inbox" });
    expect(panelAddress("/#chat=notes%2Fwriter&text=hi")).toEqual({ hash: "chat=notes%2Fwriter&text=hi" });
    for (const p of ["/", "/index.html", "/?lang=en", "/?page=nope", "/?pages=inbox", "/#", "/#%3Cscript%3E"]) expect(panelAddress(p)).toEqual({ hash: null });
  });
  test("any other path of the Space is not the panel's page", () => {
    for (const p of ["/apps/notes/?page=settings", "/_space/apps/model-watch", "/_space/apps/x?page=inbox", "/api/chat/attachments/1", "/settings", "//evil.example/"]) expect(panelAddress(p)).toBeNull();
  });
  test("only on the Space's own origin", () => {
    const space = "http://127.0.0.1:8700/";
    expect(panelUrl("http://127.0.0.1:8700/?page=settings", space)).toEqual({ kind: "page", page: "settings", search: "?page=settings" });
    expect(panelUrl("http://127.0.0.1:8700/#order=4", space)).toEqual({ kind: "panel", path: "/#order=4" });
    expect(panelUrl("http://127.0.0.1:8700/", space)).toEqual({ kind: "panel", path: "/" });
    expect(panelUrl("http://127.0.0.1:8700/_space/apps/model-watch", space)).toBeNull();
    expect(panelUrl("http://127.0.0.1:9083/?page=settings", space)).toBeNull();
    expect(panelUrl("https://example.com/?page=settings", space)).toBeNull();
  });
});

describe("the one rule, for every kind of address", () => {
  const space = "http://127.0.0.1:8700/";
  const apps: Entry[] = [
    { kind: "app", ref: "ai-todo", title: "Todo", link: "http://127.0.0.1:8970/?lang={lang}" } as Entry,
    { kind: "app", ref: "model-watch", title: "Model Watch", link: "/_space/apps/model-watch", reach: "link" } as Entry,
    // A catalogue entry whose link is a built-in's page (an older or another Space's shape).
    { kind: "app", ref: "space-settings", title: "Settings", link: "/?page=settings" } as Entry,
  ];
  const ctx = { space, lang: "en", apps, name: "This Mac" };
  test("routeUrl", () => {
    const cases: [string, OpenAction][] = [
      // A tile's, the command box's, a widget's link, aispace://open, a menu: the built-in's tab.
      ["http://127.0.0.1:8700/?page=settings", { kind: "page", page: "settings", search: "?page=settings" }],
      // The chat's "open in a new tab", Orders' Open in chat, the tray's running turn, Quick Chat's link.
      ["http://127.0.0.1:8700/?page=chat&agent=space%2Fassistant&session=abc", { kind: "page", page: "chat", search: "?page=chat&agent=space%2Fassistant&session=abc" }],
      // A link into the panel (an Orders notification) and the panel itself.
      ["http://127.0.0.1:8700/#order=7", { kind: "panel", path: "/#order=7" }],
      ["http://127.0.0.1:8700/", { kind: "panel", path: "/" }],
      ["http://127.0.0.1:8970/?todo=96", { kind: "tab", id: "app:ai-todo", title: "Todo", url: "http://127.0.0.1:8970/?todo=96" }],
      ["http://127.0.0.1:8700/_space/apps/model-watch", { kind: "tab", id: "app:model-watch", title: "Model Watch", url: "http://127.0.0.1:8700/_space/apps/model-watch" }],
      ["http://127.0.0.1:8700/api/chat/attachments/1", { kind: "tab", id: "page:http://127.0.0.1:8700/api/chat/attachments/1", title: "This Mac", url: "http://127.0.0.1:8700/api/chat/attachments/1" }],
      ["https://usage.dailie.ai/?range=today", { kind: "external", url: "https://usage.dailie.ai/?range=today" }],
    ];
    for (const [url, want] of cases) expect([url, routeUrl(url, ctx)]).toEqual([url, want]);
  });
  test("a catalogue entry that is a built-in's page opens its tab", () => {
    expect(openEntry(apps[2]!, ctx)).toEqual({ kind: "page", page: "settings", search: "?page=settings" });
    expect(openEntry(apps[1]!, ctx)).toMatchObject({ kind: "tab", id: "app:model-watch" });
  });
  test("a built-in by name, as aispace://open, --open and the menu name it", () => {
    expect(builtinOf("settings")).toBe("settings");
    expect(builtinOf("builtin:orders")).toBe("orders");
    expect(builtinOf("builtin:nope")).toBeNull();
    expect(builtinOf("ai-todo")).toBeNull();
    expect(builtinPage("inbox")).toEqual({ kind: "page", page: "inbox", search: "?page=inbox" });
  });
});

describe("a page's tab", () => {
  test("one per built-in, one per agent for the chat", () => {
    expect(pageTabId("settings", "?page=settings&x=1")).toBe("builtin:settings");
    expect(pageTabId("chat", "?page=chat&agent=notes%2Fwriter&session=s")).toBe("chat:notes/writer");
    expect(pageTabId("chat", "?page=chat")).toBe("chat:");
  });
  test("the bundled panel in page mode on the client's own origin, with the client's look", () => {
    expect(pageTab({ page: "settings", search: "?page=settings" }, ID, { title: "Settings", icon: "/settings.svg", extra: { "desktop-lang": "zh", "desktop-mode": "dark" } })).toEqual({
      id: "builtin:settings",
      title: "Settings",
      icon: "/settings.svg",
      url: `aispace-ui://space-${ID}/?page=settings&desktop-lang=zh&desktop-mode=dark`,
    });
    expect(pageTab({ page: "chat", search: "?page=chat&agent=a%2Fb&session=s1" }, ID, { title: "Chat" }).url).toBe(`aispace-ui://space-${ID}/?page=chat&agent=a%2Fb&session=s1`);
  });
  test("opened again it is brought forward; only an address that says more loads", () => {
    const at = `aispace-ui://space-${ID}/?page=settings`;
    expect(pageNeedsLoad(at, `${at}&desktop-lang=en&desktop-mode=light`)).toBe(false);
    expect(pageNeedsLoad(`aispace-ui://space-${ID}/?page=chat&agent=a`, `aispace-ui://space-${ID}/?page=chat&agent=a&desktop-lang=en`)).toBe(false);
    expect(pageNeedsLoad(`aispace-ui://space-${ID}/?page=chat&agent=a&session=s1`, `aispace-ui://space-${ID}/?page=chat&agent=a&session=s2`)).toBe(true);
    expect(pageNeedsLoad(`aispace-ui://space-${ID}/?page=chat&agent=a&session=s1`, `aispace-ui://space-${ID}/?page=chat&agent=a&session=s1&desktop-lang=en`)).toBe(false);
    expect(pageNeedsLoad(`aispace-ui://space-${ID}/?page=shortcuts`, `aispace-ui://space-${ID}/?page=shortcuts&run=x`)).toBe(true);
  });
  test("a Settings tab asked for at a section moves there by its link, without loading again", () => {
    const at = `aispace-ui://space-${ID}/?page=settings`;
    expect(pageSectionHash(`${at}&section=client%3Avoice&desktop-lang=en&desktop-mode=light`)).toBe("settings=client%3Avoice");
    expect(pageSectionHash(`${at}&section=models`)).toBe("settings=models");
    expect(pageSectionHash(at)).toBeNull();
    expect(pageSectionHash(`aispace-ui://space-${ID}/?page=inbox&section=models`)).toBeNull();
    expect(pageSectionHash(`${at}&section=client%3Avoice&run=x`)).toBeNull();
    expect(pageSectionHash(`${at}&section=%3Cscript%3E`)).toBeNull();
  });
  test("its address on the Space, as a browser has it", () => {
    expect(spaceAddress(`aispace-ui://space-${ID}/?page=settings`, "http://127.0.0.1:8700/")).toBe("http://127.0.0.1:8700/?page=settings");
    expect(spaceAddress(`aispace-ui://space-${ID}/?page=settings&desktop-lang=en&desktop-mode=dark`, "http://127.0.0.1:8700/")).toBe("http://127.0.0.1:8700/?page=settings");
    expect(spaceAddress(`aispace-ui://space-${ID}/?desktop-lang=en`, "http://127.0.0.1:8700/")).toBe("http://127.0.0.1:8700/");
    expect(spaceAddress(`aispace-ui://space-${ID}/_space/apps/x?a=1#b`, "https://s.example")).toBe("https://s.example/_space/apps/x?a=1#b");
    expect(spaceAddress("https://other.example/x", "http://127.0.0.1:8700/")).toBe("https://other.example/x");
  });
});
