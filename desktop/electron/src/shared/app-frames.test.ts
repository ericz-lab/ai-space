import { describe, expect, test } from "bun:test";
import { readFrames } from "../../../../src/web/shell/client-frames.ts";
import { decodeCatalogue } from "../core/catalogue.ts";
import { asOwnTab, type FrameLike, framePatterns, framesScript, helpedOrigins, leadsAway, readSetCookie, withCookies } from "./app-frames.ts";

const row = (id: string, url: string, more = {}) => ({ id, title: id, url, status: "active", service: { port: 1, health: "ok" }, ...more });
const apps = (...rows: unknown[]) => decodeCatalogue({ apps: { apps: rows }, agents: { agents: [] }, widgets: { widgets: [] } }).apps;
const DESK = "https://desk.apps.test";

test("the Space's own apps on another site are helped; what a browser frames, a package, a website and plain http are not", () => {
  const list = apps(
    row("think/desk", `${DESK}/?lang={lang}&accent={accent}`, { peer: "think" }),
    row("think/desk2", `${DESK}/two`),
    row("notes", "http://127.0.0.1:9000/"),
    row("near", "https://near.example.com/"),
    row("pack", "/_space/apps/pack?lang={lang}"),
    row("site", "https://site.other.test/", { manifestOnly: true }),
    row("plain", "http://plain.apps.test/"),
  );
  expect(helpedOrigins(list, "http://127.0.0.1:8700/", "zh")).toEqual([DESK, "https://near.example.com"]);
  expect(helpedOrigins(list, "https://space.example.com/", "zh")).toEqual([DESK]);
  expect(framePatterns([DESK])).toEqual([`${DESK}/*`, "wss://desk.apps.test/*"]);
});

describe("which request counts as the app's own tab's", () => {
  const frame = (origin: string, parent: FrameLike | null): FrameLike => ({ origin, parent });
  const main = frame("http://127.0.0.1:8700", null);
  const desk = frame(DESK, main), evil = frame("https://evil.test", main);
  const get = (type: string, url = `${DESK}/x`) => ({ url, method: "GET", type });
  test("what the app's page asks its own origin for, a socket too", () => {
    expect(asOwnTab(get("xhr"), desk, main)).toBe(true);
    expect(asOwnTab(get("webSocket", "wss://desk.apps.test/ws"), desk, main)).toBe(true);
    expect(asOwnTab(get("xhr"), frame(DESK, desk), main)).toBe(true);
  });
  test("never another page's: the shell's, another site's frame, one inside the app, or the app inside another site", () => {
    expect(asOwnTab(get("xhr"), main, main)).toBe(false);
    expect(asOwnTab(get("xhr"), evil, main)).toBe(false);
    expect(asOwnTab(get("image"), frame("https://evil.test", desk), main)).toBe(false);
    expect(asOwnTab(get("xhr"), frame(DESK, evil), main)).toBe(false);
    expect(asOwnTab(get("xhr"), null, main)).toBe(false);
    expect(asOwnTab(get("xhr"), desk, frame("http://127.0.0.1:8700", null))).toBe(false);
  });
  test("a frame's load: in the shell or in the app; a form only from the app itself", () => {
    expect(asOwnTab(get("subFrame"), frame("null", main), main)).toBe(true);
    expect(asOwnTab(get("subFrame"), frame("null", desk), main)).toBe(true);
    expect(asOwnTab(get("subFrame"), frame("null", evil), main)).toBe(false);
    const post = { ...get("subFrame"), method: "POST" };
    expect(asOwnTab(post, desk, main)).toBe(false);
    expect(asOwnTab({ ...post, from: "https://evil.test" }, desk, main)).toBe(false);
    expect(asOwnTab({ ...post, from: DESK }, desk, main)).toBe(true);
  });
});

test("cookies: what the browser sent stays, the jar's others join", () => {
  const jar = [{ name: "a", value: "old" }, { name: "b", value: "2=2" }];
  expect(withCookies(undefined, jar)).toBe("a=old; b=2=2");
  expect(withCookies("a=1; p=9", jar)).toBe("a=1; p=9; b=2=2");
});

test("an answer's cookie is kept with its own limits; the browser keeps SameSite=None itself", () => {
  const now = Date.UTC(2026, 11, 26), read = (line: string) => readSetCookie(line, `${DESK}/a`, now);
  expect(read("s=1=2; Path=/; SameSite=Lax; Secure; HttpOnly")).toEqual({ url: `${DESK}/a`, name: "s", value: "1=2", path: "/", secure: true, httpOnly: true, sameSite: "lax", gone: false });
  expect(read("s=1")).toEqual({ url: `${DESK}/a`, name: "s", value: "1", secure: false, httpOnly: false, sameSite: "unspecified", gone: false });
  expect(read("s=1; Domain=apps.test; samesite=STRICT; Max-Age=60; Expires=Thu, 01 Jan 1970 00:00:00 GMT")).toMatchObject({ domain: "apps.test", sameSite: "strict", expirationDate: now / 1000 + 60, gone: false });
  expect(read("s=; Expires=Thu, 01 Jan 1970 00:00:00 GMT")).toMatchObject({ value: "", gone: true });
  expect(read("s=; Max-Age=0")).toMatchObject({ gone: true });
  for (const line of ["s=1; Secure; SameSite=None; Partitioned", "=1", "nothing"]) expect(read(line)).toBeNull();
});

test("only a redirect to another origin leads away", () => {
  expect(leadsAway(302, "https://team.access.test/login?x=1", `${DESK}/`)).toBe("https://team.access.test/login?x=1");
  for (const [status, to] of [[302, "/home"], [302, `${DESK}/home`], [200, "https://team.access.test/"], [302, undefined]] as const) expect(leadsAway(status, to, `${DESK}/`)).toBeNull();
});

test("the page reads what the client writes", () => {
  const root = new Map<string, string>();
  const document = { documentElement: { getAttribute: (k: string) => root.get(k) ?? null, setAttribute: (k: string, v: string) => root.set(k, v) } };
  new Function("document", framesScript({ open: [DESK], signIn: [DESK] }))(document);
  expect(readFrames(root.get("data-client-frames") ?? null)).toEqual({ open: [DESK], signIn: [DESK] });
});
