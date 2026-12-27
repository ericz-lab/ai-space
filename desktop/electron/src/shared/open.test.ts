import { describe, expect, test } from "bun:test";
import type { Entry } from "../core/catalogue.ts";
import { WINDOWS } from "../../../../src/web/panel-link.ts";
import { t } from "./i18n.ts";
import { appHome, builtinOf, builtinPage, BUILTIN_PAGES, chatPath, isDirectUrl, isLocalPackage, isSpaceUrl, type OpenAction, openEntry, openLink, PAGE_WORDS, pageFragment, pageTabId, reportedPage, tabFragment, panelAddress, panelUrl, routeUrl } from "./open.ts";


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
  test("a package of a Space on this computer is known by the origin that Space gives it", () => {
    const at = "http://notes-0a1b2c3d4e5f6071.localhost:8701/x";
    expect(isLocalPackage(at, "http://127.0.0.1:8700")).toBe(true);
    expect(isLocalPackage(at, "https://space.example.com")).toBe(false);
    for (const other of ["http://notes.localhost:8701/", "https://notes-0a1b2c3d4e5f6071.example.com/", "about:blank"]) expect(isLocalPackage(other, "http://127.0.0.1:8700")).toBe(false);
  });
  test("an agent opens its floating chat in the panel, as its tile does in a browser, with a draft that is never sent", () => {
    expect(openEntry({ kind: "agent", ref: "notes/writer", title: "Writer" } as Entry, ctx)).toEqual({ kind: "panel", path: "/#chat=notes%2Fwriter" });
    expect(chatPath("a/b", "hi there")).toBe("/#chat=a%2Fb&text=hi+there");
  });
});

describe("the new shell", () => {
  const link = (ref: string, link: string) => ({ kind: "app", ref, title: ref, link }) as Entry;
  const apps = [link("notes", "https://notes.example.com/?lang={lang}"), link("decks", "/_space/apps/decks/"), link("mail", "https://mail.example.org/"), link("mac/todo", "/_space/open/mac/todo")];
  const ctx = { space: "https://space.example.com", lang: "en", apps };
  const tab = (id: string, url: string): OpenAction => ({ kind: "tab", id, title: "", url });
  test("an app asked for from outside opens inside it by its first page; any other page of it, in its tab", () => {
    expect(appHome(openEntry(apps[0]!, ctx), ctx)).toBe("notes");
    expect(appHome(openEntry(apps[1]!, ctx), ctx)).toBe("decks");
    expect(appHome(tab("app:notes", "https://notes.example.com"), ctx)).toBe("notes");
    expect(appHome(tab("app:notes", "https://notes.example.com/week/3"), ctx)).toBeNull();
    expect(appHome(tab("app:gone", "https://notes.example.com/"), ctx)).toBeNull();
  });
  test("an app the shell cannot frame keeps its tab", () => {
    expect(appHome(tab("app:mail", "https://mail.example.org/"), ctx)).toBeNull();
    expect(appHome(tab("app:mail", "https://mail.example.org/"), { ...ctx, frames: ["https://mail.example.org"] })).toBe("mail");
    expect(appHome(tab("app:mac/todo", "https://space.example.com/_space/open/mac/todo"), ctx)).toBeNull();
    const plain = { ...ctx, space: "http://192.168.1.5:8700" };
    expect(appHome(tab("app:decks", "http://192.168.1.5:8700/_space/apps/decks/"), plain)).toBeNull();
    expect(appHome(tab("app:decks", "http://127.0.0.1:8700/_space/apps/decks/"), { ...ctx, space: "http://127.0.0.1:8700" })).toBe("decks");
  });
  test("its own addresses are the panel's: the page itself, and a place in it", () => {
    expect(panelAddress("/next")).toEqual({ hash: null });
    expect(panelAddress("/#/talk/7")).toEqual({ hash: "/talk/7" });
    expect(panelAddress("/next#page=inbox")).toMatchObject({});
  });
});

describe("a direct site confirmed as this computer", () => {
  const sites = [{ domain: "lan.example.com", port: 8443 }];
  const ctx = { space: "https://space.example.com", lang: "en", apps: [] as Entry[], domain: "apps.example.com", name: "Hub", sites };
  test("an https name under its domain on its port is the Space's; anything else is not", () => {
    expect(isDirectUrl("https://notes.lan.example.com:8443/x?y=1", sites)).toBe(true);
    expect(isDirectUrl("https://notes-0123456789abcdef.lan.example.com:8443/_space/package-session?ticket=t", sites)).toBe(true);
    expect(isDirectUrl("https://notes.lan.example.com/", sites)).toBe(false);
    expect(isDirectUrl("http://notes.lan.example.com:8443/", sites)).toBe(false);
    expect(isDirectUrl("https://lan.example.com:8443/", sites)).toBe(false);
    expect(isDirectUrl("https://notes.evil-lan.example.com:8443/", sites)).toBe(false);
    expect(isDirectUrl("https://notes.lan.example.com.evil.example:8443/", sites)).toBe(false);
    expect(isDirectUrl("https://notes.lan.example.com:8443/", undefined)).toBe(false);
    expect(isDirectUrl("https://a.lan.example.com/", [{ domain: "lan.example.com", port: 443 }])).toBe(true);
  });
  test("a link to it opens in the client as a page of the Space, never the browser", () => {
    const url = "https://notes.lan.example.com:8443/doc#top";
    expect(routeUrl(url, ctx)).toEqual({ kind: "tab", id: "page:https://notes.lan.example.com:8443/doc", title: "Hub", url });
    // Without the confirmed site it is another site's, as before.
    expect(routeUrl(url, { ...ctx, sites: [] })).toEqual({ kind: "external", url });
    expect(routeUrl("https://notes.lan.example.com:9443/", ctx).kind).toBe("external");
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
  test("a link to an order or a group is the Orders page on it, as a browser's panel turns it; a bad id stays a link", () => {
    // The real Space's Orders notifications (src/space/orders/types.ts `orderUrl`, service.ts) and an Inbox thread's link.
    expect(panelAddress("/#order=12")).toEqual({ page: "orders", search: "?page=orders&order=12" });
    expect(panelAddress("/#group=3")).toEqual({ page: "orders", search: "?page=orders&group=3" });
    expect(panelAddress("/#orders=3")).toEqual({ page: "orders", search: "?page=orders" });
    expect(panelAddress("/#orders")).toEqual({ page: "orders", search: "?page=orders" });
    expect(panelAddress("/#order=0")).toEqual({ hash: "order=0" });
    expect(panelAddress("/#order=abc")).toEqual({ hash: "order=abc" });
    expect(panelAddress("/#group=")).toEqual({ hash: "group=" });
  });
  test("any other link into the panel stays in the panel (the launcher with that window over it); the page itself is the panel", () => {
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
    expect(panelUrl("http://127.0.0.1:8700/#order=4", space)).toEqual({ kind: "page", page: "orders", search: "?page=orders&order=4" });
    expect(panelUrl("http://127.0.0.1:8700/#inbox", space)).toEqual({ kind: "panel", path: "/#inbox" });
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
      // An Orders notification: the Orders tab on that order.
      ["http://127.0.0.1:8700/#order=7", { kind: "page", page: "orders", search: "?page=orders&order=7" }],
      // A link into the panel and the panel itself.
      ["http://127.0.0.1:8700/#inbox", { kind: "panel", path: "/#inbox" }],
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
  test("the panel's document is told the page by its fragment link, without the client's own parameters", () => {
    expect(pageFragment("?page=settings")).toBe("page=settings");
    expect(pageFragment("?page=settings&section=client%3Avoice&desktop-lang=en")).toBe("page=settings&section=client%3Avoice");
    expect(pageFragment("?page=chat&agent=notes%2Fwriter&session=s1")).toBe("page=chat&agent=notes%2Fwriter&session=s1");
  });
  test("a page tab brought to the front as it is", () => {
    expect(tabFragment("builtin:inbox")).toBe("page=inbox");
    expect(tabFragment("chat:notes/writer")).toBe("page=chat&agent=notes%2Fwriter");
  });
});

describe("the built-ins the panel has", () => {
  test("the client knows every page of the panel, and none it lacks (src/web/panel-link.ts `WINDOWS`)", () => {
    expect([...BUILTIN_PAGES].sort()).toEqual([...WINDOWS].sort());
  });
  test("each has its name in the bar in both languages", () => {
    for (const lang of ["en", "zh"] as const)
      for (const b of [...BUILTIN_PAGES, "chat"] as const) {
        const word = t(lang, PAGE_WORDS[b]);
        expect(word.length).toBeGreaterThan(0);
        expect(word).not.toBe(PAGE_WORDS[b]);
      }
  });
  test("each opens as its page from every way in", () => {
    for (const b of BUILTIN_PAGES) {
      expect(builtinOf(`builtin:${b}`)).toBe(b);
      expect(panelUrl(`https://space.example/?page=${b}`, "https://space.example/")).toEqual(builtinPage(b));
    }
  });
});

describe("a page the panel reports open", () => {
  const word = (p: string) => `<${p}>`;
  test("a built-in the client knows is named in its own words", () => {
    for (const b of BUILTIN_PAGES) expect(reportedPage(`builtin:${b}`, "Whatever", word)).toEqual({ page: b, title: `<${b}>` });
  });
  test("a chat is named after its agent, as the panel says", () => {
    expect(reportedPage("chat:notes/writer", "Writer", word)).toEqual({ page: "chat", title: "Writer" });
    expect(reportedPage("chat:notes/writer", "", word)).toEqual({ page: "chat", title: "<chat>" });
  });
  test("a built-in newer than the client keeps the panel's name, never failing the report", () => {
    expect(reportedPage("builtin:gallery", "Gallery", word)).toEqual({ page: "gallery", title: "Gallery" });
    expect(reportedPage("builtin:gallery", undefined, word)).toEqual({ page: "gallery", title: "gallery" });
  });
});
