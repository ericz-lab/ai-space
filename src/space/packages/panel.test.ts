import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { guardBrowserWrites, personsClient } from "../auth/caller.ts";
import { localViewer } from "../auth/hosts.ts";
import { terminalWebSocket } from "../terminal/api.ts";
import { workspacePaths } from "../workspace.ts";
import { Connections } from "./connections.ts";
import { PackageGateway, createPackageOpenRoutes } from "./gateway.ts";
import { PackageInstaller } from "./install.ts";
import { PackageLinks } from "./links.ts";
import { createPackageRoutes } from "./api.ts";
import { parsePackageManifest } from "./manifest.ts";
import { createPackagePanelRoutes, withPanelHints } from "./panel.ts";
import { PackageRuntime } from "./runtime.ts";
import { PackageStore } from "./store.ts";

test("the entry passes on only a well-formed lang and accent, and never over the path's own", () => {
  const hints = (path: string, query: string) => withPanelHints(path, new URLSearchParams(query));
  expect(hints("/", "lang=zh")).toBe("/?lang=zh");
  expect(hints("/", "lang=zh-Hant&accent=8B5CF6.a394ff")).toBe("/?lang=zh-Hant&accent=8B5CF6.a394ff");
  expect(hints("/b?x=1", "lang=en")).toBe("/b?x=1&lang=en");
  expect(hints("/b?lang=fr", "lang=en")).toBe("/b?lang=fr");
  // A place inside the page stays the place, after the query.
  expect(hints("/#today", "lang=zh&accent=8B5CF6.a394ff")).toBe("/?lang=zh&accent=8B5CF6.a394ff#today");
  expect(hints("/b?x=1#/notes/3?y=2", "lang=en")).toBe("/b?x=1&lang=en#/notes/3?y=2");
  expect(hints("/#today", "lang={lang}")).toBe("/#today");
  for (const bad of ["lang={lang}", "lang=%7Blang%7D", "lang=", "lang=zh%26x%3D1", "lang=x", "lang=zh-aaaaaaaaa", "lang=en-US-x-abc-def", "accent=red", "accent={accent}", "theme=dark", "path=/x"]) expect(hints("/", bad)).toBe("/");
});

test("panel operations use the panel CSRF boundary and never expose an unguarded connection channel", async () => {
  const db = new Database(":memory:"), store = new PackageStore(db);
  const runtime = new PackageRuntime({ logDir: "/unused", envFor: async () => ({}) });
  const links = new PackageLinks(new Connections(db, store.spaceId), { env: {}, apps: () => [] });
  const gateway = new PackageGateway(runtime, links, store.spaceId);
  const routes = createPackagePanelRoutes({ installer: new PackageInstaller(workspacePaths("/unused"), store), token: "operator-only", runtime, gateway, links });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", websocket: terminalWebSocket, routes: guardBrowserWrites(routes), fetch: () => new Response("missing", { status: 404 }) });
  try {
    const body = JSON.stringify({ remoteSpaceId: crypto.randomUUID(), direction: "incoming" });
    const post = (origin: string) => fetch(new URL("/api/panel/connections", server.url), { method: "POST", headers: { "content-type": "application/json", origin }, body });
    expect((await post("https://other.example")).status).toBe(403);
    const created = await (await post(server.url.origin)).json() as { token: string };
    expect(created.token).toBeTruthy();
    const listed = await (await fetch(new URL("/api/panel/connections", server.url))).text();
    expect(listed).not.toContain(created.token);
    expect(JSON.parse(listed).connections[0].apps).toEqual([]);
    expect((await fetch(new URL("/api/panel/connections/channel", server.url))).status).toBe(404);
    expect(await (await fetch(new URL("/api/panel/package-catalogue", server.url))).json()).toMatchObject({ apps: [], remotes: [{ available: false, apps: [] }] });
  } finally { server.stop(true); gateway.close(); links.close(); await runtime.close(0); db.close(); }
});

test("the entry opens an app in a frame for the panel's own page only, and names that page's origin to the gateway", async () => {
  const db = new Database(":memory:"), store = new PackageStore(db);
  const runtime = new PackageRuntime({ logDir: "/unused", envFor: async () => ({}) });
  const links = new PackageLinks(new Connections(db, store.spaceId), { env: {}, apps: () => [] });
  const gateway = new PackageGateway(runtime, links, store.spaceId);
  const opened: unknown[] = [];
  gateway.open = async (_target, path, opts) => { opened.push([path, opts?.frame]); return { url: "http://x.localhost/", spaceId: store.spaceId, app: "x" }; };
  const routes = createPackagePanelRoutes({ installer: new PackageInstaller(workspacePaths("/unused"), store), token: "", runtime, gateway, links });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: { "/_space/apps/:app": routes["/_space/apps/:app"] }, fetch: () => new Response("missing", { status: 404 }) });
  try {
    const ask = async (query: string, headers: Record<string, string>) => (await fetch(new URL(`/_space/apps/x?${query}`, server.url), { redirect: "manual", headers })).status;
    const own = { "sec-fetch-site": "same-origin", "sec-fetch-dest": "iframe" };
    expect(await ask("frame=1&path=/b&lang=zh", own)).toBe(303);
    expect(await ask("frame=1", { ...own, host: "hub.example.com" })).toBe(303);
    expect(opened).toEqual([["/b?lang=zh", server.url.origin], ["/", "https://hub.example.com"]]);
    // Another app of the domain, another site, a tab, no browser.
    for (const headers of [{ ...own, "sec-fetch-site": "same-site" }, { ...own, "sec-fetch-site": "cross-site" }, { ...own, "sec-fetch-dest": "document" }, {}]) expect(await ask("frame=1", headers)).toBe(403);
    expect(opened).toHaveLength(2);
    // Without it, as before.
    expect(await ask("path=/", { "sec-fetch-site": "same-site" })).toBe(303);
    expect(opened[2]).toEqual(["/", undefined]);
  } finally { server.stop(true); gateway.close(); links.close(); await runtime.close(0); db.close(); }
});

test("an app's process is started, stopped and given a mode over the operator route and the panel's, kept in the store", async () => {
  const db = new Database(":memory:"), store = new PackageStore(db);
  let starts = 0;
  const runtime = new PackageRuntime({
    logDir: "/unused", envFor: async () => ({}), port: () => 1234, probe: async () => true,
    settings: { get: (app) => store.runtimeSetting(app), set: (app, setting) => store.setRuntimeSetting(app, setting) },
    spawn: async () => {
      starts++;
      let code: number | null = null; let done: (n: number) => void = () => {};
      const exited = new Promise<number>((resolve) => { done = resolve; });
      return { pid: 77, exited, get exitCode() { return code; }, stop: async () => { code = 0; done(0); } };
    },
  });
  await runtime.register({
    dir: "/unused", index: { format: 1, target: { os: "any", arch: "any" }, sourceIncluded: true, files: [] },
    manifest: parsePackageManifest("spec: 2\nname: demo\nversion: 1.0.0\nrequires: { spaceApi: 1, bun: 1.3.0 }\noffline: { features: [Read], online: [] }\nlaunch: { kind: process, runtime: bun, entry: app.ts, health: /healthz }"),
  });
  const links = new PackageLinks(new Connections(db, store.spaceId), { env: {}, apps: () => [] });
  const gateway = new PackageGateway(runtime, links, store.spaceId);
  const installer = new PackageInstaller(workspacePaths("/unused"), store);
  const routes = { ...createPackageRoutes({ installer, token: "operator-only", runtime }), ...createPackagePanelRoutes({ installer, token: "operator-only", runtime, gateway, links }) };
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", websocket: terminalWebSocket, routes: guardBrowserWrites(routes), fetch: () => new Response("missing", { status: 404 }) });
  const send = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(new URL(path, server.url), { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() as { ok: boolean; error?: string; runtime?: { state: string; mode?: string; pid?: number } } };
  };
  try {
    const operator = { authorization: "Bearer operator-only" };
    expect((await send("/api/packages/apps/demo/runtime", { action: "start" })).status).toBe(401);
    expect((await send("/api/packages/apps/nope/runtime", { action: "start" }, operator)).status).toBe(404);
    expect((await send("/api/packages/apps/demo/runtime", { action: "kill" }, operator)).status).toBe(400);
    expect((await send("/api/packages/apps/demo/runtime", { mode: "forever" }, operator)).status).toBe(400);
    expect((await send("/api/packages/apps/demo/runtime", {}, operator)).status).toBe(400);
    expect((await send("/api/packages/apps/demo/runtime", { action: "start" }, operator)).body).toMatchObject({ ok: true, runtime: { state: "running", mode: "on-demand", pid: 77 } });
    // The panel's copy needs no token, only the same origin.
    expect((await send("/api/panel/packages/apps/demo/runtime", { action: "stop" }, { origin: "https://other.example" })).status).toBe(403);
    expect((await send("/api/panel/packages/apps/demo/runtime", { action: "stop", mode: "background" }, { origin: server.url.origin })).body).toMatchObject({ ok: true, runtime: { state: "stopped", mode: "background" } });
    expect(store.runtimeSetting("demo")).toEqual({ mode: "background", stopped: true });
    expect(starts).toBe(1);
    const listed = await (await fetch(new URL("/api/packages/apps/demo/runtime", server.url), { headers: operator })).json() as { runtime: object };
    expect(listed.runtime).toMatchObject({ state: "stopped", kind: "process", declaredMode: "on-demand" });
    expect((await send("/api/packages/apps/demo/runtime", { mode: "default", action: "restart" }, operator)).body).toMatchObject({ ok: true, runtime: { state: "running", mode: "on-demand" } });
    expect(store.runtimeSetting("demo")).toEqual({});
  } finally { server.stop(true); gateway.close(); links.close(); await runtime.close(0); db.close(); }
});

test("the panel's entry and package open give a viewer at this machine the loopback ticket, a proxy or an app's bearer the public", async () => {
  const db = new Database(":memory:"), store = new PackageStore(db);
  const runtime = new PackageRuntime({ logDir: "/unused", envFor: async () => ({}) });
  await runtime.register({
    dir: "/unused", index: { format: 1, target: { os: "any", arch: "any" }, sourceIncluded: true, files: [] },
    manifest: parsePackageManifest("spec: 2\nname: demo\nversion: 1.0.0\nrequires: { spaceApi: 1, bun: 1.3.0 }\noffline: { features: [Read], online: [] }\nlaunch: { kind: process, runtime: bun, entry: app.ts, health: /healthz }"),
  });
  const links = new PackageLinks(new Connections(db, store.spaceId), { env: {}, apps: () => [] });
  const gateway = new PackageGateway(runtime, links, store.spaceId);
  const port = gateway.start(0, "https://apps.test", "https://lan.test:8443");
  // As index.ts wires it; the device credential is the phone's.
  const viewer = (req: Request, server: unknown) => localViewer(req, server, { client: (r) => personsClient(r, { isDevice: (t) => t === "spd_phone" }) });
  // No operator token on the open route (external mode without SPACE_API_TOKEN): any bearer gets through, so the viewer test decides.
  const routes = { ...createPackagePanelRoutes({ installer: new PackageInstaller(workspacePaths("/unused"), store), token: "operator-only", runtime, gateway, links, localViewer: viewer }), ...createPackageOpenRoutes(gateway, "", viewer) };
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", websocket: terminalWebSocket, routes, fetch: () => new Response("missing", { status: 404 }) });
  try {
    const local = new RegExp(`^demo-[0-9a-f]{16}\\.localhost:${port}$`), remote = /^demo-[0-9a-f]{16}\.apps\.test$/;
    const open = async (headers: Record<string, string> = {}, path = "/_space/apps/demo") => new URL((await fetch(new URL(path, server.url), { headers, redirect: "manual" })).headers.get("location")!).host;
    expect(await open()).toMatch(local);
    // `local=1`: the panel found the browser on this machine through another Space's panel (docs/router.md#the-direct-origin).
    expect(await open({ "x-forwarded-for": "203.0.113.9" }, "/_space/apps/demo?local=1")).toMatch(/^demo-[0-9a-f]{16}\.lan\.test:8443$/);
    expect(await open({ "x-forwarded-for": "203.0.113.9" })).toMatch(remote);
    // `mesh=1`: the browser reaches this Space over the mesh (docs/router.md#the-mesh-origin); without a mesh site, the public origin.
    expect(await open({ "x-forwarded-for": "203.0.113.9" }, "/_space/apps/demo?mesh=1")).toMatch(remote);
    gateway.setMeshBase("https://box.mesh.test:8443");
    expect(await open({ "x-forwarded-for": "203.0.113.9" }, "/_space/apps/demo?mesh=1")).toMatch(/^demo-[0-9a-f]{16}\.box\.mesh\.test:8443$/);
    expect(await open({ "x-forwarded-for": "203.0.113.9" }, "/_space/apps/demo?local=1&mesh=1")).toMatch(/^demo-[0-9a-f]{16}\.lan\.test:8443$/);
    expect(await open({}, "/_space/apps/demo?mesh=1")).toMatch(local);
    gateway.setMeshBase(undefined);
    expect(await open({ authorization: "Bearer spd_phone" })).toMatch(local);
    expect(await open({ authorization: "Bearer op" })).toMatch(remote);
    expect(await open({ authorization: "Bearer app-token" })).toMatch(remote);
    // The panel's language and accent ride in the ticket's path to the page the ticket opens; nothing else of the query does.
    const landing = async (path: string, headers: Record<string, string> = {}) => {
      const ticket = new URL((await fetch(new URL(path, server.url), { headers, redirect: "manual" })).headers.get("location")!);
      const page = await (await fetch(`http://127.0.0.1:${port}${ticket.pathname}${ticket.search}`, { headers: { host: ticket.host } })).text();
      return /url=([^"]*)"/.exec(page)![1]!.replaceAll("&amp;", "&");
    };
    expect(await landing("/_space/apps/demo?lang=zh&accent=8b5cf6.a394ff&evil=1")).toBe("/?lang=zh&accent=8b5cf6.a394ff");
    expect(await landing("/_space/apps/demo?lang=en&local=1", { "x-forwarded-for": "203.0.113.9" })).toBe("/?lang=en");
    expect(await landing("/_space/apps/demo?path=%2Fnotes%3Fid%3D1&lang=zh&accent={accent}")).toBe("/notes?id=1&lang=zh");
    expect(await landing("/_space/apps/demo?lang={lang}&accent=")).toBe("/");
    const post = async (headers: Record<string, string> = {}) => {
      const r = await fetch(new URL("/api/packages/open", server.url), { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ app: "demo", spaceId: store.spaceId }) });
      return new URL(((await r.json()) as { url: string }).url).host;
    };
    // Under builtin a device passes the route's isOperator as the owner; the operator token gets the public origin.
    expect(await post({ authorization: "Bearer spd_phone" })).toMatch(local);
    expect(await post({ authorization: "Bearer op" })).toMatch(remote);
    expect(await post({ authorization: "Bearer app-token" })).toMatch(remote);
    expect(await post({ authorization: "Bearer app-token", "x-forwarded-for": "203.0.113.9" })).toMatch(remote);
  } finally { server.stop(true); gateway.close(); links.close(); await runtime.close(0); db.close(); }
});
