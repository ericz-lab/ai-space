import { describe, expect, test } from "bun:test";
import { clientOf } from "../../../../src/space/feedback/client.ts";
import { blankProblem, browserUrl, decidePopup, downloadName, failProblem, POPUP_MAX, popupLogLine, popupSize, redirectOrigin, responseProblem, tabNavigation, tabOrigins, viewKey, viewRect } from "./app-view.ts";
import { parseFlags, windowless } from "./flags.ts";
import { pickLang, t, tableKeys } from "./i18n.ts";
import { installCommand, installPath } from "./install.ts";
import { badgeCount, badgeText, decodeLiveInbox, decodeRuns, writeChangesLive } from "./live.ts";
import { accelerators, buildMenu } from "./menu.ts";
import { builtinOf, chatPath, isSpaceUrl, type OpenAction, openEntry, openLink, panelPath, panelRoute, routeUrl } from "./open.ts";
import { FILES, nativeDirs, userDataDirs } from "./paths.ts";
import { accelerator, asPlatform, safeExternalUrl, shortcutLabel } from "./platform.ts";
import { connOfUrl, isShellUrl, pathOfSchemeUrl, spaceHost, spaceOrigin } from "./scheme.ts";
import { applyPatch, DEFAULTS, parseSettings, serializeSettings, uiLanguages } from "./settings.ts";
import { clientTokens, userAgent } from "./user-agent.ts";
import { isChannelName } from "./ipc.ts";
import type { Entry } from "../core/catalogue.ts";

describe("platform", () => {
  test("Mod is Cmd on macOS and Ctrl elsewhere", () => {
    expect(accelerator("Mod+Shift+H", "darwin")).toBe("Command+Shift+H");
    expect(accelerator("Mod+Alt+Left", "darwin")).toBe("Command+Option+Left");
    expect(accelerator("Mod+Alt+Left", "win32")).toBe("Control+Alt+Left");
    expect(shortcutLabel("Mod+Shift+H", "darwin")).toBe("⇧⌘H");
    expect(shortcutLabel("Mod+Shift+H", "linux")).toBe("Ctrl+Shift+H");
    expect(asPlatform("freebsd")).toBe("linux");
  });
  test("only web and mail links leave for the system", () => {
    expect(safeExternalUrl("https://example.com/a")).toBe("https://example.com/a");
    expect(safeExternalUrl("mailto:a@b.c")).toBe("mailto:a@b.c");
    expect(safeExternalUrl("file:///etc/passwd")).toBeNull();
    expect(safeExternalUrl("javascript:alert(1)")).toBeNull();
    expect(safeExternalUrl("https://u:p@example.com")).toBeNull();
  });
});

describe("settings", () => {
  test("a missing or broken file gives the defaults", () => {
    expect(parseSettings(null)).toEqual(DEFAULTS);
    expect(parseSettings("{nope")).toEqual(DEFAULTS);
    expect(parseSettings(JSON.stringify({ language: "fr", menuBar: false }))).toEqual({ ...DEFAULTS, menuBar: false });
  });
  test("a patch changes only known fields with valid values", () => {
    expect(applyPatch(DEFAULTS, { appearance: "dark" })?.appearance).toBe("dark");
    expect(applyPatch(DEFAULTS, { appearance: "pink" })).toBeNull();
    expect(applyPatch(DEFAULTS, { features: {} })).toBeNull();
    expect(applyPatch(DEFAULTS, {})).toBeNull();
  });
  test("feature values are kept verbatim", () => {
    const s = parseSettings(JSON.stringify({ features: { later: { a: 1 } } }));
    expect(parseSettings(serializeSettings(s)).features).toEqual({ later: { a: 1 } });
  });
  test("the language follows the system unless chosen", () => {
    expect(uiLanguages({ language: "system" }, ["zh-CN"])).toEqual(["zh-CN"]);
    expect(uiLanguages({ language: "en" }, ["zh-CN"])).toEqual(["en"]);
    expect(pickLang(["zh-Hans-CN", "en"])).toBe("zh");
    expect(pickLang(["de", "en"])).toBe("en");
  });
});

describe("flags", () => {
  test("parses the developer flags", () => {
    const f = parseFlags(["electron", ".", "--user-data=/tmp/x", "--size=1280x800", "--theme=dark", "--local-ports=1,8700,x", "--hidden", "--drive=signin-access"]);
    expect(f).toMatchObject({ userData: "/tmp/x", size: { width: 1280, height: 800 }, theme: "dark", localPorts: [1, 8700], hidden: true, devtools: false, shotWait: 800, drive: "signin-access" });
    expect(parseFlags([]).localPorts).toBeUndefined();
    expect(parseFlags(["--payload=/tmp/payload"]).payload).toBe("/tmp/payload");
    expect(parseFlags([]).payload).toBeUndefined();
    expect(parseFlags(["--zoom=1.25", "--full-screen-layout"])).toMatchObject({ zoom: 1.25, fullScreenLayout: true });
    expect(parseFlags(["--zoom=9"]).zoom).toBeUndefined();
    expect(parseFlags([]).fullScreenLayout).toBe(false);
  });
  test("`--dictate` or `--quick-chat` alone shows no window; with a link, a route or an entry it does", () => {
    expect(windowless(["electron", ".", "--dictate"])).toBe(true);
    expect(windowless(["electron", ".", "--quick-chat"])).toBe(true);
    expect(windowless(["electron", ".", "--quick-chat", "--dictate"])).toBe(true);
    expect(windowless(["electron", "."])).toBe(false);
    expect(windowless(["electron", ".", "--hidden"])).toBe(false);
    expect(windowless(["electron", ".", "--dictate", "aispace://inbox"])).toBe(false);
    expect(windowless(["electron", ".", "--quick-chat", "aispace://inbox"])).toBe(false);
    expect(windowless(["electron", ".", "--dictate", "--route=/preferences/voice"])).toBe(false);
    expect(windowless(["electron", ".", "--quick-chat", "--open=app:notes"])).toBe(false);
  });
});

describe("paths", () => {
  test("the folders per system, the native clients' too", () => {
    expect(nativeDirs("darwin", {}, "/Users/a").config).toBe("/Users/a/Library/Application Support/ai-space");
    expect(nativeDirs("win32", { APPDATA: "C:\\Users\\a\\AppData\\Roaming" }, "C:\\Users\\a").config).toBe("C:\\Users\\a\\AppData\\Roaming\\ai-space");
    expect(nativeDirs("linux", { XDG_CONFIG_HOME: "/x/cfg" }, "/home/a").config).toBe("/x/cfg/ai-space");
    expect(nativeDirs("linux", {}, "/home/a")).toEqual({ config: "/home/a/.config/ai-space", cache: "/home/a/.cache/ai-space-desktop" });
    expect(userDataDirs("linux", "/tmp/u")).toEqual({ config: "/tmp/u/config", cache: "/tmp/u/cache" });
    expect(FILES.connections).toBe("connections.json");
  });
});

describe("user agent", () => {
  test("the Space reads the right client on each system", () => {
    const base = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) ai-space-desktop/0.3.9 Chrome/140.0.0.0 Electron/45.4.1 Safari/537.36";
    const mac = userAgent(base, "0.3.9", "darwin");
    expect(mac).not.toContain("Electron/");
    expect(mac).not.toContain("ai-space-desktop/");
    expect(mac).toContain("AISpaceDesktop/0.3.9");
    expect(clientOf(mac).kind).toBe("mac-client");
    expect(clientOf(userAgent(base.replace("Macintosh; Intel Mac OS X 10_15_7", "Windows NT 10.0; Win64; x64"), "0.3.9", "win32")).kind).toBe("windows-client");
    expect(clientOf(userAgent(base.replace("Macintosh; Intel Mac OS X 10_15_7", "X11; Linux x86_64"), "0.3.9", "linux")).kind).toBe("linux-client");
    expect(clientTokens("0.3.9", "linux")).toBe("AISpaceDesktop/0.3.9 AISpaceLinux/0.3.9");
  });
});

describe("menu", () => {
  for (const platform of ["darwin", "win32", "linux"] as const)
    test(`no two commands share a shortcut (${platform})`, () => {
      const menus = buildMenu({ brand: "AI Space", platform, lang: "en", connections: [{ id: "A", name: "One" }, { id: "B", name: "Two" }], selected: "A", hasSpace: true, devtools: true });
      const all = accelerators(menus);
      expect(new Set(all).size).toBe(all.length);
      expect(all).toContain(accelerator("Mod+Shift+H", platform));
      expect(menus.find((m) => m.id === "space")!.items.some((i) => i.type === "command" && i.id === "select-space:B")).toBe(true);
    });
  test("Space commands are off until a Space is selected", () => {
    const menus = buildMenu({ brand: "AI Space", platform: "linux", lang: "zh", connections: [], hasSpace: false, devtools: false });
    const inbox = menus.find((m) => m.id === "space")!.items.find((i) => i.type === "command" && i.id === "inbox");
    expect(inbox && inbox.type === "command" && inbox.enabled).toBe(false);
    expect(menus[0]!.label).toBe("文件");
  });
});

describe("scheme", () => {
  test("each Space is its own origin", () => {
    expect(spaceHost("5F0E-AB")).toBe("space-5f0e-ab");
    expect(connOfUrl(`${spaceOrigin("5F0E-AB")}/api/apps`)).toBe("5f0e-ab");
    expect(connOfUrl("aispace-ui://shell/index.html")).toBeUndefined();
    expect(connOfUrl("https://space-x/")).toBeUndefined();
    expect(isShellUrl("aispace-ui://shell/index.html?platform=linux")).toBe(true);
    expect(isShellUrl("aispace-ui://shellx/")).toBe(false);
    expect(pathOfSchemeUrl("aispace-ui://space-a/?page=store#x")).toBe("/?page=store#x");
    expect(pathOfSchemeUrl("aispace-ui://space-a")).toBe("/");
  });
  test("bridge channels have the feature.call shape", () => {
    expect(isChannelName("connections.add")).toBe(true);
    expect(isChannelName("state")).toBe(false);
    expect(isChannelName("__proto__.x")).toBe(false);
  });
});

describe("open", () => {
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
  test("an agent opens its chat in the panel, with a draft that is never sent", () => {
    expect(openEntry({ kind: "agent", ref: "notes/writer", title: "Writer" } as Entry, ctx)).toEqual({ kind: "panel", path: "/#chat=notes%2Fwriter" });
    expect(chatPath("a/b", "hi there")).toBe("/#chat=a%2Fb&text=hi+there");
  });
});

describe("live", () => {
  test("running runs and inbox counts", () => {
    expect(decodeRuns({ runs: [{ id: 1, agent: "a", status: "running" }, { id: 2, agent: "b", status: "done" }, null] })).toEqual([{ id: "1", agent: "a" }]);
    expect(decodeRuns(undefined)).toEqual([]);
    expect(decodeLiveInbox({ items: [], summary: { unread: 4, open: 7 } })).toMatchObject({ unread: 4, open: 7 });
    expect(badgeCount({ unread: 5, open: 9, running: [] })).toBe(5);
    expect(badgeText(120)).toBe("99+");
    expect(badgeText(0)).toBe("");
  });
});

describe("install", () => {
  test("the one-command installer per system", () => {
    expect(installCommand("win32", "C:\\t\\install.ps1", "D:\\Win")).toEqual(["D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "C:\\t\\install.ps1"]);
    expect(installCommand("darwin", "/t/install.sh")).toEqual(["/bin/bash", "/t/install.sh"]);
    expect(installPath("darwin", "/opt/x")).toStartWith("/usr/bin:/bin:");
    expect(installCommand("linux", "/t/install.sh")).toEqual(["bash", "/t/install.sh"]);
  });
});

describe("app views", () => {
  test("rules of a page in a tab", () => {
    expect(viewRect({ x: 0, y: 44, width: 2000, height: 900 }, { width: 1280, height: 800 })).toEqual({ x: 0, y: 44, width: 1280, height: 756 });
    expect(viewRect(null, { width: 1, height: 1 })).toBeNull();
    expect(failProblem(-3)).toBeNull();
    expect(failProblem(-105)).toBe("offline");
    expect(responseProblem("https://s.example/a", 401, "https://s.example")).toBe("signin");
    expect(viewKey({ type: "keyDown", key: "r", meta: true, control: false, alt: false, shift: false }, "darwin")).toBe("reload");
    expect(browserUrl(undefined, "https://a.example/")).toBe("https://a.example/");
    expect(downloadName("a.txt", (n) => n === "a.txt")).toBe("a (1).txt");
  });
});

describe("words", () => {
  test("both languages have every word, and core's words come through", () => {
    expect(tableKeys("zh").sort()).toEqual(tableKeys("en").sort());
    expect(t("en", "signIn")).toBe("Sign In");
    expect(t("zh", "preferencesTitle")).toBe("偏好设置");
    expect(t("en", "hide", { brand: "AI Space" })).toBe("Hide AI Space");
  });
});

describe("the panel's own page is never a tab", () => {
  test("a built-in's page is its window over the panel's page", () => {
    for (const b of ["inbox", "terminal", "settings", "shortcuts", "store", "orders"]) expect(panelRoute(`/?page=${b}`)).toEqual({ hash: b });
    expect(panelRoute("/index.html?lang=en&page=settings")).toEqual({ hash: "settings" });
    expect(panelRoute("/?page=shortcuts&run=1kg%20in%20lb")).toEqual({ hash: "shortcuts" });
  });
  test("a chat page is the panel's chat on that agent, resuming its conversation", () => {
    expect(panelRoute("/?page=chat&agent=notes%2Fwriter")).toEqual({ hash: "chat=notes%2Fwriter" });
    expect(panelRoute("/?page=chat&agent=notes%2Fwriter&session=s1")).toEqual({ hash: "chat=notes%2Fwriter&session=s1" });
    expect(panelRoute("/?page=chat")).toEqual({ hash: "chat" });
  });
  test("a link into the panel keeps its fragment; the page itself is the panel as it is", () => {
    // The real Space's Orders notifications (src/space/orders/types.ts `orderUrl`).
    expect(panelRoute("/#order=12")).toEqual({ hash: "order=12" });
    expect(panelRoute("/#orders=3")).toEqual({ hash: "orders" });
    expect(panelRoute("/#inbox")).toEqual({ hash: "inbox" });
    expect(panelRoute("/#chat=notes%2Fwriter&text=hi")).toEqual({ hash: "chat=notes%2Fwriter&text=hi" });
    for (const p of ["/", "/index.html", "/?lang=en", "/?page=nope", "/?pages=inbox", "/#", "/#%3Cscript%3E"]) expect(panelRoute(p)).toEqual({ hash: null });
  });
  test("any other path of the Space is not the panel's page", () => {
    for (const p of ["/apps/notes/?page=settings", "/_space/apps/model-watch", "/_space/apps/x?page=inbox", "/api/chat/attachments/1", "/settings", "//evil.example/"]) expect(panelRoute(p)).toBeNull();
  });
  test("only on the Space's own origin", () => {
    const space = "http://127.0.0.1:8700/";
    expect(panelPath("http://127.0.0.1:8700/?page=settings", space)).toBe("/#settings");
    expect(panelPath("http://127.0.0.1:8700/#order=4", space)).toBe("/#order=4");
    expect(panelPath("http://127.0.0.1:8700/", space)).toBe("/");
    expect(panelPath("http://127.0.0.1:8700/_space/apps/model-watch", space)).toBeNull();
    expect(panelPath("http://127.0.0.1:9083/?page=settings", space)).toBeNull();
    expect(panelPath("https://example.com/?page=settings", space)).toBeNull();
  });
  test("what every kind of address opens", () => {
    const space = "http://127.0.0.1:8700/";
    const apps: Entry[] = [
      { kind: "app", ref: "ai-todo", title: "Todo", link: "http://127.0.0.1:8970/?lang={lang}" } as Entry,
      { kind: "app", ref: "model-watch", title: "Model Watch", link: "/_space/apps/model-watch", reach: "link" } as Entry,
      // A catalogue entry whose link is a built-in's page (an older or another Space's shape).
      { kind: "app", ref: "space-settings", title: "Settings", link: "/?page=settings" } as Entry,
    ];
    const ctx = { space, lang: "en", apps, name: "This Mac" };
    const cases: [string, OpenAction][] = [
      ["http://127.0.0.1:8700/?page=settings", { kind: "panel", path: "/#settings" }],
      ["http://127.0.0.1:8700/#order=7", { kind: "panel", path: "/#order=7" }],
      ["http://127.0.0.1:8700/", { kind: "panel", path: "/" }],
      ["http://127.0.0.1:8700/?page=chat&agent=space%2Fassistant&session=abc", { kind: "panel", path: "/#chat=space%2Fassistant&session=abc" }],
      ["http://127.0.0.1:8970/?todo=96", { kind: "tab", id: "app:ai-todo", title: "Todo", url: "http://127.0.0.1:8970/?todo=96" }],
      ["http://127.0.0.1:8700/_space/apps/model-watch", { kind: "tab", id: "app:model-watch", title: "Model Watch", url: "http://127.0.0.1:8700/_space/apps/model-watch" }],
      ["http://127.0.0.1:8700/api/chat/attachments/1", { kind: "tab", id: "page:http://127.0.0.1:8700/api/chat/attachments/1", title: "This Mac", url: "http://127.0.0.1:8700/api/chat/attachments/1" }],
      ["https://usage.dailie.ai/?range=today", { kind: "external", url: "https://usage.dailie.ai/?range=today" }],
    ];
    for (const [url, want] of cases) expect([url, routeUrl(url, ctx)]).toEqual([url, want]);
    expect(openEntry(apps[2]!, ctx)).toEqual({ kind: "panel", path: "/#settings" });
    expect(openEntry(apps[1]!, ctx)).toMatchObject({ kind: "tab", id: "app:model-watch" });
  });
  test("a built-in by name, as aispace://open and --open name it", () => {
    expect(builtinOf("settings")).toBe("settings");
    expect(builtinOf("builtin:orders")).toBe("orders");
    expect(builtinOf("builtin:nope")).toBeNull();
    expect(builtinOf("ai-todo")).toBeNull();
  });
});

describe("a blank tab", () => {
  test("two looks at nothing make it empty, two without an answer hung; anything shown is fine", () => {
    const none = { answered: true as const, text: 0, things: 0 };
    const silent = { answered: false as const };
    expect(blankProblem([none])).toBeNull();
    expect(blankProblem([none, none])).toBe("empty");
    expect(blankProblem([silent, silent])).toBe("hung");
    expect(blankProblem([silent, none])).toBeNull();
    expect(blankProblem([none, { answered: true, text: 12, things: 0 }])).toBeNull();
    expect(blankProblem([none, { answered: true, text: 0, things: 1 }])).toBeNull();
  });
});

describe("writes that change the counts", () => {
  test("inbox, runs, the catalogue and sign-in are read again at once; other writes wait", () => {
    for (const p of ["/api/inbox/read-all", "/api/inbox/mark", "/api/agents/notes/writer/chat", "/api/apps/notes/uninstall", "/api/app-catalog/install", "/api/auth/login", "/api/panel/packages", "/api/orders"]) expect(writeChangesLive(p)).toBe(true);
    for (const p of ["/api/panel/layout", "/api/model/gateway", "/api/inboxes", "/api/panel/usage/device", "/api/authx"]) expect(writeChangesLive(p)).toBe(false);
  });
});

describe("an app's new windows", () => {
  const origins = ["http://127.0.0.1:4100"];
  const ask = (o: Partial<Parameters<typeof decidePopup>[0]>) => decidePopup({ url: "http://127.0.0.1:4100/present", from: "http://127.0.0.1:4100/deck/1", origins, gesture: true, open: 0, named: false, ...o });
  test("its own origin after a gesture: a window of the client", () => {
    expect(ask({})).toBe("window");
    expect(ask({ url: "about:blank" })).toBe("window");
    expect(ask({ url: "" })).toBe("window");
    expect(ask({ url: "https://slides.example.com/present", from: "https://slides.example.com/", origins: tabOrigins("https://slides.example.com/deck") })).toBe("window");
  });
  test("no gesture: nothing, whatever the address", () => {
    expect(ask({ gesture: false })).toBe("deny");
    expect(ask({ gesture: false, url: "https://example.com/" })).toBe("deny");
  });
  test("another origin goes to the browser; another port is another origin", () => {
    expect(ask({ url: "https://example.com/" })).toBe("external");
    expect(ask({ url: "http://127.0.0.1:4101/present" })).toBe("external");
    expect(ask({ url: "mailto:a@b.c" })).toBe("external");
  });
  test("a page that left the app's origins opens no window of the client", () => {
    expect(ask({ from: "https://elsewhere.example/" })).toBe("external");
    expect(ask({ from: "https://elsewhere.example/", url: "about:blank" })).toBe("deny");
    expect(ask({ from: "https://elsewhere.example/", url: "https://elsewhere.example/popup" })).toBe("external");
  });
  test("a named window is reused; past the cap nothing opens", () => {
    expect(ask({ named: true })).toBe("reuse");
    expect(ask({ named: true, open: POPUP_MAX })).toBe("reuse");
    expect(ask({ open: POPUP_MAX - 1 })).toBe("window");
    expect(ask({ open: POPUP_MAX })).toBe("deny");
  });
  test("the size the page asks for, kept sensible", () => {
    expect(popupSize("")).toEqual({ width: 1100, height: 760 });
    expect(popupSize("width=800,height=600,noopener")).toEqual({ width: 800, height: 600 });
    expect(popupSize("popup, width=10, height=99999")).toEqual({ width: 320, height: 2400 });
    expect(popupSize("innerWidth=900")).toEqual({ width: 900, height: 760 });
  });
});

describe("an app's own origins", () => {
  // The owner's Web Slides: opened at the Space's package entry on loopback, which redirects with a
  // ticket to the app's own per-app origin, where its page and its Present link (relative) are.
  const space = "http://127.0.0.1:8700";
  const entry = `${space}/_space/apps/web-slides`;
  const app = "http://web-slides-0123456789abcdef.localhost:8702";
  const ticket = `${app}/_space/package-session?ticket=abc`;
  const own = (() => {
    const o = tabOrigins(entry);
    const added = redirectOrigin(entry, ticket, o);
    return added ? [...o, added] : o;
  })();
  test("the Space's redirect to the package-session path makes that origin the tab's own", () => {
    expect(tabOrigins(entry)).toEqual([space]);
    expect(own).toEqual([space, app]);
    // The direct origin and a public per-app name, the same way.
    expect(redirectOrigin("https://space.lan.ai-space.win:8443/_space/apps/x", "https://x-1.space.lan.ai-space.win:8443/_space/package-session?ticket=t", ["https://space.lan.ai-space.win:8443"])).toBe("https://x-1.space.lan.ai-space.win:8443");
  });
  test("nothing else joins: other redirects, other paths, redirects from another site", () => {
    // An access layer's sign-in in front of the entry.
    expect(redirectOrigin(entry, "https://team.cloudflareaccess.com/cdn-cgi/access/login?x=1", [space])).toBeNull();
    expect(redirectOrigin(entry, `${app}/present/1/`, [space])).toBeNull();
    // A site the page navigated to that redirects to such a path.
    expect(redirectOrigin("https://evil.example/go", "https://evil2.example/_space/package-session?ticket=t", [space])).toBeNull();
    expect(redirectOrigin(entry, "javascript:alert(1)", [space])).toBeNull();
    expect(redirectOrigin(entry, `${space}/_space/package-session?ticket=t`, [space])).toBeNull();
  });
  test("Present on the app's own origin, after the Space's redirect: a window of the client (noopener or not)", () => {
    const present = { url: `${app}/present/0gwy2a4s5e1e/`, from: `${app}/#/d/0gwy2a4s5e1e`, gesture: true, open: 0, named: false };
    expect(decidePopup({ ...present, origins: own })).toBe("window");
    // What the owner's client did before: the catalogue's origin alone.
    expect(decidePopup({ ...present, origins: tabOrigins(entry) })).toBe("external");
  });
  test("a tab the app's page later navigated to another site gets no window of the client there", () => {
    expect(decidePopup({ url: "https://other.example/pop", from: "https://other.example/", origins: own, gesture: true, open: 0, named: false })).toBe("external");
    expect(decidePopup({ url: `${app}/present/1/`, from: "https://other.example/", origins: own, gesture: true, open: 0, named: false })).toBe("external");
  });
  test("links in the tab: the app's own origins stay, a click from them to another site leaves", () => {
    expect(tabNavigation(`${app}/#/d/1`, true, `${app}/`, own)).toBe("allow");
    expect(tabNavigation(`${app}/present/1/`, true, `${app}/`, own)).toBe("allow");
    expect(tabNavigation("https://github.com/x", true, `${app}/`, own)).toBe("external");
    // Before, the app's page was not "home": its link to another site loaded in the tab.
    expect(tabNavigation("https://github.com/x", true, `${app}/`, tabOrigins(entry))).toBe("allow");
    // A page off them (an access layer's sign-in) keeps its links; frames stay.
    expect(tabNavigation("https://accounts.example/", true, "https://team.cloudflareaccess.com/login", own)).toBe("allow");
    expect(tabNavigation("https://embed.example/", false, `${app}/`, own)).toBe("allow");
    expect(tabNavigation("mailto:a@b.c", true, `${app}/`, own)).toBe("external");
  });
  test("the log line names origins only", () => {
    const line = popupLogLine({ url: `${app}/present/1/?k=secret`, from: `${app}/?ticket=t#x`, origins: own, gesture: true, open: 0, named: false }, "window");
    expect(line).toBe(`new window window (url ${app}, from ${app}, own ${space} ${app})`);
    expect(popupLogLine({ url: "", from: "mailto:a@b.c", origins: [], gesture: false, open: 0, named: false }, "deny")).toBe("new window deny (url blank, from mailto:, own none)");
  });
});
