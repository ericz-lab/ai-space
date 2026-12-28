import { describe, expect, test } from "bun:test";
import { createGatewaySettingsRoutes } from "../gateway/settings.ts";
import { createInventoryRoutes } from "../model/inventory.ts";
import { createReadinessRoutes } from "../model/readiness.ts";
import { type CliInstalls, createCliInstallRoutes } from "../runtimes/install.ts";
import { type CliLogins, createCliLoginRoutes } from "../runtimes/login.ts";
import { markOwner } from "./caller.ts";
import { managerGuard } from "./manager.ts";

/** Who may change what this Space runs on: each kind of credential, against every route that does (docs/auth.md). */

const OTHERS = { "sat_app": "an app", "srt_run": "an agent's turn", "consumer-key": "a consumer", "hub-token": "a hub" };
const guard = (token: string) => managerGuard({ token, isDevice: (t) => t === "device", isOther: (t) => t in OTHERS });
const request = (bearer?: string, method = "POST") => new Request("http://127.0.0.1/", { method, headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, ...(method === "GET" ? {} : { body: "{}" }) });
const status = async (token: string, bearer?: string) => (await guard(token)(request(bearer)))?.status;

describe("the Space's manager", () => {
  test("with no operator token, only a request that presents nothing or a device's credential is", async () => {
    expect(await status("")).toBeUndefined();
    expect(await status("", "device")).toBeUndefined();
    for (const other of Object.keys(OTHERS)) expect(await status("", other)).toBe(403);
    // One that is not known, as an app's that was replaced, is no more than those.
    expect(await status("", "sat_old")).toBe(401);
  });

  test("with one, only that token or the owner's session is", async () => {
    expect(await status("op", "op")).toBeUndefined();
    expect(await status("op")).toBe(401);
    expect(await status("op", "wrong")).toBe(401);
    for (const other of Object.keys(OTHERS)) expect(await status("op", other)).toBe(403);
    const owner = request();
    markOwner(owner);
    expect(await guard("op")(owner)).toBeUndefined();
  });

  test("every route that runs, adds or configures something asks it", async () => {
    let ran = 0;
    const did = () => (ran++, undefined as never);
    const manager = guard("");
    const logins = { list: () => (ran++, []), start: did, code: did, cancel: did } as unknown as CliLogins;
    type Table = Record<string, Record<string, (r: Request) => Promise<Response>>>;
    const login = createCliLoginRoutes({ logins, manager }) as unknown as Table;
    const install = createCliInstallRoutes({ installs: { list: did, start: did, cancel: did } as unknown as CliInstalls, manager }) as unknown as Table;
    const inventory = createInventoryRoutes({ manager, home: "/nowhere", probe: did } as unknown as Parameters<typeof createInventoryRoutes>[0]) as unknown as Table;
    const readiness = createReadinessRoutes({ manager, recheck: did } as unknown as Parameters<typeof createReadinessRoutes>[0]) as unknown as Table;
    const gateway = createGatewaySettingsRoutes({ manager, gateway: {}, home: "/nowhere", env: {}, envFile: "/nowhere/.env" } as unknown as Parameters<typeof createGatewaySettingsRoutes>[0]) as unknown as Table;
    const routes: [Table, string, string][] = [
      [login, "/api/model/login", "GET"],
      [login, "/api/model/login", "POST"],
      [login, "/api/model/login", "DELETE"],
      [login, "/api/model/login/code", "POST"],
      [install, "/api/model/install", "GET"],
      [install, "/api/model/install", "POST"],
      [install, "/api/model/install", "DELETE"],
      [inventory, "/api/model/status/probe", "POST"],
      [inventory, "/api/model/runtimes", "POST"],
      [readiness, "/api/model/readiness", "POST"],
      ...Object.entries(gateway).flatMap(([path, methods]) => Object.keys(methods).map((m): [Table, string, string] => [gateway, path, m])),
    ];
    expect(routes.length).toBeGreaterThan(12);
    for (const [table, path, method] of routes)
      for (const other of Object.keys(OTHERS)) expect([path, method, other, (await table[path]![method]!(request(other, method))).status]).toEqual([path, method, other, 403]);
    expect(ran).toBe(0);
  });
});
