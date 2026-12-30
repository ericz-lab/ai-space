import { describe, expect, test } from "bun:test";
import type { Policy } from "./gate.ts";
import { personsClient } from "./caller.ts";
import { fromLoopback, guardHosts, hostAllowed, hostName, hostRules, localViewer, openBind, unknownHost } from "./hosts.ts";

const rules = hostRules({ panelHost: "space.example.com", domain: "apps.example.net", allowed: "box.tail1234.ts.net, *.lan.example.org" });

describe("hostAllowed", () => {
  test("IPs, localhost and requests without a Host pass", () => {
    for (const h of ["127.0.0.1:8700", "10.0.0.5", "[::1]:8700", "localhost:8700", "ai.space.localhost", null, ""]) expect(hostAllowed(h, rules)).toBe(true);
  });

  test("the panel host, the router's domain and its subdomains, and SPACE_ALLOWED_HOSTS pass", () => {
    for (const h of ["space.example.com", "SPACE.example.com.:443", "apps.example.net", "todo.apps.example.net", "box.tail1234.ts.net", "nas.lan.example.org"]) expect(hostAllowed(h, rules)).toBe(true);
  });

  test("any other name is refused, including look-alikes", () => {
    for (const h of ["evil.test:8700", "example.com", "space.example.com.evil.test", "evilapps.example.net", "lan.example.org", "localhost.evil.test"]) expect(hostAllowed(h, rules)).toBe(false);
  });

  test("a name under the direct domain is refused, even where the router's domain or SPACE_ALLOWED_HOSTS covers it", () => {
    const direct = hostRules({ domain: "example.com", allowed: "*.lan.example.com", direct: "lan.example.com" });
    for (const h of ["a.lan.example.com:8443", "lan.example.com", "A.LAN.example.com."]) expect(hostAllowed(h, direct)).toBe(false);
    for (const h of ["a.example.com", "notlan.example.com", "127.0.0.1:8700"]) expect(hostAllowed(h, direct)).toBe(true);
  });

  test("a name under the mesh domain is refused as well, next to the direct domain", () => {
    const both = hostRules({ domain: "example.com", allowed: "*.mesh.example.com", direct: "lan.example.com", mesh: "box.mesh.example.com" });
    for (const h of ["notes-0123456789abcdef.box.mesh.example.com:8443", "box.mesh.example.com", "a.lan.example.com:8443"]) expect(hostAllowed(h, both)).toBe(false);
    for (const h of ["other.mesh.example.com", "a.example.com", "100.64.0.5:8700"]) expect(hostAllowed(h, both)).toBe(true);
    expect(hostAllowed("a.box.mesh.example.com", hostRules({ allowed: "*.example.com", mesh: "box.mesh.example.com" }))).toBe(false);
  });

  test("hostName drops the port and keeps IPv6 brackets", () => {
    expect(hostName("Evil.Test:8700")).toBe("evil.test");
    expect(hostName("[::1]:8700")).toBe("[::1]");
  });
});

describe("guardHosts", () => {
  const ok = () => new Response("ok");
  const routes = { "/api/owner": { POST: ok }, "/api/fn": ok, "/healthz": ok, "/api/peer/snapshot": { GET: ok } };
  const policies = new Map<string, Policy>([["/healthz", "public"], ["/api/peer/snapshot", "self"]]);
  const guarded = guardHosts(routes, policies, { rules, hasCredential: async (req) => req.headers.get("authorization") === "Bearer good" });
  const call = (h: unknown, host: string, headers: Record<string, string> = {}) =>
    (h as (req: Request, server: unknown) => Promise<Response>)(new Request(`http://${host}/x`, { method: "POST", headers: { host, origin: `http://${host}`, ...headers } }), undefined);

  test("a rebinding page (its own name in Host and Origin, no credential) is refused", async () => {
    const r = await call(guarded["/api/owner"].POST, "evil.test:8700");
    expect(r.status).toBe(421);
    expect((await call(guarded["/api/fn"], "evil.test:8700")).status).toBe(421);
  });

  test("a known name passes", async () => {
    expect((await call(guarded["/api/owner"].POST, "127.0.0.1:8700")).status).toBe(200);
    expect((await call(guarded["/api/owner"].POST, "space.example.com")).status).toBe(200);
  });

  test("an unknown name with a credential this space issued passes (a hub, an app, a device)", async () => {
    expect((await call(guarded["/api/owner"].POST, "space-david.example.com", { authorization: "Bearer good" })).status).toBe(200);
    expect((await call(guarded["/api/owner"].POST, "space-david.example.com", { authorization: "Bearer junk" })).status).toBe(421);
  });

  test("public and self routes are not checked", async () => {
    expect(guarded["/healthz"]).toBe(ok);
    expect(guarded["/api/peer/snapshot"].GET).toBe(ok);
  });
});

describe("unknownHost", () => {
  const req = (host: string, headers: Record<string, string> = {}) => new Request(`http://${host}/api/delegations`, { headers: { host, ...headers } });

  test("a self route's owner without a token is refused for an unknown name (a rebinding page), as guardHosts refuses", async () => {
    const r = unknownHost(req("evil.test:8700"), rules);
    expect(r?.status).toBe(421);
    expect((await r!.json()).error).toContain('host "evil.test"');
  });

  test("a known name, or any request with a token (the route checks it), passes", () => {
    expect(unknownHost(req("127.0.0.1:8700"), rules)).toBeUndefined();
    expect(unknownHost(req("space.example.com"), rules)).toBeUndefined();
    expect(unknownHost(req("evil.test:8700", { authorization: "Bearer srt_x" }), rules)).toBeUndefined();
  });
});

describe("fromLoopback and localViewer", () => {
  const at = (address: string) => ({ requestIP: () => ({ address }) });
  const req = (path = "/api/apps", headers: Record<string, string> = {}) => new Request(`http://127.0.0.1:8700${path}`, { headers });

  test("a loopback peer with no forwarding header is this machine", () => {
    for (const ip of ["127.0.0.1", "127.3.4.5", "::1", "::ffff:127.0.0.1"]) expect(fromLoopback(req(), at(ip))).toBe(true);
    for (const ip of ["192.168.1.5", "10.0.0.1", "::ffff:10.0.0.1"]) expect(fromLoopback(req(), at(ip))).toBe(false);
    for (const h of ["x-forwarded-for", "forwarded", "cf-connecting-ip", "x-real-ip"]) expect(fromLoopback(req("/api/apps", { [h]: "203.0.113.9" }), at("127.0.0.1"))).toBe(false);
    // An in-process call has no peer address.
    expect(fromLoopback(req(), undefined)).toBe(false);
    expect(fromLoopback(req(), { requestIP: () => null })).toBe(false);
  });

  test("a viewer here unless switched off, a peer's /api/peer call or not a person's client", () => {
    const client = () => true;
    expect(localViewer(req(), at("127.0.0.1"), { client })).toBe(true);
    expect(localViewer(req(), at("127.0.0.1"), { on: false, client })).toBe(false);
    expect(localViewer(req("/api/peer/snapshot"), at("127.0.0.1"), { client })).toBe(false);
    expect(localViewer(req(), at("192.168.1.5"), { client })).toBe(false);
    expect(localViewer(req(), at("127.0.0.1"), { client: () => false })).toBe(false);
  });

  test("a person's client: no bearer or a device credential, never another bearer, the operator's included", () => {
    const opts = { isDevice: (t: string) => t === "spd_phone" };
    const as = (token?: string) => personsClient(req("/api/apps", token ? { authorization: `Bearer ${token}` } : {}), opts);
    expect(as()).toBe(true);
    expect(as("spd_phone")).toBe(true);
    // The operator token is what agent runs, jobs and scripts call with: their links are read elsewhere.
    for (const t of ["operator-token", "app-token", "hub-token", "consumer-key", "spd_revoked"]) expect(as(t)).toBe(false);
  });
});

test("a Server other machines reach that asks nobody to sign in is told at boot; loopback and the built-in sign-in are not", () => {
  for (const h of ["0.0.0.0", "::", "[::]", "192.168.4.131"]) expect(openBind(h, "external")).toContain(`SPACE_HOST=${h}`);
  for (const h of ["127.0.0.1", "127.0.0.2", "localhost", "::1", "[::1]"]) expect(openBind(h, "external")).toBeUndefined();
  expect(openBind("0.0.0.0", "builtin")).toBeUndefined();
});
