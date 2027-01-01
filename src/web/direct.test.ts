import { describe, expect, test } from "bun:test";
import type { KV } from "./storage.ts";
import { DIRECT_KEY, type DirectApp, MESH_KEY, PROBE_TTL_MS, appHref, directLinks, dueSpaces, fetchNear, hostConfirmed, hostDirect, loadDirectOpen, loadMeshOpen, meshLinks, probeAllowed, probePlan, probeSpace, probeTargets, saveDirectOpen, saveMeshOpen } from "./direct.ts";

const memory = (): KV & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
};

// A hub's list: M's app over a peer link with its direct site, the hub's own app with one, a package M shares, another Space's app.
const apps: DirectApp[] = [
  { url: "https://notes.example.com/docs?lang={lang}", peer: "mac", direct: { url: "https://notes.lan.example.com:8443/docs?lang={lang}", space: "m" } },
  { url: "https://todo.example.com/", peer: "mac", direct: { url: "https://todo.lan.example.com:8443/", space: "m" } },
  { url: "https://hub-app.example.com/", direct: { url: "https://hub-app.lan.example.com:8443/", space: "hub" } },
  { url: "/_space/connections/c-1/apps/draw", connection: "c-1", spaceId: "m", peer: "mac" },
  { url: "/_space/connections/c-2/apps/draw", connection: "c-2", spaceId: "other", peer: "david" },
  { url: "/_space/apps/sketch" },
  { url: "https://far.example.net/", peer: "david" },
];

describe("the opt-in", () => {
  test("off unless this browser turned it on; blocked storage is off and never throws", () => {
    const kv = memory();
    expect(loadDirectOpen(kv)).toBe(false);
    saveDirectOpen(true, kv);
    expect(kv.data.get(DIRECT_KEY)).toBe("on");
    expect(loadDirectOpen(kv)).toBe(true);
    saveDirectOpen(false, kv);
    expect(kv.data.has(DIRECT_KEY)).toBe(false);
    const blocked: KV = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); }, removeItem: () => { throw new Error("blocked"); } };
    expect(loadDirectOpen(blocked)).toBe(false);
    expect(() => saveDirectOpen(true, blocked)).not.toThrow();
    expect(loadDirectOpen(undefined)).toBe(false);
  });

  test("only an https page that is not itself on loopback probes", () => {
    expect(probeAllowed({ protocol: "https:", hostname: "space.example.com" })).toBe(true);
    for (const loc of [{ protocol: "http:", hostname: "space.example.com" }, { protocol: "http:", hostname: "127.0.0.1" }, { protocol: "https:", hostname: "localhost" }, { protocol: "https:", hostname: "ai.space.localhost" }, { protocol: "https:", hostname: "[::1]" }]) expect(probeAllowed(loc)).toBe(false);
  });

  test("a page on loopback probes the mesh road only: another machine's apps do not open there by themselves", () => {
    for (const loc of [{ protocol: "http:", hostname: "127.0.0.1" }, { protocol: "http:", hostname: "localhost" }, { protocol: "https:", hostname: "ai.space.localhost" }]) {
      expect(probeAllowed(loc, "mesh")).toBe(true);
      expect(probeAllowed(loc, "direct")).toBe(false);
    }
    expect(probeAllowed({ protocol: "https:", hostname: "space.example.com" }, "mesh")).toBe(true);
    expect(probeAllowed({ protocol: "http:", hostname: "space.example.com" }, "mesh")).toBe(false);
  });
});

describe("probing", () => {
  test("one direct site per Space", () => {
    expect([...probeTargets(apps)]).toEqual([["m", "https://notes.lan.example.com:8443/docs?lang={lang}"], ["hub", "https://hub-app.lan.example.com:8443/"]]);
  });

  test("a Space is confirmed only when its direct site answers its own id", async () => {
    const seen: { url: string; init?: RequestInit }[] = [];
    const answering = (body: unknown, status = 200) => (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(input), init });
      return Response.json(body, { status });
    }) as typeof fetch;
    expect(await probeSpace("m", "https://notes.lan.example.com:8443/docs?x=1", answering({ ok: true, spaceId: "m" }))).toBe(true);
    expect(seen[0]?.url).toBe("https://notes.lan.example.com:8443/_space/direct");
    expect(seen[0]?.init?.cache).toBe("no-store");
    expect(seen[0]?.init?.signal).toBeInstanceOf(AbortSignal);
    expect(await probeSpace("m", "https://notes.lan.example.com:8443/", answering({ ok: true, spaceId: "another" }))).toBe(false);
    expect(await probeSpace("m", "https://notes.lan.example.com:8443/", answering({ ok: true, spaceId: "m" }, 404))).toBe(false);
    expect(await probeSpace("m", "https://notes.lan.example.com:8443/", answering(null))).toBe(false);
    const refused = (async () => { throw new TypeError("Failed to fetch"); }) as unknown as typeof fetch;
    expect(await probeSpace("m", "https://notes.lan.example.com:8443/", refused)).toBe(false);
    const html = (async () => new Response("<html>")) as unknown as typeof fetch;
    expect(await probeSpace("m", "https://notes.lan.example.com:8443/", html)).toBe(false);
  });
});

describe("directLinks", () => {
  test("nothing confirmed: every link as it is", () => {
    const href = directLinks(apps, new Set());
    for (const a of apps) expect(href(a.url!)).toBe(a.url!);
  });

  test("a confirmed Space's app links move to the direct origin, path, query and placeholders kept", () => {
    const href = directLinks(apps, new Set(["m"]));
    expect(href("https://notes.example.com/docs?lang={lang}")).toBe("https://notes.lan.example.com:8443/docs?lang={lang}");
    // Any link on that origin: a widget's, a card's, an inbox item's.
    expect(href("https://notes.example.com/n/1#top")).toBe("https://notes.lan.example.com:8443/n/1#top");
    expect(href("https://NOTES.example.com:443/x")).toBe("https://notes.lan.example.com:8443/x");
    expect(href("https://todo.example.com")).toBe("https://todo.lan.example.com:8443");
    // Not that Space's: another machine, the hub's own app, a look-alike, another scheme.
    for (const url of ["https://far.example.net/", "https://hub-app.example.com/", "https://notes.example.com.evil.test/", "http://notes.example.com/", "mailto:a@b.c", "/api/x"]) expect(href(url)).toBe(url);
  });

  test("a confirmed Space's shared package opens with local=1; another Space's and this panel's own do not", () => {
    const href = directLinks(apps, new Set(["m"]));
    expect(href("/_space/connections/c-1/apps/draw")).toBe("/_space/connections/c-1/apps/draw?local=1");
    expect(href("/_space/connections/c-1/apps/draw?path=%2Fboard#x")).toBe("/_space/connections/c-1/apps/draw?path=%2Fboard&local=1#x");
    expect(href("/_space/connections/c-1/apps/draw?local=1")).toBe("/_space/connections/c-1/apps/draw?local=1");
    expect(href("/_space/connections/c-2/apps/draw")).toBe("/_space/connections/c-2/apps/draw");
    expect(href("/_space/apps/sketch")).toBe("/_space/apps/sketch");
  });

  test("the panel's own Space confirmed: its apps and its own packages", () => {
    const href = directLinks(apps, new Set(["hub"]));
    expect(href("https://hub-app.example.com/a")).toBe("https://hub-app.lan.example.com:8443/a");
    expect(href("/_space/apps/sketch")).toBe("/_space/apps/sketch?local=1");
    expect(href("https://notes.example.com/docs")).toBe("https://notes.example.com/docs");
  });

  test("the panel's own app with an assistant goes through its open entry, which signs this browser in there; a peer's never", () => {
    const withOpen: DirectApp[] = [
      { url: "https://board.example.com/b?lang={lang}", direct: { url: "https://board.lan.example.com:8443/b?lang={lang}", space: "hub", open: "/_space/open/board" } },
      // A peer's app that (from an older hub or a hand-made answer) carries one: ignored, the direct origin as before.
      { url: "https://notes.example.com/docs", peer: "mac", direct: { url: "https://notes.lan.example.com:8443/docs", space: "m", open: "/_space/open/notes" } },
      // Not an open entry at all: ignored.
      { url: "https://odd.example.com/", direct: { url: "https://odd.lan.example.com:8443/", space: "hub", open: "https://evil.example/" } },
    ];
    const href = directLinks(withOpen, new Set(["hub", "m"]));
    expect(href("https://board.example.com/b?lang={lang}")).toBe("/_space/open/board?path=%2Fb%3Flang%3D%7Blang%7D");
    expect(href("https://board.example.com")).toBe("/_space/open/board?path=%2F");
    expect(href("https://notes.example.com/docs")).toBe("https://notes.lan.example.com:8443/docs");
    expect(href("https://odd.example.com/x")).toBe("https://odd.lan.example.com:8443/x");
    // The placeholders are filled in the encoded path.
    expect(appHref("https://board.example.com/b?lang={lang}", { lang: "zh", accent: "x", direct: href })).toBe("/_space/open/board?path=%2Fb%3Flang%3Dzh");
    // Not confirmed: the public url.
    expect(directLinks(withOpen, new Set(["m"]))("https://board.example.com/b")).toBe("https://board.example.com/b");
  });

  test("appHref swaps the origin, then fills the placeholders", () => {
    const direct = directLinks(apps, new Set(["m"]));
    expect(appHref("https://notes.example.com/docs?lang={lang}&a={accent}", { lang: "zh", accent: "111111.222222", direct })).toBe("https://notes.lan.example.com:8443/docs?lang=zh&a=111111.222222");
    expect(appHref("https://notes.example.com/docs?lang={lang}", { lang: "en", accent: "x" })).toBe("https://notes.example.com/docs?lang=en");
  });
});

// The mesh road (docs/router.md#the-mesh-origin): packages with a site on their Space's mesh origin.
describe("the mesh road", () => {
  const meshApps: DirectApp[] = [
    { url: "/_space/apps/sketch", mesh: { url: "https://sketch-0123456789abcdef.hub.mesh.example.com:8443", space: "hub" } },
    { url: "/_space/apps/notes", mesh: { url: "https://notes-0123456789abcdef.hub.mesh.example.com:8443", space: "hub" } },
    { url: "/_space/connections/c-1/apps/draw", connection: "c-1", spaceId: "m", peer: "mac", mesh: { url: "https://draw-0123456789abcdef.mac.mesh.example.com:8443", space: "m" } },
    { url: "/_space/connections/c-2/apps/draw", connection: "c-2", spaceId: "other", peer: "david" },
    // A peer's app passed on with a mesh site: it confirms its Space, but this panel's own `/_space/apps/` are not its.
    { url: "https://far.example.net/", peer: "far", mesh: { url: "https://x-0123456789abcdef.far.mesh.example.com:8443", space: "far" } },
  ];

  test("its own opt-in, off by default, beside the direct one", () => {
    const kv = memory();
    expect(loadMeshOpen(kv)).toBe(false);
    saveMeshOpen(true, kv);
    expect(kv.data.get(MESH_KEY)).toBe("on");
    expect(loadMeshOpen(kv)).toBe(true);
    expect(loadDirectOpen(kv)).toBe(false);
    saveMeshOpen(false, kv);
    expect(kv.data.has(MESH_KEY)).toBe(false);
  });

  test("one mesh site per Space, probed at /_space/mesh", async () => {
    expect([...probeTargets(meshApps, "mesh")]).toEqual([["hub", "https://sketch-0123456789abcdef.hub.mesh.example.com:8443"], ["m", "https://draw-0123456789abcdef.mac.mesh.example.com:8443"], ["far", "https://x-0123456789abcdef.far.mesh.example.com:8443"]]);
    expect([...probeTargets(meshApps)]).toEqual([]);
    const seen: string[] = [];
    const answering = (async (input: string | URL | Request) => { seen.push(String(input)); return Response.json({ ok: true, spaceId: "hub" }); }) as typeof fetch;
    expect(await probeSpace("hub", "https://sketch-0123456789abcdef.hub.mesh.example.com:8443", answering, "mesh")).toBe(true);
    expect(seen).toEqual(["https://sketch-0123456789abcdef.hub.mesh.example.com:8443/_space/mesh"]);
    expect(await probeSpace("m", "https://draw-0123456789abcdef.mac.mesh.example.com:8443", answering, "mesh")).toBe(false);
  });

  test("a confirmed Space's package entries get mesh=1: a connection's, and this panel's own when its own Space is confirmed", () => {
    const none = meshLinks(meshApps, new Set());
    for (const a of meshApps) expect(none(a.url!)).toBe(a.url!);
    const href = meshLinks(meshApps, new Set(["m"]));
    expect(href("/_space/connections/c-1/apps/draw")).toBe("/_space/connections/c-1/apps/draw?mesh=1");
    expect(href("/_space/connections/c-1/apps/draw?path=%2Fb#x")).toBe("/_space/connections/c-1/apps/draw?path=%2Fb&mesh=1#x");
    expect(href("/_space/connections/c-1/apps/draw?mesh=1")).toBe("/_space/connections/c-1/apps/draw?mesh=1");
    for (const url of ["/_space/connections/c-2/apps/draw", "/_space/apps/sketch", "https://far.example.net/", "/api/x"]) expect(href(url)).toBe(url);
    const own = meshLinks(meshApps, new Set(["hub"]));
    expect(own("/_space/apps/sketch")).toBe("/_space/apps/sketch?mesh=1");
    expect(own("/_space/connections/c-1/apps/draw")).toBe("/_space/connections/c-1/apps/draw");
    // Only a peer's Space confirmed: this panel's own entries stay as they are.
    expect(meshLinks(meshApps, new Set(["far"]))("/_space/apps/sketch")).toBe("/_space/apps/sketch");
  });

  test("a Space confirmed as this machine keeps local=1 and gets no mesh=1", () => {
    const local = new Set(["m"]);
    const href = meshLinks(meshApps, new Set(["m", "hub"]), local);
    expect(href("/_space/connections/c-1/apps/draw")).toBe("/_space/connections/c-1/apps/draw");
    expect(href("/_space/apps/sketch")).toBe("/_space/apps/sketch?mesh=1");
    // As the panel composes them: the direct rewriter first, then this one, which leaves a local=1 link alone.
    const direct = directLinks(meshApps, local);
    expect(href(direct("/_space/connections/c-1/apps/draw"))).toBe("/_space/connections/c-1/apps/draw?local=1");
    expect(meshLinks(meshApps, new Set(["hub"]))("/_space/apps/sketch?local=1")).toBe("/_space/apps/sketch?local=1");
  });
});

// A Space known to the hub only through a connection: its catalogue's direct origin gives its tiles a direct site.
describe("a connected Space's direct site", () => {
  const shared: DirectApp[] = [
    { url: "/_space/connections/c-1/apps/draw", connection: "c-1", spaceId: "m", peer: "mac", direct: { url: "https://draw-0123456789abcdef.lan.example.com:8443", space: "m" } },
    { url: "/_space/connections/c-1/apps/notes", connection: "c-1", spaceId: "m", peer: "mac", direct: { url: "https://notes-0123456789abcdef.lan.example.com:8443", space: "m" } },
    { url: "/_space/apps/sketch" },
  ];
  test("is a probe target, and once confirmed its entries get local=1 with no origin mapping", () => {
    expect([...probeTargets(shared)]).toEqual([["m", "https://draw-0123456789abcdef.lan.example.com:8443"]]);
    const href = directLinks(shared, new Set(["m"]));
    expect(href("/_space/connections/c-1/apps/draw")).toBe("/_space/connections/c-1/apps/draw?local=1");
    expect(href("/_space/apps/sketch")).toBe("/_space/apps/sketch");
    expect(href("https://draw-0123456789abcdef.example.com/")).toBe("https://draw-0123456789abcdef.example.com/");
  });
});

describe("who answers for a road", () => {
  const targets = ["m", "hub"];
  test("a host's check answers the direct road always, whatever the switch and the page", () => {
    for (const on of [true, false]) for (const allowed of [true, false]) expect(probePlan({ road: "direct", host: true, on, allowed, targets, near: undefined })).toEqual({ via: "host" });
    // The mesh road is the panel's own still.
    expect(probePlan({ road: "mesh", host: true, on: true, allowed: true, targets, near: undefined })).toEqual({ via: "probe", spaces: targets, needNear: false });
    expect(probePlan({ road: "mesh", host: true, on: false, allowed: true, targets, near: new Set(["m"]) })).toEqual({ via: "probe", spaces: [], needNear: false });
  });
  test("the switch on: every Space, and the near set is never asked for", () => {
    expect(probePlan({ road: "direct", host: false, on: true, allowed: true, targets, near: undefined })).toEqual({ via: "probe", spaces: targets, needNear: false });
  });
  test("the switch off: the Spaces the hub names as near, asked for once it would decide something", () => {
    expect(probePlan({ road: "direct", host: false, on: false, allowed: true, targets, near: undefined })).toEqual({ via: "probe", spaces: [], needNear: true });
    expect(probePlan({ road: "direct", host: false, on: false, allowed: true, targets, near: new Set(["m", "elsewhere"]) })).toEqual({ via: "probe", spaces: ["m"], needNear: false });
    expect(probePlan({ road: "direct", host: false, on: false, allowed: true, targets, near: new Set() })).toEqual({ via: "probe", spaces: [], needNear: false });
    // No target, or a page that may not probe: nothing, and no near read.
    expect(probePlan({ road: "direct", host: false, on: false, allowed: true, targets: [], near: undefined })).toEqual({ via: "probe", spaces: [], needNear: false });
    for (const on of [true, false]) expect(probePlan({ road: "direct", host: false, on, allowed: false, targets, near: new Set(["m"]) })).toEqual({ via: "probe", spaces: [], needNear: false });
  });
  test("a Space is asked again only after the hold", () => {
    const now = 10 * PROBE_TTL_MS;
    const probes = new Map([["m", { at: now - 1000 }], ["hub", { at: now - PROBE_TTL_MS }]]);
    expect(dueSpaces({ via: "host" }, ["m", "hub", "new"], probes, now)).toEqual(["hub", "new"]);
    expect(dueSpaces({ via: "probe", spaces: ["m"], needNear: false }, ["m", "hub"], probes, now)).toEqual([]);
  });
});

describe("the host's check and the near set", () => {
  const asked = [{ space: "m", url: "https://a.lan.example.com:8443" }, { space: "hub", url: "https://b.lan.example.com:8443" }];
  test("a host offers a check only with a confirm function", () => {
    const confirm = async () => [];
    expect(hostDirect({ __panelHost: { direct: { confirm } } })?.confirm).toBe(confirm);
    for (const w of [undefined, {}, { __panelHost: {} }, { __panelHost: { direct: {} } }, { __panelHost: { direct: { confirm: 1 } } }]) expect(hostDirect(w as never)).toBeUndefined();
  });
  test("the host's answer counts only for Spaces it was asked about; a rejection or a malformed answer is none", async () => {
    let got: unknown;
    const host = (answer: () => Promise<unknown>) => ({ confirm: (t: { space: string; url: string }[]) => { got = t; return answer() as Promise<string[]>; } });
    expect([...await hostConfirmed(host(async () => ["m", "other", 3]), asked)]).toEqual(["m"]);
    expect(got).toEqual(asked);
    for (const bad of [async () => { throw new Error("no"); }, async () => "m", async () => null, async () => ({ m: true })]) expect((await hostConfirmed(host(bad), asked)).size).toBe(0);
    expect((await hostConfirmed({ confirm: () => { throw new Error("sync"); } }, asked)).size).toBe(0);
  });
  test("the near set is the hub's answer; an older hub (404), a failure or a bad body is empty", async () => {
    const answer = (r: Response | Error) => (async (url: string | URL | Request) => { expect(String(url)).toBe("/api/direct/near"); if (r instanceof Error) throw r; return r; }) as typeof fetch;
    expect([...await fetchNear(answer(Response.json({ spaces: ["m", 4, "hub"] })))]).toEqual(["m", "hub"]);
    for (const r of [new Response("Not found", { status: 404 }), new Error("offline"), Response.json({ spaces: "m" }), new Response("<html>")]) expect((await fetchNear(answer(r))).size).toBe(0);
  });
});
