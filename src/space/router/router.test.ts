import { describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Manifest } from "../manifest/manifest.ts";
import { CaddyBackend } from "./caddy.ts";
import type { Runner } from "../services/manager.ts";
import { CADDYFILE_HEADER, renderCaddyfile } from "./caddyfile.ts";
import { loadRouterConfig, panelOrigin } from "./config.ts";
import { Router } from "./router.ts";
import { createDirectProbeRoutes, directOriginRule } from "./direct.ts";
import { MeshRoad, bindableAddress } from "./mesh.ts";
import type { MeshStatus } from "../mesh/status.ts";
import { directOrigin, hostStatus, routableHost, routeTable } from "./table.ts";
import type { Route } from "./types.ts";

const mf = (app: string, extra: Partial<Manifest> = {}): Manifest => ({ app, dir: `/apps/${app}`, spec: 1, status: "active", agents: [], widgets: [], tasks: [], ...extra });
const svc = (port: number) => ({ command: "bun run", port });

describe("loadRouterConfig", () => {
  test("panelOrigin: the panel host as an https origin, empty without one", () => {
    expect(panelOrigin(loadRouterConfig({ SPACE_PANEL_HOST: "Space.Example.com" }).config)).toBe("https://space.example.com");
    expect(panelOrigin(loadRouterConfig({}).config)).toBe("");
  });

  test("off by default; caddy needs a domain; values are normalised", () => {
    expect(loadRouterConfig({})).toEqual({ config: { backend: "none", domain: "", port: 8080, panelHost: "", caddyBin: "caddy", fallback: "" }, warnings: [] });
    const on = loadRouterConfig({ SPACE_ROUTER: "caddy", SPACE_DOMAIN: " Example.COM. ", SPACE_ROUTER_PORT: "8081", SPACE_PANEL_HOST: "space.example.com", SPACE_ROUTER_CADDY: "/opt/caddy" });
    expect(on).toEqual({ config: { backend: "caddy", domain: "example.com", port: 8081, panelHost: "space.example.com", caddyBin: "/opt/caddy", fallback: "" }, warnings: [] });
    const noDomain = loadRouterConfig({ SPACE_ROUTER: "caddy" });
    expect(noDomain.config.backend).toBe("none");
    expect(noDomain.warnings[0]).toMatch(/needs SPACE_DOMAIN/);
    const bad = loadRouterConfig({ SPACE_ROUTER: "nginx", SPACE_DOMAIN: "https://x.com", SPACE_ROUTER_PORT: "big", SPACE_PANEL_HOST: "not a host" });
    expect(bad.config).toEqual({ backend: "none", domain: "", port: 8080, panelHost: "", caddyBin: "caddy", fallback: "" });
    expect(bad.warnings).toHaveLength(4);
  });

  test("the fallback is a loopback port and nothing else", () => {
    expect(loadRouterConfig({ SPACE_ROUTER_FALLBACK: "9071" }).config.fallback).toBe("127.0.0.1:9071");
    expect(loadRouterConfig({ SPACE_ROUTER_FALLBACK: " localhost:9071 " }).config.fallback).toBe("127.0.0.1:9071");
    expect(loadRouterConfig({ SPACE_ROUTER_FALLBACK: "127.0.0.1:9071" }).config.fallback).toBe("127.0.0.1:9071");
    for (const v of ["10.0.0.5:9071", "example.com:80", "http://127.0.0.1:9071", "70000", "0"]) {
      const r = loadRouterConfig({ SPACE_ROUTER_FALLBACK: v });
      expect(r.config.fallback).toBe("");
      expect(r.warnings[0]).toMatch(/SPACE_ROUTER_FALLBACK/);
    }
  });
});

describe("the direct origin's settings", () => {
  const files = async () => {
    const dir = await mkdtemp(join(tmpdir(), "space-direct-"));
    const cert = join(dir, "fullchain.pem"), key = join(dir, "key.pem");
    await writeFile(cert, "c");
    await writeFile(key, "k");
    return { cert, key };
  };
  const base = { SPACE_ROUTER: "caddy", SPACE_DOMAIN: "example.com" };

  test("on with the router, a domain, a certificate and a key; the port defaults to 8443; origins are https origins", async () => {
    const { cert, key } = await files();
    const r = loadRouterConfig({ ...base, SPACE_DIRECT_DOMAIN: " LAN.example.com. ", SPACE_DIRECT_CERT: cert, SPACE_DIRECT_KEY: key, SPACE_DIRECT_ORIGINS: "https://hub.example.net/, http://x.example.net, nope" });
    expect(r.config.direct).toEqual({ domain: "lan.example.com", port: 8443, cert, key, origins: ["https://hub.example.net"] });
    expect(r.warnings).toEqual(["SPACE_DIRECT_ORIGINS: http://x.example.net is not an https origin; ignored", "SPACE_DIRECT_ORIGINS: nope is not an https origin; ignored"]);
    expect(loadRouterConfig({ ...base, SPACE_DIRECT_DOMAIN: "lan.example.com", SPACE_DIRECT_PORT: "9443", SPACE_DIRECT_CERT: cert, SPACE_DIRECT_KEY: key }).config.direct?.port).toBe(9443);
    expect(loadRouterConfig(base)).toEqual({ config: { backend: "caddy", domain: "example.com", port: 8080, panelHost: "", caddyBin: "caddy", fallback: "" }, warnings: [] });
  });

  test("anything missing turns it off with a warning and leaves the router on", async () => {
    const { cert, key } = await files();
    const cases: [Record<string, string>, RegExp][] = [
      [{ SPACE_ROUTER: "none", SPACE_DIRECT_DOMAIN: "lan.example.com", SPACE_DIRECT_CERT: cert, SPACE_DIRECT_KEY: key }, /needs SPACE_ROUTER=caddy/],
      [{ ...base, SPACE_DIRECT_DOMAIN: "lan.example.com", SPACE_DIRECT_KEY: key }, /SPACE_DIRECT_CERT must be the absolute path/],
      [{ ...base, SPACE_DIRECT_DOMAIN: "lan.example.com", SPACE_DIRECT_CERT: cert, SPACE_DIRECT_KEY: "key.pem" }, /SPACE_DIRECT_KEY must be the absolute path/],
      [{ ...base, SPACE_DIRECT_DOMAIN: "lan.example.com", SPACE_DIRECT_CERT: `${cert}.gone`, SPACE_DIRECT_KEY: key }, /does not exist/],
      [{ ...base, SPACE_DIRECT_DOMAIN: "lan.example.com", SPACE_DIRECT_CERT: "/a b/c.pem", SPACE_DIRECT_KEY: key }, /absolute path/],
      [{ ...base, SPACE_DIRECT_DOMAIN: "example.com", SPACE_DIRECT_CERT: cert, SPACE_DIRECT_KEY: key }, /must differ from SPACE_DOMAIN/],
      [{ ...base, SPACE_DIRECT_DOMAIN: "https://lan", SPACE_DIRECT_CERT: cert, SPACE_DIRECT_KEY: key }, /not a domain name/],
      [{ ...base, SPACE_DIRECT_DOMAIN: "lan.example.com", SPACE_DIRECT_PORT: "8080", SPACE_DIRECT_CERT: cert, SPACE_DIRECT_KEY: key }, /SPACE_DIRECT_PORT/],
    ];
    for (const [env, warning] of cases) {
      const r = loadRouterConfig(env);
      expect(r.config.direct).toBeUndefined();
      expect(r.warnings).toHaveLength(1);
      expect(r.warnings[0]).toMatch(warning);
      expect(r.warnings[0]).toMatch(/the direct origin is off$/);
      if (env.SPACE_ROUTER === "caddy") expect(r.config.backend).toBe("caddy");
    }
  });
});

describe("the mesh origin's settings", () => {
  const files = async () => {
    const dir = await mkdtemp(join(tmpdir(), "space-mesh-"));
    const cert = join(dir, "fullchain.pem"), key = join(dir, "key.pem");
    await writeFile(cert, "c");
    await writeFile(key, "k");
    return { cert, key };
  };
  const base = { SPACE_ROUTER: "caddy", SPACE_DOMAIN: "example.com" };

  test("on with the router, a domain of its own, a certificate and a key; the port defaults to 8443 and may be the direct origin's", async () => {
    const { cert, key } = await files();
    const r = loadRouterConfig({ ...base, SPACE_MESH_DOMAIN: " Box.Mesh.example.com. ", SPACE_MESH_CERT: cert, SPACE_MESH_KEY: key });
    expect(r.config.mesh).toEqual({ domain: "box.mesh.example.com", port: 8443, cert, key });
    expect(r.warnings).toEqual([]);
    const both = loadRouterConfig({ ...base, SPACE_DIRECT_DOMAIN: "lan.example.com", SPACE_DIRECT_CERT: cert, SPACE_DIRECT_KEY: key, SPACE_MESH_DOMAIN: "box.mesh.example.com", SPACE_MESH_PORT: "8443", SPACE_MESH_CERT: cert, SPACE_MESH_KEY: key });
    expect(both.config.direct?.port).toBe(8443);
    expect(both.config.mesh?.port).toBe(8443);
    expect(loadRouterConfig({ ...base, SPACE_MESH_DOMAIN: "box.mesh.example.com", SPACE_MESH_PORT: "9443", SPACE_MESH_CERT: cert, SPACE_MESH_KEY: key }).config.mesh?.port).toBe(9443);
    // Unset: nothing, and no warning.
    expect(loadRouterConfig(base).config.mesh).toBeUndefined();
  });

  test("anything missing turns it off with a warning and leaves the router and the direct origin on", async () => {
    const { cert, key } = await files();
    const direct = { SPACE_DIRECT_DOMAIN: "lan.example.com", SPACE_DIRECT_CERT: cert, SPACE_DIRECT_KEY: key };
    const cases: [Record<string, string>, RegExp][] = [
      [{ SPACE_ROUTER: "none", SPACE_MESH_DOMAIN: "box.mesh.example.com", SPACE_MESH_CERT: cert, SPACE_MESH_KEY: key }, /needs SPACE_ROUTER=caddy/],
      [{ ...base, SPACE_MESH_DOMAIN: "box.mesh.example.com", SPACE_MESH_KEY: key }, /SPACE_MESH_CERT must be the absolute path/],
      [{ ...base, SPACE_MESH_DOMAIN: "box.mesh.example.com", SPACE_MESH_CERT: cert, SPACE_MESH_KEY: "key.pem" }, /SPACE_MESH_KEY must be the absolute path/],
      [{ ...base, SPACE_MESH_DOMAIN: "box.mesh.example.com", SPACE_MESH_CERT: `${cert}.gone`, SPACE_MESH_KEY: key }, /does not exist/],
      [{ ...base, SPACE_MESH_DOMAIN: "box.mesh.example.com", SPACE_MESH_CERT: "/a{b}/c.pem", SPACE_MESH_KEY: key }, /absolute path/],
      [{ ...base, SPACE_MESH_DOMAIN: "example.com", SPACE_MESH_CERT: cert, SPACE_MESH_KEY: key }, /must differ from SPACE_DOMAIN/],
      [{ ...base, ...direct, SPACE_MESH_DOMAIN: "lan.example.com", SPACE_MESH_CERT: cert, SPACE_MESH_KEY: key }, /must differ from SPACE_DIRECT_DOMAIN/],
      [{ ...base, SPACE_MESH_DOMAIN: "https://box", SPACE_MESH_CERT: cert, SPACE_MESH_KEY: key }, /not a domain name/],
      [{ ...base, SPACE_MESH_DOMAIN: "box.mesh.example.com", SPACE_MESH_PORT: "8080", SPACE_MESH_CERT: cert, SPACE_MESH_KEY: key }, /SPACE_MESH_PORT/],
      [{ ...base, SPACE_MESH_DOMAIN: "box.mesh.example.com", SPACE_MESH_PORT: "0", SPACE_MESH_CERT: cert, SPACE_MESH_KEY: key }, /SPACE_MESH_PORT/],
    ];
    for (const [env, warning] of cases) {
      const r = loadRouterConfig(env);
      expect(r.config.mesh).toBeUndefined();
      expect(r.warnings).toHaveLength(1);
      expect(r.warnings[0]).toMatch(warning);
      expect(r.warnings[0]).toMatch(/the mesh origin is off$/);
      if (env.SPACE_ROUTER === "caddy") expect(r.config.backend).toBe("caddy");
      if (env.SPACE_DIRECT_DOMAIN) expect(r.config.direct?.domain).toBe("lan.example.com");
    }
  });
});

describe("routeTable", () => {
  test("one route per app with a service port and a public url; wildcard is one label under the domain", () => {
    const routes = routeTable(
      [
        mf("b", { url: "https://b.example.com/", service: svc(8720) }),
        mf("a", { url: "https://A.example.com/docs", service: svc(8710) }),
        mf("deep", { url: "https://x.y.example.com", service: svc(8730) }),
        mf("other", { url: "https://other.net", service: svc(8740) }),
        mf("local", { url: "http://127.0.0.1:8750", service: svc(8750) }),
        mf("localhost", { url: "http://localhost:8751/", service: svc(8751) }),
        mf("no-service", { url: "https://link.example.com" }),
        mf("no-url", { service: svc(8760) }),
        mf("gone", { url: "https://gone.example.com", service: svc(8770), status: "archived" }),
        mf("rest", { url: "https://rest.example.com", service: svc(8780), status: "paused" }),
      ],
      { domain: "example.com", panelHost: "", panelPort: 8700 },
    );
    expect(routes).toEqual([
      { app: "a", host: "a.example.com", target: "127.0.0.1:8710", status: "wildcard" },
      { app: "b", host: "b.example.com", target: "127.0.0.1:8720", status: "wildcard" },
      { app: "deep", host: "x.y.example.com", target: "127.0.0.1:8730", status: "explicit" },
      { app: "other", host: "other.net", target: "127.0.0.1:8740", status: "explicit" },
      { app: "rest", host: "rest.example.com", target: "127.0.0.1:8780", status: "wildcard" },
    ]);
  });

  test("the panel comes first; a hostname taken twice is a conflict for the later app", () => {
    const routes = routeTable([mf("z", { url: "https://same.example.com", service: svc(2) }), mf("a", { url: "https://same.example.com", service: svc(1) })], {
      domain: "example.com",
      panelHost: "space.example.com",
      panelPort: 8700,
    });
    expect(routes).toEqual([
      { app: "space", host: "space.example.com", target: "127.0.0.1:8700", status: "wildcard" },
      { app: "a", host: "same.example.com", target: "127.0.0.1:1", status: "wildcard" },
      { app: "z", host: "same.example.com", target: "127.0.0.1:2", status: "conflict" },
    ]);
  });

  test("helpers", () => {
    expect(hostStatus("a.example.com", "example.com")).toBe("wildcard");
    expect(hostStatus("example.com", "example.com")).toBe("explicit");
    expect(hostStatus("a.example.com", "")).toBe("explicit");
    expect(hostStatus("a.notexample.com", "example.com")).toBe("explicit");
    expect(routableHost("https://A.Example.com:8443/x")).toBe("a.example.com");
    expect(routableHost("http://[::1]:8700")).toBeUndefined();
    expect(routableHost("not a url")).toBeUndefined();
    expect(routableHost("https://a{b}.example.com")).toBeUndefined();
    expect(routableHost(undefined)).toBeUndefined();
  });

  test("with the direct origin, a wildcard app route gets its direct site; the panel, explicit and conflicting routes do not", () => {
    const routes = routeTable(
      [
        mf("a", { url: "https://a.example.com/docs", service: svc(8710) }),
        mf("deep", { url: "https://x.y.example.com", service: svc(8730) }),
        mf("z", { url: "https://a.example.com", service: svc(8740) }),
      ],
      { domain: "example.com", panelHost: "space.example.com", panelPort: 8700, direct: { domain: "lan.example.com", port: 8443 } },
    );
    expect(routes).toEqual([
      { app: "space", host: "space.example.com", target: "127.0.0.1:8700", status: "wildcard" },
      { app: "a", host: "a.example.com", target: "127.0.0.1:8710", status: "wildcard", direct: "https://a.lan.example.com:8443" },
      { app: "deep", host: "x.y.example.com", target: "127.0.0.1:8730", status: "explicit" },
      { app: "z", host: "a.example.com", target: "127.0.0.1:8740", status: "conflict" },
    ]);
    expect(directOrigin({ app: "a", host: "a.example.com", status: "wildcard" }, "example.com", undefined)).toBeUndefined();
  });
});

describe("renderCaddyfile", () => {
  const opts = { port: 8080, socket: "/ws/run/caddy.sock", logDir: "/ws/logs/router", spacePort: 8700 };

  test("global options, one site per route sorted by host, conflicts skipped, a 404 catch-all", () => {
    const routes: Route[] = [
      { app: "b", host: "b.example.com", target: "127.0.0.1:8720", status: "wildcard" },
      { app: "a", host: "a.example.com", target: "127.0.0.1:8710", status: "explicit" },
      { app: "c", host: "a.example.com", target: "127.0.0.1:8730", status: "conflict" },
    ];
    expect(renderCaddyfile(routes, opts)).toBe(
      [
        CADDYFILE_HEADER,
        "{",
        "\tadmin unix//ws/run/caddy.sock",
        "\tauto_https off",
        "\tdefault_bind 127.0.0.1",
        "}",
        "",
        "# a",
        "http://a.example.com:8080 {",
        "\thandle /_space/* {",
        "\t\treverse_proxy 127.0.0.1:8700 {",
        "\t\t\theader_up X-Space-App a",
        "\t\t}",
        "\t}",
        "\thandle {",
        "\t\treverse_proxy 127.0.0.1:8710 {",
        "\t\t\theader_up X-Space-User {header.Cf-Access-Authenticated-User-Email}",
        "\t\t}",
        "\t}",
        "\tlog {",
        "\t\toutput file /ws/logs/router/a.log {",
        "\t\t\troll_size 10MiB",
        "\t\t\troll_keep 3",
        "\t\t}",
        "\t}",
        "}",
        "",
        "# b",
        "http://b.example.com:8080 {",
        "\thandle /_space/* {",
        "\t\treverse_proxy 127.0.0.1:8700 {",
        "\t\t\theader_up X-Space-App b",
        "\t\t}",
        "\t}",
        "\thandle {",
        "\t\treverse_proxy 127.0.0.1:8720 {",
        "\t\t\theader_up X-Space-User {header.Cf-Access-Authenticated-User-Email}",
        "\t\t}",
        "\t}",
        "\tlog {",
        "\t\toutput file /ws/logs/router/b.log {",
        "\t\t\troll_size 10MiB",
        "\t\t\troll_keep 3",
        "\t\t}",
        "\t}",
        "}",
        "",
        "http://:8080 {",
        '\trespond "no such app" 404',
        "}",
        "",
      ].join("\n"),
    );
  });

  test("with a router key, every app's /_space/* carries it next to X-Space-App", () => {
    const text = renderCaddyfile([{ app: "a", host: "a.example.com", target: "127.0.0.1:8710", status: "wildcard" }], { ...opts, routerKey: "k123" });
    expect(text).toContain("\t\treverse_proxy 127.0.0.1:8700 {\n\t\t\theader_up X-Space-App a\n\t\t\theader_up X-Space-Router k123\n\t\t}\n");
  });

  test("the panel's site goes straight to ai-space and drops a client's X-Space-App", () => {
    const text = renderCaddyfile([{ app: "space", host: "space.example.com", target: "127.0.0.1:8700", status: "wildcard" }], opts);
    expect(text).toContain("http://space.example.com:8080 {\n\treverse_proxy 127.0.0.1:8700 {\n\t\theader_up X-Space-User {header.Cf-Access-Authenticated-User-Email}\n\t\theader_up -X-Space-App\n\t}\n");
    expect(text).not.toContain("handle /_space/*");
  });

  test("a fallback answers the hostnames no app claims, with the login and without a client's X-Space-App", () => {
    const text = renderCaddyfile([{ app: "a", host: "a.example.com", target: "127.0.0.1:8710", status: "wildcard" }], { ...opts, fallback: "127.0.0.1:9071" });
    expect(text.endsWith("http://:8080 {\n\treverse_proxy 127.0.0.1:9071 {\n\t\theader_up X-Space-User {header.Cf-Access-Authenticated-User-Email}\n\t\theader_up -X-Space-App\n\t}\n}\n")).toBe(true);
    expect(text).not.toContain("no such app");
    expect(text).toContain("http://a.example.com:8080 {");
  });

  test("the direct origin: an https site per wildcard app on loopback with the same handlers and no login, then the gateway for its other names", () => {
    const direct = { domain: "lan.example.com", port: 8443, cert: "/c/fullchain.pem", key: "/c/key.pem", gateway: "127.0.0.1:8702" };
    const routes: Route[] = [
      { app: "a", host: "a.example.com", target: "127.0.0.1:8710", status: "wildcard", direct: "https://a.lan.example.com:8443" },
      { app: "space", host: "space.example.com", target: "127.0.0.1:8700", status: "wildcard" },
      { app: "old", host: "old.example.net", target: "127.0.0.1:8720", status: "explicit" },
    ];
    const text = renderCaddyfile(routes, { ...opts, routerKey: "k123", direct });
    expect(text).toContain(
      [
        "# a (direct)",
        "https://a.lan.example.com:8443 {",
        "\tbind 127.0.0.1",
        "\ttls /c/fullchain.pem /c/key.pem",
        "\thandle /_space/* {",
        "\t\treverse_proxy 127.0.0.1:8700 {",
        "\t\t\theader_up X-Space-App a",
        "\t\t\theader_up X-Space-Router k123",
        "\t\t\theader_up -X-Space-User",
        "\t\t}",
        "\t}",
        "\thandle {",
        "\t\treverse_proxy 127.0.0.1:8710 {",
        "\t\t\theader_up -X-Space-User",
        "\t\t}",
        "\t}",
        "\tlog {",
        "\t\toutput file /ws/logs/router/a.log {",
        "\t\t\troll_size 10MiB",
        "\t\t\troll_keep 3",
        "\t\t}",
        "\t}",
        "}",
        "",
        "https://*.lan.example.com:8443 {",
        "\tbind 127.0.0.1",
        "\ttls /c/fullchain.pem /c/key.pem",
        "\thandle /_space/direct {",
        "\t\treverse_proxy 127.0.0.1:8700 {",
        "\t\t\theader_up X-Space-Router k123",
        "\t\t\theader_up X-Space-Road direct",
        "\t\t\theader_up -X-Space-User",
        "\t\t\theader_up -X-Space-App",
        "\t\t}",
        "\t}",
        "\thandle {",
        "\t\treverse_proxy 127.0.0.1:8702 {",
        "\t\t\theader_up -X-Space-User",
        "\t\t\theader_up -X-Space-App",
        "\t\t}",
        "\t}",
        "}",
        "",
        "http://:8080 {",
      ].join("\n"),
    );
    // One direct site: the panel and the explicit route have none; the public sites are as before.
    expect(text.match(/^https:\/\/[^ ]+ \{$/gm)).toEqual(["https://a.lan.example.com:8443 {", "https://*.lan.example.com:8443 {"]);
    expect(text).toContain("http://a.example.com:8080 {\n\thandle /_space/* {\n\t\treverse_proxy 127.0.0.1:8700 {\n\t\t\theader_up X-Space-App a\n\t\t\theader_up X-Space-Router k123\n\t\t}\n");
    // Without a package gateway, the direct domain's other names get the 404, the probe still answers; without the router's
    // key nothing could tell the probe apart, so there is none.
    const { gateway: _, ...noGateway } = direct;
    expect(renderCaddyfile(routes, { ...opts, direct: noGateway })).toContain('https://*.lan.example.com:8443 {\n\tbind 127.0.0.1\n\ttls /c/fullchain.pem /c/key.pem\n\trespond "no such app" 404\n}\n');
    expect(renderCaddyfile(routes, { ...opts, routerKey: "k123", direct: noGateway })).toContain('\t\t\theader_up X-Space-Road direct\n\t\t\theader_up -X-Space-User\n\t\t\theader_up -X-Space-App\n\t\t}\n\t}\n\thandle {\n\t\trespond "no such app" 404\n\t}\n}\n');
    expect(renderCaddyfile(routes, { ...opts, direct })).not.toContain("handle /_space/direct");
    // Off: no https site at all, even for a route that names one.
    expect(renderCaddyfile(routes, opts)).not.toContain("https://");
  });

  test("the mesh origin: one https site on the mesh address, the probe to ai-space, every other name to the gateway", () => {
    const mesh = { domain: "box.mesh.example.com", port: 8443, cert: "/m/fullchain.pem", key: "/m/key.pem", address: "100.64.0.5", gateway: "127.0.0.1:8702" };
    const routes: Route[] = [{ app: "a", host: "a.example.com", target: "127.0.0.1:8710", status: "wildcard" }];
    const text = renderCaddyfile(routes, { ...opts, routerKey: "k123", mesh });
    expect(text).toContain(
      [
        "# the mesh origin",
        "https://*.box.mesh.example.com:8443 {",
        "\tbind 100.64.0.5",
        "\ttls /m/fullchain.pem /m/key.pem",
        "\thandle /_space/mesh {",
        "\t\treverse_proxy 127.0.0.1:8700 {",
        "\t\t\theader_up X-Space-Router k123",
        "\t\t\theader_up X-Space-Road mesh",
        "\t\t\theader_up -X-Space-User",
        "\t\t\theader_up -X-Space-App",
        "\t\t}",
        "\t}",
        "\thandle {",
        "\t\treverse_proxy 127.0.0.1:8702 {",
        "\t\t\theader_up -X-Space-User",
        "\t\t\theader_up -X-Space-App",
        "\t\t}",
        "\t}",
        "}",
        "",
        "http://:8080 {",
      ].join("\n"),
    );
    // The app's own site is as before: the mesh site adds, it changes nothing else.
    expect(text.replace(/# the mesh origin\n[\s\S]*?\n}\n\n/, "")).toBe(renderCaddyfile(routes, { ...opts, routerKey: "k123" }));
    // No address (the client reports none, or not one of this machine's) or no gateway: no site at all.
    const { address: _a, ...noAddress } = mesh;
    const { gateway: _g, ...noGateway } = mesh;
    for (const m of [noAddress, noGateway]) expect(renderCaddyfile(routes, { ...opts, routerKey: "k123", mesh: m })).not.toContain("box.mesh");
    // Without the router's key nothing could tell the probe apart: the gateway gets every path.
    expect(renderCaddyfile(routes, { ...opts, mesh })).not.toContain("handle /_space/mesh");
  });

  test("no routes is still a valid file", () => {
    const text = renderCaddyfile([], opts);
    expect(text).toContain("auto_https off");
    expect(text).toContain("http://:8080 {");
    expect(text).not.toContain("reverse_proxy");
  });
});

function fakeRunner(fail = false) {
  const calls: string[][] = [];
  const run: Runner = async (cmd) => {
    calls.push(cmd);
    return fail ? { code: 1, stdout: "", stderr: "Error: adapting config\nconnection refused" } : { code: 0, stdout: "", stderr: "" };
  };
  return { calls, run };
}

describe("CaddyBackend", () => {
  test("writes only when the content changed; reload names the file and the socket; a failure carries Caddy's last line", async () => {
    const dir = await mkdtemp(join(tmpdir(), "space-router-"));
    const file = join(dir, "run", "Caddyfile");
    const ok = fakeRunner();
    const caddy = new CaddyBackend({ bin: "caddy", file, socket: join(dir, "run", "caddy.sock"), run: ok.run });
    expect(await caddy.write("a\n")).toBe(true);
    expect(await caddy.write("a\n")).toBe(false);
    expect(await caddy.write("b\n")).toBe(true);
    expect(await Bun.file(file).text()).toBe("b\n");
    await caddy.reload();
    expect(ok.calls).toEqual([["caddy", "reload", "--config", file, "--adapter", "caddyfile", "--address", `unix/${join(dir, "run", "caddy.sock")}`]]);
    await caddy.reload({ force: true });
    expect(ok.calls[1]?.at(-1)).toBe("--force");
    expect(await caddy.installed()).toBe(true);
    const bad = new CaddyBackend({ bin: "caddy", file, socket: "/s", run: fakeRunner(true).run });
    await expect(bad.reload()).rejects.toThrow("connection refused");
    expect(await bad.installed()).toBe(false);
  });
});

describe("Router", () => {
  const setup = async (backend: "none" | "caddy", fail = false) => {
    const dir = await mkdtemp(join(tmpdir(), "space-router-"));
    const apps: Manifest[] = [mf("a", { url: "https://a.example.com", service: svc(8710) })];
    const runner = fakeRunner(fail);
    const file = join(dir, "run", "Caddyfile");
    const log: string[] = [];
    const router = new Router({
      config: { backend, domain: "example.com", port: 8080, panelHost: "", caddyBin: "caddy", fallback: "" },
      apps: () => apps,
      panelPort: 8700,
      file,
      socket: join(dir, "run", "caddy.sock"),
      logDir: join(dir, "logs", "router"),
      backend: new CaddyBackend({ bin: "caddy", file, socket: join(dir, "run", "caddy.sock"), run: runner.run }),
      log: (l) => log.push(l),
      debounceMs: 10,
    });
    return { router, apps, runner, file, log };
  };

  test("coalesces calls into one write and one reload; nothing on a second sync without a change", async () => {
    const { router, apps, runner, file } = await setup("caddy");
    const results = await Promise.all([router.sync(), router.sync(), router.sync()]);
    expect(results.map((r) => r.ok)).toEqual([true, true, true]);
    expect(results[0]).toBe(results[1]);
    expect(runner.calls).toHaveLength(1);
    expect(await Bun.file(file).text()).toContain("http://a.example.com:8080 {");
    expect((await router.sync()).changed).toBe(false);
    expect(runner.calls).toHaveLength(1);
    apps.push(mf("b", { url: "https://b.example.com", service: svc(8720) }));
    expect((await router.syncNow()).changed).toBe(true);
    expect(runner.calls).toHaveLength(2);
    expect(router.status().routes.map((r) => r.app)).toEqual(["a", "b"]);
    router.stop();
  });

  test("a failed reload is recorded, not thrown, and retried on the next sync", async () => {
    const { router, runner, log } = await setup("caddy", true);
    const r = await router.sync();
    expect(r.ok).toBe(false);
    expect(r.error).toBe("connection refused");
    expect(router.status().lastSync?.ok).toBe(false);
    expect(log.at(-1)).toMatch(/sync failed: connection refused/);
    await router.sync();
    expect(runner.calls).toHaveLength(2);
  });

  test("backend none writes nothing but still lists the table", async () => {
    const { router, runner, file } = await setup("none");
    expect((await router.sync()).ok).toBe(true);
    expect(runner.calls).toEqual([]);
    expect(await Bun.file(file).exists()).toBe(false);
    expect(router.enabled).toBe(false);
    expect(router.status().routes).toEqual([{ app: "a", host: "a.example.com", target: "127.0.0.1:8710", status: "wildcard" }]);
  });
});

describe("Router with the direct origin", () => {
  test("lists each app's direct site, writes the gateway port, and a sync asked for reloads even without a change", async () => {
    const dir = await mkdtemp(join(tmpdir(), "space-router-"));
    const file = join(dir, "run", "Caddyfile");
    const runner = fakeRunner();
    const direct = { domain: "lan.example.com", port: 8443, cert: "/c/fullchain.pem", key: "/c/key.pem", origins: [] };
    const make = (backend: "none" | "caddy") =>
      new Router({
        config: { backend, domain: "example.com", port: 8080, panelHost: "", caddyBin: "caddy", fallback: "", direct },
        apps: () => [mf("a", { url: "https://a.example.com", service: svc(8710) }), mf("old", { url: "https://old.example.net", service: svc(8720) })],
        panelPort: 8700,
        packagePort: 8702,
        file,
        socket: join(dir, "run", "caddy.sock"),
        logDir: join(dir, "logs", "router"),
        backend: new CaddyBackend({ bin: "caddy", file, socket: join(dir, "run", "caddy.sock"), run: runner.run }),
        debounceMs: 10,
      });
    const router = make("caddy");
    expect([...router.directOrigins()]).toEqual([["a", "https://a.lan.example.com:8443"]]);
    expect(router.status().direct).toEqual({ domain: "lan.example.com", port: 8443 });
    expect(router.status().routes[0]).toEqual({ app: "a", host: "a.example.com", target: "127.0.0.1:8710", status: "wildcard", direct: "https://a.lan.example.com:8443" });
    expect((await router.sync()).changed).toBe(true);
    expect(await Bun.file(file).text()).toContain("https://*.lan.example.com:8443 {\n\tbind 127.0.0.1\n\ttls /c/fullchain.pem /c/key.pem\n\treverse_proxy 127.0.0.1:8702 {");
    expect((await router.syncNow()).changed).toBe(false);
    expect(runner.calls.map((c) => c.includes("--force"))).toEqual([false, true]);
    expect(make("none").directOrigins().size).toBe(0);
  });
});

describe("Router with the mesh origin", () => {
  const mesh = { domain: "box.mesh.example.com", port: 8443, cert: "/m/fullchain.pem", key: "/m/key.pem" };
  const make = async (opts: { packagePort?: number; fail?: (file: string) => boolean } = {}) => {
    const dir = await mkdtemp(join(tmpdir(), "space-router-"));
    const file = join(dir, "run", "Caddyfile");
    const calls: string[][] = [];
    const log: string[] = [];
    const run: Runner = async (cmd) => {
      calls.push(cmd);
      return opts.fail?.(await Bun.file(file).text()) ? { code: 1, stdout: "", stderr: "Error: listen tcp 100.64.0.5:8443: bind: can't assign requested address" } : { code: 0, stdout: "", stderr: "" };
    };
    const origins: (string | undefined)[] = [];
    const router: Router = new Router({
      config: { backend: "caddy", domain: "example.com", port: 8080, panelHost: "", caddyBin: "caddy", fallback: "", mesh },
      onSync: () => origins.push(router.meshOrigin()),
      apps: () => [mf("a", { url: "https://a.example.com", service: svc(8710) })],
      panelPort: 8700,
      routerKey: "k123",
      ...(opts.packagePort ? { packagePort: opts.packagePort } : {}),
      file,
      socket: join(dir, "run", "caddy.sock"),
      logDir: join(dir, "logs", "router"),
      backend: new CaddyBackend({ bin: "caddy", file, socket: join(dir, "run", "caddy.sock"), run }),
      log: (l) => log.push(l),
      debounceMs: 10,
    });
    return { router, file, calls, log, origins };
  };

  test("follows the address it is given: the site, its status and its origin come and go with it", async () => {
    const { router, file, calls, origins } = await make({ packagePort: 8702 });
    expect(router.status().mesh).toEqual({ domain: "box.mesh.example.com", port: 8443 });
    expect(router.meshOrigin()).toBeUndefined();
    await router.sync();
    expect(await Bun.file(file).text()).not.toContain("box.mesh");
    expect((await router.setMeshAddress("100.64.0.5"))?.changed).toBe(true);
    expect(await Bun.file(file).text()).toContain("https://*.box.mesh.example.com:8443 {\n\tbind 100.64.0.5\n");
    expect(router.status().mesh).toEqual({ domain: "box.mesh.example.com", port: 8443, address: "100.64.0.5" });
    expect(router.meshOrigin()).toBe("https://box.mesh.example.com:8443");
    // The same address again: no sync at all.
    expect(router.setMeshAddress("100.64.0.5")).toBeUndefined();
    expect((await router.setMeshAddress("100.64.0.9"))?.changed).toBe(true);
    expect(await Bun.file(file).text()).toContain("\tbind 100.64.0.9\n");
    expect((await router.setMeshAddress(undefined))?.changed).toBe(true);
    expect(await Bun.file(file).text()).not.toContain("box.mesh");
    expect(router.meshOrigin()).toBeUndefined();
    expect(router.status().mesh).toEqual({ domain: "box.mesh.example.com", port: 8443 });
    expect(calls).toHaveLength(4);
    // After each attempt, whoever follows the origin is told it.
    const site = "https://box.mesh.example.com:8443";
    expect(origins).toEqual([undefined, site, site, undefined]);
  });

  test("without a package gateway there is no site, whatever the address", async () => {
    const { router, file } = await make();
    await router.setMeshAddress("100.64.0.5");
    expect(await Bun.file(file).text()).not.toContain("box.mesh");
    expect(router.meshOrigin()).toBeUndefined();
  });

  test("a site Caddy refuses is left out, so the apps' routes still load, until the address changes", async () => {
    const { router, file, log } = await make({ packagePort: 8702, fail: (text) => text.includes("bind 100.64.0.5") });
    const r = await router.setMeshAddress("100.64.0.5");
    expect(r?.ok).toBe(true);
    expect(await Bun.file(file).text()).toContain("http://a.example.com:8080 {");
    expect(await Bun.file(file).text()).not.toContain("box.mesh");
    expect(router.meshOrigin()).toBeUndefined();
    expect(log.some((l) => l.includes("trying again without it"))).toBe(true);
    // Later syncs keep it out; a new address is tried.
    await router.syncNow();
    expect(await Bun.file(file).text()).not.toContain("box.mesh");
    await router.setMeshAddress("100.64.0.9");
    expect(await Bun.file(file).text()).toContain("\tbind 100.64.0.9\n");
    expect(router.meshOrigin()).toBe("https://box.mesh.example.com:8443");
  });

  test("a failure that is not the site's (Caddy is down) keeps the site for the next sync", async () => {
    let down = true;
    const { router, file, origins } = await make({ packagePort: 8702, fail: () => down });
    expect((await router.setMeshAddress("100.64.0.5"))?.ok).toBe(false);
    expect(router.meshOrigin()).toBeUndefined();
    down = false;
    expect((await router.syncNow()).ok).toBe(true);
    expect(await Bun.file(file).text()).toContain("\tbind 100.64.0.5\n");
    expect(router.meshOrigin()).toBe("https://box.mesh.example.com:8443");
    // Told once per attempt, not once per retry inside it.
    expect(origins).toEqual([undefined, "https://box.mesh.example.com:8443"]);
  });
});

describe("MeshRoad", () => {
  const status = (addresses: string[] | undefined): MeshStatus => addresses ? { available: true, self: { name: "box", dnsName: "box.ts.internal", addresses, online: true, tags: [] }, nodes: [] } : { available: false, reason: "stopped", nodes: [] };

  test("an address is bindable only when the client reports it and it is one of this machine's interfaces", () => {
    expect(bindableAddress(status(["fd7a:115c:a1e0::5", "100.64.0.5"]), ["127.0.0.1", "100.64.0.5"])).toEqual({ address: "100.64.0.5" });
    expect(bindableAddress(status(["100.64.0.5"]), ["127.0.0.1"])).toEqual({ unbound: "100.64.0.5" });
    expect(bindableAddress(status(undefined), ["100.64.0.5"])).toEqual({});
    expect(bindableAddress(status(["fd7a:115c:a1e0::5"]), ["100.64.0.5"])).toEqual({});
  });

  test("tells each change once, says once per address that a userspace client has no interface", async () => {
    let addresses: string[] | undefined = ["100.64.0.5"];
    let interfaces = ["127.0.0.1"];
    const told: (string | undefined)[] = [];
    const log: string[] = [];
    const road = new MeshRoad({ mesh: { status: async () => status(addresses) }, interfaces: () => interfaces, onChange: (a) => { told.push(a); }, log: (l) => log.push(l) });
    await road.sync(); await road.sync();
    expect(told).toEqual([]);
    expect(log.filter((l) => l.includes("not an address of this machine"))).toHaveLength(1);
    interfaces = ["127.0.0.1", "100.64.0.5"];
    await road.sync(); await road.sync();
    expect(told).toEqual(["100.64.0.5"]);
    expect(road.address()).toBe("100.64.0.5");
    addresses = ["100.64.0.9"]; interfaces = ["100.64.0.9"];
    await road.sync();
    addresses = undefined;
    await road.sync();
    expect(told).toEqual(["100.64.0.5", "100.64.0.9", undefined]);
    expect(road.address()).toBeUndefined();
    road.stop();
  });
});

describe("GET /_space/direct", () => {
  const key = "k123";
  const allowed = directOriginRule({
    connections: () => [
      { direction: "outgoing", url: "https://hub.example.com", enabled: true },
      { direction: "outgoing", url: "https://off.example.com", enabled: false },
      { direction: "incoming", url: null, enabled: true },
    ],
    panelHost: "space.example.com",
    extra: ["https://other.example.net"],
  });
  const routes = createDirectProbeRoutes({ spaceId: "space-1", routerKey: key, allowed })["/_space/direct"]!;
  const req = (method: string, headers: Record<string, string>) => new Request("https://a.lan.example.com:8443/_space/direct", { method, headers });
  const router = { "x-space-app": "a", "x-space-router": key };

  test("answers this Space's id, not cached; CORS and the private network grant only for an allowed Origin", async () => {
    for (const origin of ["https://hub.example.com", "https://space.example.com", "https://other.example.net"]) {
      const res = routes.GET!(req("GET", { ...router, origin }));
      expect(await res.json()).toEqual({ ok: true, spaceId: "space-1" });
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("access-control-allow-origin")).toBe(origin);
      expect(res.headers.get("access-control-allow-private-network")).toBe("true");
      expect(res.headers.get("vary")).toBe("Origin");
    }
    for (const origin of ["https://off.example.com", "https://evil.example", "http://space.example.com", "null"]) {
      const res = routes.GET!(req("GET", { ...router, origin }));
      expect(res.status).toBe(200);
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
      expect(res.headers.get("access-control-allow-private-network")).toBeNull();
    }
    // Same origin: no Origin header, the JSON still comes.
    expect(await routes.GET!(req("GET", router)).json()).toEqual({ ok: true, spaceId: "space-1" });
  });

  test("a preflight is answered the same way; without the router's key there is nothing here", async () => {
    const pre = routes.OPTIONS!(req("OPTIONS", { ...router, origin: "https://hub.example.com", "access-control-request-method": "GET", "access-control-request-private-network": "true" }));
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("https://hub.example.com");
    expect(pre.headers.get("access-control-allow-private-network")).toBe("true");
    expect(pre.headers.get("access-control-allow-methods")).toBe("GET");
    const refused = routes.OPTIONS!(req("OPTIONS", { ...router, origin: "https://evil.example" }));
    expect(refused.headers.get("access-control-allow-origin")).toBeNull();
    expect(refused.headers.get("access-control-allow-methods")).toBeNull();
    for (const headers of [{ origin: "https://hub.example.com" }, { "x-space-app": "a", "x-space-router": "wrong", origin: "https://hub.example.com" }] as Record<string, string>[]) {
      const res = routes.GET!(req("GET", headers));
      expect(res.status).toBe(404);
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }
  });

  test("answers on the direct domain's other names too, through its wildcard site only; the mesh probe stays strict", async () => {
    const site = { "x-space-router": key, "x-space-road": "direct" };
    const res = routes.GET!(req("GET", { ...site, origin: "https://hub.example.com" }));
    expect(await res.json()).toEqual({ ok: true, spaceId: "space-1" });
    expect(res.headers.get("access-control-allow-origin")).toBe("https://hub.example.com");
    expect(routes.OPTIONS!(req("OPTIONS", { ...site, origin: "https://hub.example.com" })).status).toBe(204);
    // A wrong key, the mesh road, no road, the road without the key: nothing here.
    for (const headers of [{ ...site, "x-space-router": "wrong" }, { ...site, "x-space-road": "mesh" }, { "x-space-router": key }, { "x-space-road": "direct" }, {}] as Record<string, string>[]) {
      expect(routes.GET!(req("GET", { ...headers, origin: "https://hub.example.com" })).status).toBe(404);
    }
    // The mesh probe does not take the direct road's requests.
    expect(createDirectProbeRoutes({ spaceId: "space-1", routerKey: key, allowed })["/_space/mesh"]!.GET!(req("GET", site)).status).toBe(404);
  });
});

describe("GET /_space/mesh", () => {
  const key = "k123";
  const allowed = directOriginRule({ connections: () => [{ direction: "outgoing", url: "https://hub.example.com", enabled: true }], panelHost: "space.example.com" });
  const routes = createDirectProbeRoutes({ spaceId: "space-1", routerKey: key, allowed })["/_space/mesh"]!;
  const req = (method: string, headers: Record<string, string>) => new Request("https://notes-0123456789abcdef.box.mesh.example.com:8443/_space/mesh", { method, headers });
  const site = { "x-space-router": key, "x-space-road": "mesh" };

  test("answers this Space's id through the mesh site only, with the direct probe's CORS rule", async () => {
    const res = routes.GET!(req("GET", { ...site, origin: "https://hub.example.com" }));
    expect(await res.json()).toEqual({ ok: true, spaceId: "space-1" });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("access-control-allow-origin")).toBe("https://hub.example.com");
    expect(res.headers.get("access-control-allow-private-network")).toBe("true");
    expect(routes.GET!(req("GET", { ...site, origin: "https://evil.example" })).headers.get("access-control-allow-origin")).toBeNull();
    const pre = routes.OPTIONS!(req("OPTIONS", { ...site, origin: "https://space.example.com", "access-control-request-method": "GET" }));
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-methods")).toBe("GET");
    // An app's site (it always names its app), a wrong key, no road, a client of ai-space's own port: nothing here.
    for (const headers of [{ ...site, "x-space-app": "a" }, { ...site, "x-space-router": "wrong" }, { "x-space-router": key }, { "x-space-road": "mesh" }, {}] as Record<string, string>[]) {
      expect(routes.GET!(req("GET", { ...headers, origin: "https://hub.example.com" })).status).toBe(404);
    }
    // And the direct probe does not answer the mesh site's requests.
    expect(createDirectProbeRoutes({ spaceId: "space-1", routerKey: key, allowed })["/_space/direct"]!.GET!(req("GET", site)).status).toBe(404);
  });

  test("a panel on the viewer's own machine may read the mesh answer, and not the direct one", () => {
    const at = (path: string, headers: Record<string, string>) => createDirectProbeRoutes({ spaceId: "space-1", routerKey: key, allowed })[path]!.GET!(req("GET", headers)).headers.get("access-control-allow-origin");
    for (const origin of ["http://127.0.0.1:8700", "http://localhost:8700"]) {
      expect(at("/_space/mesh", { ...site, origin })).toBe(origin);
      expect(at("/_space/direct", { ...site, "x-space-road": "direct", origin })).toBeNull();
    }
    for (const origin of ["null", "http://127.0.0.1.evil.example", "https://localhost.evil.example"]) expect(at("/_space/mesh", { ...site, origin })).toBeNull();
  });
});

// The optional real-Caddy lane (SPACE_TEST_CADDY=<caddy binary>, as in packages/gateway.test.ts): the rendered direct sites load,
// serve the operator's certificate on loopback, drop a client's X-Space-User and keep the Host the package gateway reads.
if (process.env.SPACE_TEST_CADDY) test("Caddy serves the direct sites as rendered", async () => {
  const dir = await mkdtemp(join(tmpdir(), "space-direct-caddy-"));
  const free = () => { const l = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }); const p = l.port; l.stop(true); return p; };
  const echo = (name: string) => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => Response.json({ name, host: r.headers.get("host"), user: r.headers.get("x-space-user"), app: r.headers.get("x-space-app"), key: r.headers.get("x-space-router") }) });
  const [app, space, gateway] = [echo("app"), echo("space"), echo("gateway")];
  const port = free();
  const cert = join(dir, "cert.pem"), key = join(dir, "key.pem"), config = join(dir, "Caddyfile");
  const openssl = Bun.spawn(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=*.lan.example.test", "-addext", "subjectAltName=DNS:*.lan.example.test"], { stdout: "ignore", stderr: "ignore" });
  expect(await openssl.exited).toBe(0);
  const routes: Route[] = [{ app: "a", host: "a.example.test", target: `127.0.0.1:${app.port}`, status: "wildcard", direct: `https://a.lan.example.test:${port}` }];
  const text = renderCaddyfile(routes, { port: free(), socket: "/unused", logDir: dir, spacePort: space.port!, routerKey: "k123", direct: { domain: "lan.example.test", port, cert, key, gateway: `127.0.0.1:${gateway.port}` } });
  // A unix socket path in a temp dir can pass the OS limit; this run needs no admin endpoint.
  await Bun.write(config, text.replace("\tadmin unix//unused", "\tadmin off"));
  const child = Bun.spawn([process.env.SPACE_TEST_CADDY!, "run", "--config", config, "--adapter", "caddyfile"], { env: { PATH: process.env.PATH, HOME: dir, XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir }, stdout: "ignore", stderr: "ignore" });
  const get = async (host: string, path: string) => {
    const r = await Bun.$`curl -s --cacert ${cert} --resolve ${host}:${port}:127.0.0.1 -H ${"X-Space-User: forged"} https://${host}:${port}${path}`.nothrow().quiet();
    return r.exitCode === 0 ? JSON.parse(r.stdout.toString()) : undefined;
  };
  try {
    let page: unknown;
    for (let i = 0; i < 100 && !page; i++) { page = await get("a.lan.example.test", "/x"); if (!page) await Bun.sleep(25); }
    expect(page).toEqual({ name: "app", host: `a.lan.example.test:${port}`, user: null, app: null, key: null });
    expect(await get("a.lan.example.test", "/_space/direct")).toEqual({ name: "space", host: `a.lan.example.test:${port}`, user: null, app: "a", key: "k123" });
    expect(await get("notes-0123456789abcdef.lan.example.test", "/")).toEqual({ name: "gateway", host: `notes-0123456789abcdef.lan.example.test:${port}`, user: null, app: null, key: null });
    expect(await get("notes-0123456789abcdef.lan.example.test", "/_space/direct")).toEqual({ name: "space", host: `notes-0123456789abcdef.lan.example.test:${port}`, user: null, app: null, key: "k123" });
  } finally {
    child.kill("SIGTERM"); await child.exited;
    for (const s of [app, space, gateway]) s.stop(true);
  }
}, 15_000);

// The same lane for the mesh site, bound to 127.0.0.1 in place of a tailnet address: it loads, the probe reaches ai-space with
// the key and the road and without a client's X-Space-App, and every other path and name reaches the gateway with Host kept.
if (process.env.SPACE_TEST_CADDY) test("Caddy serves the mesh site as rendered", async () => {
  const dir = await mkdtemp(join(tmpdir(), "space-mesh-caddy-"));
  const free = () => { const l = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }); const p = l.port; l.stop(true); return p; };
  const echo = (name: string) => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => Response.json({ name, host: r.headers.get("host"), user: r.headers.get("x-space-user"), app: r.headers.get("x-space-app"), key: r.headers.get("x-space-router"), road: r.headers.get("x-space-road") }) });
  const [space, gateway] = [echo("space"), echo("gateway")];
  const port = free();
  const cert = join(dir, "cert.pem"), key = join(dir, "key.pem"), config = join(dir, "Caddyfile");
  const openssl = Bun.spawn(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=*.box.mesh.example.test", "-addext", "subjectAltName=DNS:*.box.mesh.example.test"], { stdout: "ignore", stderr: "ignore" });
  expect(await openssl.exited).toBe(0);
  const text = renderCaddyfile([], { port: free(), socket: "/unused", logDir: dir, spacePort: space.port!, routerKey: "k123", mesh: { domain: "box.mesh.example.test", port, cert, key, address: "127.0.0.1", gateway: `127.0.0.1:${gateway.port}` } });
  await Bun.write(config, text.replace("\tadmin unix//unused", "\tadmin off"));
  const child = Bun.spawn([process.env.SPACE_TEST_CADDY!, "run", "--config", config, "--adapter", "caddyfile"], { env: { PATH: process.env.PATH, HOME: dir, XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir }, stdout: "ignore", stderr: "ignore" });
  const host = "notes-0123456789abcdef.box.mesh.example.test";
  const get = async (path: string) => {
    const r = await Bun.$`curl -s --cacert ${cert} --resolve ${host}:${port}:127.0.0.1 -H ${"X-Space-User: forged"} -H ${"X-Space-App: forged"} https://${host}:${port}${path}`.nothrow().quiet();
    return r.exitCode === 0 ? JSON.parse(r.stdout.toString()) : undefined;
  };
  try {
    let page: unknown;
    for (let i = 0; i < 100 && !page; i++) { page = await get("/x"); if (!page) await Bun.sleep(25); }
    expect(page).toEqual({ name: "gateway", host: `${host}:${port}`, user: null, app: null, key: null, road: null });
    expect(await get("/_space/mesh")).toEqual({ name: "space", host: `${host}:${port}`, user: null, app: null, key: "k123", road: "mesh" });
    expect(await get("/_space/direct")).toEqual({ name: "gateway", host: `${host}:${port}`, user: null, app: null, key: null, road: null });
  } finally {
    child.kill("SIGTERM"); await child.exited;
    for (const s of [space, gateway]) s.stop(true);
  }
}, 15_000);
