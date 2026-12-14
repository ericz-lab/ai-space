import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createAuthRoutes } from "../auth/api.ts";
import { SESSION_COOKIE, composeRoutes, cookieValue, gateRoutes, type AuthMode } from "../auth/gate.ts";
import { AuthService } from "../auth/service.ts";
import { AuthStore } from "../auth/store.ts";
import { parseManifest } from "../manifest/manifest.ts";
import type { RegisteredApp } from "../panel/registry.ts";
import { resolveLink } from "../panel/view.ts";
import { AssistantSessions, createAssistantOpenRoutes, localOpenFor, safeNext, SESSION_MS, TICKET_MS } from "./direct-session.ts";

/** Signing in on the direct origin (docs/assistant.md#signing-in-on-the-direct-origin): the panel's side. */

const DIRECT = "https://board.lan.example.com:8443";
const entry = (yaml: string, localUrl?: string): RegisteredApp => {
  const manifest = parseManifest(yaml, "/apps/x");
  return { manifest: { ...manifest, url: `https://${manifest.app}.example.com/` }, manifestOnly: false, registeredAt: 0, ...(localUrl ? { localUrl } : {}) };
};
const APPS: Record<string, RegisteredApp> = {
  board: entry("name: board\nagents: [{ name: analyst }]\nassistant: { agent: analyst }\n", "http://127.0.0.1:8740/"),
  plain: entry("name: plain\nagents: [{ name: helper }]\n", "http://127.0.0.1:8750/"),
  far: entry("name: far\nagents: [{ name: analyst }]\nassistant: { agent: analyst }\n", "http://127.0.0.1:8760/"),
};

type H = (req: Request & { params: Record<string, string> }, server?: unknown) => Response | Promise<Response>;

/** The open route behind the gate and the auth routes, as index.ts composes them. */
async function setup(mode: AuthMode = "builtin", openMode: "ticket" | "trusted" = "ticket") {
  const auth = new AuthService(new AuthStore(new Database(":memory:")), { hashCost: { memoryCost: 1024, timeCost: 1 } });
  await auth.init("correct horse");
  const login = await auth.login("correct horse", { client: "t" });
  if (!login.ok) throw new Error("login failed");
  const device = auth.addDevice("laptop").token;
  const sessions = new AssistantSessions({ live: (id) => auth.sessions().some((s) => s.id === id) });
  const open = createAssistantOpenRoutes({
    mode: openMode,
    app: (name) => APPS[name],
    origins: () => new Map([["board", DIRECT]]),
    sessions,
    panelSession: (req) => auth.verify(cookieValue(req, SESSION_COOKIE))?.id,
    localViewer: () => true,
  });
  const { routes, policies } = composeRoutes([["owner", open], ["owner", createAuthRoutes({ mode, auth, onLogout: () => sessions.endAll() })]], { "/api/auth/logout": "public" });
  const gated = gateRoutes(routes, policies, { mode, auth, operatorToken: "op", isAppCredential: async (t) => t === "app-token" }) as unknown as Record<string, Record<string, H>>;
  const get = (app: string, headers: Record<string, string> = {}, query = "?path=%2Fnotes%3Fx%3D1") =>
    gated["/_space/open/:app"]!.GET!(Object.assign(new Request(`http://127.0.0.1:8700/_space/open/${app}${query}`, { headers: { "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate", ...headers } }), { params: { app } }));
  const cookie = { cookie: `${SESSION_COOKIE}=${login.token}` };
  return { auth, sessions, get, cookie, device, token: login.token, gated, sessionId: login.session.id };
}

/** The ticket a 303 to the direct origin's session route carries, and that route's `next`. */
const ticketOf = (r: Response) => {
  const u = new URL(r.headers.get("location") ?? "http://none/");
  return { origin: u.origin, path: u.pathname, ticket: u.searchParams.get("ticket"), next: u.searchParams.get("next") };
};

describe("the panel's open entry issues a ticket", () => {
  test("for the owner's browser session: a 303 to the app's direct origin, the ticket bound to the app, that origin and the session", async () => {
    const { get, cookie, sessions, sessionId } = await setup();
    const r = await get("board", cookie);
    expect(r.status).toBe(303);
    expect(r.headers.get("referrer-policy")).toBe("no-referrer");
    expect(r.headers.get("cache-control")).toBe("no-store");
    const t = ticketOf(r);
    expect(t).toMatchObject({ origin: DIRECT, path: "/_space/assistant/session", next: "/notes?x=1" });
    expect(sessions.redeem(t.ticket!, "board", DIRECT)).toBeTruthy();
    expect(sessionId).toBeGreaterThan(0);
  });

  test("never for a bearer: the operator token, a device's own call, an app's token; never signed out", async () => {
    const { get, device, cookie, sessions } = await setup();
    // The operator token passes the gate (the CLI, agent runs, scripts) but asks on behalf of nobody.
    expect((await get("board", { authorization: "Bearer op" })).status).toBe(403);
    // A device credential is the owner on its device, but its web view signs in with a session; a bare bearer is a program's.
    expect((await get("board", { authorization: `Bearer ${device}` })).status).toBe(403);
    expect((await get("board", { authorization: `Bearer ${device}`, ...cookie })).status).toBe(403);
    // An app's token cannot reach an owner route at all; an unknown one is refused by the gate.
    expect((await get("board", { authorization: "Bearer app-token" })).status).toBe(401);
    expect((await get("board", { authorization: "Bearer forged" })).status).toBe(401);
    // No session: the sign-in page, which comes back here.
    const nav = await get("board");
    expect(nav.status).toBe(302);
    expect(nav.headers.get("location")).toStartWith("/?next=%2F_space%2Fopen%2Fboard");
    expect(sessions.size.tickets).toBe(0);
  });

  test("never for another site's navigation, a bad path, or an app that does not open signed in", async () => {
    const { get, cookie, sessions } = await setup();
    expect((await get("board", { ...cookie, "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await get("board", { ...cookie, "sec-fetch-site": "same-site" })).status).toBe(403);
    // Typed in the address bar, or opened by the desktop client: no site.
    expect((await get("board", { ...cookie, "sec-fetch-site": "none" })).status).toBe(303);
    for (const bad of ["//evil.example/", "/\\evil.example", "https://evil.example/", "x"]) expect((await get("board", cookie, `?path=${encodeURIComponent(bad)}`)).status).toBe(400);
    expect((await get("plain", cookie)).status).toBe(404);
    expect((await get("ghost", cookie)).status).toBe(404);
    expect(sessions.size.tickets).toBe(1);
  });

  test("an app with no direct site now opens where it did before: loopback for a viewer here", async () => {
    const { get, cookie, sessions } = await setup();
    const r = await get("far", cookie);
    expect(r.status).toBe(303);
    expect(r.headers.get("location")).toBe("http://127.0.0.1:8760/notes?x=1");
    expect(sessions.size.tickets).toBe(0);
  });

  test("trusted (external, no operator token): straight to the direct origin, no ticket", async () => {
    const { get, sessions } = await setup("external", "trusted");
    const r = await get("board");
    expect(r.status).toBe(303);
    expect(r.headers.get("location")).toBe(`${DIRECT}/notes?x=1`);
    expect((await get("board", { authorization: "Bearer op" })).status).toBe(403);
    expect(sessions.size.tickets).toBe(0);
  });

  test("signing out of the panel ends every ticket and session; a request without a live session ends nothing", async () => {
    const { get, cookie, sessions, gated } = await setup();
    const s = sessions.redeem(ticketOf(await get("board", cookie)).ticket!, "board", DIRECT)!;
    const pending = ticketOf(await get("board", cookie)).ticket!;
    const logout = (headers: Record<string, string>) => gated["/api/auth/logout"]!.POST!(Object.assign(new Request("http://127.0.0.1:8700/api/auth/logout", { method: "POST", headers }), { params: {} }));
    // Another program on the machine posting a sign-out without the cookie: nothing ends.
    expect((await logout({})).status).toBe(200);
    expect(sessions.valid(s, "board", DIRECT)).toBe(true);
    expect((await logout(cookie)).status).toBe(200);
    expect(sessions.valid(s, "board", DIRECT)).toBe(false);
    expect(sessions.redeem(pending, "board", DIRECT)).toBeUndefined();
  });

  test("a session lasts while its panel session does: a revoked panel session (Settings, the CLI) ends it", async () => {
    const { get, cookie, sessions, auth, sessionId } = await setup();
    const s = sessions.redeem(ticketOf(await get("board", cookie)).ticket!, "board", DIRECT)!;
    expect(sessions.valid(s, "board", DIRECT)).toBe(true);
    auth.revoke(sessionId);
    expect(sessions.valid(s, "board", DIRECT)).toBe(false);
  });
});

describe("tickets and sessions", () => {
  test("single use, short lived, capped; a session lasts its time and keeps its app and origin", () => {
    let now = 0;
    const s = new AssistantSessions({ live: () => true, now: () => now });
    const t = s.issue("board", DIRECT, 1);
    expect(s.redeem(t, "board", DIRECT.toUpperCase())).toBeTruthy();
    // The router's origin names its port; a browser on 443 sends none.
    expect(s.redeem(s.issue("board", "https://board.lan.example.com:443", 1), "board", "https://board.lan.example.com")).toBeTruthy();
    expect(s.redeem(t, "board", DIRECT)).toBeUndefined();
    const late = s.issue("board", DIRECT, 1);
    now += TICKET_MS;
    expect(s.redeem(late, "board", DIRECT)).toBeUndefined();
    const sess = s.redeem(s.issue("board", DIRECT, 1), "board", DIRECT)!;
    // The same browser opening it again keeps its cookie.
    expect(s.redeem(s.issue("board", DIRECT, 1), "board", DIRECT, sess)).toBe(sess);
    expect(s.valid(sess, "other", DIRECT)).toBe(false);
    expect(s.valid(sess, "board", "https://board.lan.example.com:9443")).toBe(false);
    now += SESSION_MS - 1;
    expect(s.valid(sess, "board", DIRECT)).toBe(true);
    now += 1;
    expect(s.valid(sess, "board", DIRECT)).toBe(false);
    // Capped: the oldest ticket goes first, nothing throws.
    const first = s.issue("board", DIRECT, 1);
    for (let i = 0; i < 64; i++) s.issue("board", DIRECT, 1);
    expect(s.size.tickets).toBe(64);
    expect(s.redeem(first, "board", DIRECT)).toBeUndefined();
  });

  test("safeNext: a path on the same origin only", () => {
    for (const ok of ["/", "/notes?x=1#a", "/a/b%2F/c", "/?next=//evil"]) expect(safeNext(ok)).toBe(ok);
    expect(safeNext(null)).toBe("/");
    for (const bad of ["", "notes", "//evil.example", "///evil", "/\\evil", "\\\\evil", "https://evil.example/", "javascript:alert(1)", "/\t/evil", "/\n/evil", "/ x", `/${"a".repeat(2048)}`]) expect(safeNext(bad)).toBeUndefined();
  });
});

describe("the link rule", () => {
  test("only an app with an assistant, a loopback address and a Space that can sign it in gets the open entry", () => {
    const board = APPS.board!.manifest;
    expect(localOpenFor(board, "http://127.0.0.1:8740/docs?lang={lang}", "ticket")).toBe("/_space/open/board?path=%2Fdocs%3Flang%3D%7Blang%7D");
    expect(localOpenFor(board, "http://127.0.0.1:8740", "trusted")).toBe("/_space/open/board?path=%2F");
    expect(localOpenFor(board, "http://127.0.0.1:8740/", undefined)).toBeUndefined();
    expect(localOpenFor(board, undefined, "ticket")).toBeUndefined();
    expect(localOpenFor(APPS.plain!.manifest, "http://127.0.0.1:8750/", "ticket")).toBeUndefined();
    expect(localOpenFor({ ...board, status: "archived" }, "http://127.0.0.1:8740/", "ticket")).toBeUndefined();
  });

  test("links resolve against the open entry's path and stay open entries", () => {
    const m = { ...APPS.board!.manifest, url: "/_space/open/board?path=%2Fdocs%2Fpage" };
    expect(resolveLink(m, "/n/1")).toBe("/_space/open/board?path=%2Fn%2F1");
    expect(resolveLink(m, "other?x=1")).toBe("/_space/open/board?path=%2Fdocs%2Fother%3Fx%3D1");
    expect(resolveLink(m, "#top")).toBe("/_space/open/board?path=%2Fdocs%2Fpage%23top");
    expect(resolveLink(m, "https://elsewhere.example/")).toBe("https://elsewhere.example/");
    expect(resolveLink(m, undefined)).toBe(m.url);
  });
});
