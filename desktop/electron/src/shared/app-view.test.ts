/** The in-app app view's rules (shared/app-view.ts), the app route and the bridge's checks of them. */
import { describe, expect, test } from "bun:test";
import { asRect, isAppCommand } from "../main/validate.ts";
import {
  appWindowTitle,
  attachCredential,
  downloadName,
  evict,
  failProblem,
  navigationDecision,
  originOf,
  Origins,
  popupDecision,
  redirectDecision,
  responseProblem,
  STORE_APP,
  touch,
  viewKey,
  viewRect,
} from "./app-view.ts";
import { appAddress, storeAddress } from "./apps.ts";
import { parseRoute, routeHash } from "./routes.ts";

const SPACE = "http://127.0.0.1:8700";

describe("origins", () => {
  test("an origin is scheme, host and port of http(s) only", () => {
    expect(originOf("http://127.0.0.1:8700/_space/apps/x?y=1")).toBe("http://127.0.0.1:8700");
    expect(originOf("https://usage.example.com/")).toBe("https://usage.example.com");
    expect(originOf("file:///etc/passwd")).toBeNull();
    expect(originOf("javascript:alert(1)")).toBeNull();
    expect(originOf("not a url")).toBeNull();
    expect(originOf("")).toBeNull();
  });

  test("a view's origins: the Space's and the app address's; redirects add theirs", () => {
    const o = new Origins(SPACE, "http://127.0.0.1:9190/?lang=zh");
    expect(o.allows("http://127.0.0.1:8700/anything")).toBe(true);
    expect(o.allows("http://127.0.0.1:9190/page")).toBe(true);
    // Another port on the same host is another origin.
    expect(o.allows("http://127.0.0.1:9191/")).toBe(false);
    expect(o.allows("https://127.0.0.1:9190/")).toBe(false);
    o.learn("http://wpages-0123456789abcdef.localhost:8702/x");
    expect(o.allows("http://wpages-0123456789abcdef.localhost:8702/")).toBe(true);
    o.learn("file:///x");
    expect(o.list()).toHaveLength(3);
  });

  test("a Space-path app has one origin", () => {
    expect(new Origins(SPACE, `${SPACE}/_space/apps/model-watch`).list()).toEqual([SPACE]);
  });
});

describe("navigation policy", () => {
  const o = () => new Origins(SPACE, "http://127.0.0.1:9190/");

  test("links: the view's origins stay, http(s) and mailto go to the browser, the rest nowhere", () => {
    expect(navigationDecision("http://127.0.0.1:9190/p/2", o())).toBe("view");
    expect(navigationDecision(`${SPACE}/?page=store`, o())).toBe("view");
    expect(navigationDecision("https://example.com/", o())).toBe("external");
    expect(navigationDecision("mailto:a@b.c", o())).toBe("external");
    expect(navigationDecision("file:///etc/hosts", o())).toBe("deny");
    expect(navigationDecision("javascript:alert(1)", o())).toBe("deny");
    expect(navigationDecision("https://user:pw@example.com/", o())).toBe("deny");
    expect(navigationDecision("data:text/html,hi", o())).toBe("deny");
  });

  test("a redirect answered by the view's origin stays in the view and teaches the target", () => {
    const origins = new Origins(SPACE, `${SPACE}/_space/apps/wpages`);
    const gw = "http://wpages-0123456789abcdef.localhost:8702/_space/package-session?ticket=t";
    expect(redirectDecision(`${SPACE}/_space/apps/wpages`, gw, origins)).toEqual({ where: "view", learn: true });
    // An access layer's sign-in, redirected to by the app's own hostname.
    const app = new Origins(SPACE, "https://usage.example.com/");
    expect(redirectDecision("https://usage.example.com/", "https://team.cloudflareaccess.com/cdn-cgi/access/login", app)).toEqual({ where: "view", learn: true });
    expect(redirectDecision(`${SPACE}/a`, `${SPACE}/b`, origins)).toEqual({ where: "view", learn: false });
  });

  test("a redirect that started elsewhere follows the link rule", () => {
    const origins = new Origins(SPACE, "http://127.0.0.1:9190/");
    expect(redirectDecision("https://evil.example/", "https://other.example/", origins)).toEqual({ where: "external", learn: false });
    expect(redirectDecision(null, "https://other.example/", origins)).toEqual({ where: "external", learn: false });
    expect(redirectDecision(`${SPACE}/x`, "file:///etc/passwd", origins)).toEqual({ where: "deny", learn: false });
  });

  test("popups: the view's origins load in the same view, the rest in the browser", () => {
    expect(popupDecision("http://127.0.0.1:9190/page2", o())).toBe("view");
    expect(popupDecision(`${SPACE}/?page=store`, o())).toBe("view");
    expect(popupDecision("https://example.com/", o())).toBe("external");
    expect(popupDecision("about:blank", o())).toBe("deny");
  });
});

describe("the credential", () => {
  const req = (url: string, initiator = "", resourceType = "xhr", method = "GET") => ({ url, initiator, resourceType, method });

  test("the Space's own page: fetch, SSE, WebSocket and writes to the Space carry it", () => {
    expect(attachCredential(req(`${SPACE}/api/apps`, `${SPACE}/?page=store`), SPACE)).toBe(true);
    expect(attachCredential(req(`${SPACE}/api/agents/watch`, `${SPACE}/`, "other"), SPACE)).toBe(true);
    expect(attachCredential(req("ws://127.0.0.1:8700/api/terminal", `${SPACE}/`, "webSocket"), SPACE)).toBe(true);
    expect(attachCredential(req(`${SPACE}/api/x`, `${SPACE}/`, "xhr", "POST"), SPACE)).toBe(true);
  });

  test("a top-level GET of a Space page carries it (the app's entry, the store)", () => {
    expect(attachCredential(req(`${SPACE}/_space/apps/wpages`, "", "mainFrame"), SPACE)).toBe(true);
    expect(attachCredential(req(`${SPACE}/?page=store`, "http://127.0.0.1:9190/", "mainFrame"), SPACE)).toBe(true);
  });

  test("never to another origin, an app's own included, nor from another origin's page", () => {
    expect(attachCredential(req("http://127.0.0.1:9190/api/x", `${SPACE}/`), SPACE)).toBe(false);
    expect(attachCredential(req("http://127.0.0.1:8701/api/x", `${SPACE}/`), SPACE)).toBe(false);
    expect(attachCredential(req("https://127.0.0.1:8700/api/x", `${SPACE}/`), SPACE)).toBe(false);
    expect(attachCredential(req("http://wpages-0123456789abcdef.localhost:8702/", "", "mainFrame"), SPACE)).toBe(false);
    // An app page fetching, posting to, or opening a socket on the Space.
    expect(attachCredential(req(`${SPACE}/api/apps`, "http://127.0.0.1:9190/"), SPACE)).toBe(false);
    expect(attachCredential(req(`${SPACE}/api/x`, "http://127.0.0.1:9190/", "mainFrame", "POST"), SPACE)).toBe(false);
    expect(attachCredential(req("ws://127.0.0.1:8700/api/terminal", "http://127.0.0.1:9190/", "webSocket"), SPACE)).toBe(false);
    expect(attachCredential(req(`${SPACE}/x.png`, "http://127.0.0.1:9190/", "image"), SPACE)).toBe(false);
    // A subresource with no known initiator.
    expect(attachCredential(req(`${SPACE}/api/apps`, ""), SPACE)).toBe(false);
    expect(attachCredential(req("javascript:1", `${SPACE}/`), SPACE)).toBe(false);
  });
});

describe("the view's rectangle", () => {
  test("whole pixels inside the window's content", () => {
    expect(viewRect({ x: 0, y: 85, width: 1280, height: 715 }, { width: 1280, height: 800 })).toEqual({ x: 0, y: 85, width: 1280, height: 715 });
    expect(viewRect({ x: 0.4, y: 84.6, width: 1280.2, height: 715.5 }, { width: 1280, height: 800 })).toEqual({ x: 0, y: 85, width: 1280, height: 715 });
    // Larger than the window (a resize in flight): clamped.
    expect(viewRect({ x: -3, y: 85, width: 1400, height: 900 }, { width: 1280, height: 800 })).toEqual({ x: 0, y: 85, width: 1280, height: 715 });
  });

  test("nothing to show: null", () => {
    expect(viewRect(null, { width: 1280, height: 800 })).toBeNull();
    expect(viewRect({ x: 0, y: 85, width: 0, height: 700 }, { width: 1280, height: 800 })).toBeNull();
    expect(viewRect({ x: 0, y: 900, width: 100, height: 100 }, { width: 1280, height: 800 })).toBeNull();
    expect(viewRect({ x: Number.NaN, y: 0, width: 1, height: 1 }, { width: 1280, height: 800 })).toBeNull();
  });

  test("the bridge takes four finite numbers or hides the view", () => {
    expect(asRect({ x: 0, y: 85, width: 10, height: 10 })).toEqual({ x: 0, y: 85, width: 10, height: 10 });
    expect(asRect({ x: 0, y: "85", width: 10, height: 10 })).toBeNull();
    expect(asRect({ x: 0, y: 0, width: Infinity, height: 10 })).toBeNull();
    expect(asRect(null)).toBeNull();
    expect(isAppCommand("reload")).toBe(true);
    expect(isAppCommand("eval")).toBe(false);
  });
});

describe("load problems", () => {
  test("net errors: unreachable is offline, an aborted load is nothing, the rest an error", () => {
    expect(failProblem(-102)).toBe("offline"); // CONNECTION_REFUSED
    expect(failProblem(-105)).toBe("offline"); // NAME_NOT_RESOLVED
    expect(failProblem(-106)).toBe("offline"); // INTERNET_DISCONNECTED
    expect(failProblem(-3)).toBeNull(); // ABORTED (a refused navigation)
    expect(failProblem(-200)).toBe("error"); // CERT_COMMON_NAME_INVALID: never bypassed
  });

  test("responses: the Space's 401/403 and its sign-in redirect, any 5xx", () => {
    expect(responseProblem(`${SPACE}/_space/apps/x`, 401, SPACE)).toBe("signin");
    expect(responseProblem(`${SPACE}/?next=%2F_space%2Fapps%2Fx`, 200, SPACE)).toBe("signin");
    expect(responseProblem(`${SPACE}/?page=store`, 200, SPACE)).toBeNull();
    expect(responseProblem("http://127.0.0.1:9190/", 502, SPACE)).toBe("error");
    // An app's own 401 is the app's to show.
    expect(responseProblem("http://127.0.0.1:9190/", 401, SPACE)).toBeNull();
    expect(responseProblem("http://127.0.0.1:9190/?next=1", 200, SPACE)).toBeNull();
  });
});

describe("keys, title, the kept views, downloads, the route", () => {
  const k = (key: string, mods: Partial<{ meta: boolean; control: boolean; alt: boolean; shift: boolean }> = {}, type = "keyDown") => ({ type, key, meta: false, control: false, alt: false, shift: false, ...mods });

  test("Cmd on macOS, Ctrl elsewhere: R reloads, [ and ] go back and forward; Esc does nothing", () => {
    expect(viewKey(k("r", { meta: true }), "darwin")).toBe("reload");
    expect(viewKey(k("R", { meta: true }), "darwin")).toBe("reload");
    expect(viewKey(k("[", { meta: true }), "darwin")).toBe("back");
    expect(viewKey(k("]", { meta: true }), "darwin")).toBe("forward");
    expect(viewKey(k("r", { control: true }), "darwin")).toBeNull();
    expect(viewKey(k("r", { control: true }), "win32")).toBe("reload");
    expect(viewKey(k("[", { control: true }), "linux")).toBe("back");
    expect(viewKey(k("r", { meta: true }), "linux")).toBeNull();
    expect(viewKey(k("r", { meta: true, shift: true }), "darwin")).toBeNull();
    expect(viewKey(k("Escape"), "darwin")).toBeNull();
    expect(viewKey(k("r", { meta: true }, "keyUp"), "darwin")).toBeNull();
  });

  test("the window's title", () => {
    expect(appWindowTitle("W-Pages", "AI Space")).toBe("W-Pages — AI Space");
  });

  test("the three most recent views stay", () => {
    let order: string[] = [];
    for (const id of ["a", "b", "c"]) order = touch(order, id);
    order = touch(order, "a");
    expect(order).toEqual(["b", "c", "a"]);
    expect(evict(touch(order, "d"), 3)).toEqual({ order: ["c", "a", "d"], close: ["b"] });
    expect(evict(["a"], 3)).toEqual({ order: ["a"], close: [] });
  });

  test("downloads get a plain, free name", () => {
    const taken = new Set(["report.pdf", "report (1).pdf"]);
    expect(downloadName("report.pdf", (n) => taken.has(n))).toBe("report (2).pdf");
    expect(downloadName("../../etc/passwd", () => false)).toBe("passwd");
    expect(downloadName("a\\b\\c:d?.txt", () => false)).toBe("c_d_.txt");
    expect(downloadName("", () => false)).toBe("download");
    expect(downloadName(".hidden", () => false)).toBe("hidden");
  });

  test("the app route", () => {
    expect(parseRoute("#/app/wpages")).toEqual({ name: "app", id: "wpages" });
    expect(parseRoute("#/app/mac%2Fhive")).toEqual({ name: "app", id: "mac/hive" });
    expect(parseRoute(`#/app/${STORE_APP}`)).toEqual({ name: "app", id: STORE_APP });
    expect(parseRoute("#/app/%E0%A4%A")).toEqual({ name: "home" });
    expect(parseRoute("#/app/a%20b")).toEqual({ name: "home" });
    expect(parseRoute("#/app")).toEqual({ name: "home" });
    expect(routeHash({ name: "app", id: "mac/hive" })).toBe("#/app/mac%2Fhive");
    expect(parseRoute(routeHash({ name: "app", id: "persona-dial" }))).toEqual({ name: "app", id: "persona-dial" });
  });

  test("the addresses the view opens are the Space's (placeholders filled) and the store page", () => {
    expect(appAddress("/_space/apps/model-watch", SPACE, "zh")).toBe(`${SPACE}/_space/apps/model-watch`);
    expect(appAddress("http://127.0.0.1:9190/?lang={lang}", SPACE, "en")).toBe("http://127.0.0.1:9190/?lang=en");
    expect(storeAddress(SPACE)).toBe(`${SPACE}/?page=store`);
  });
});
