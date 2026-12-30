import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { managerGuard } from "../auth/manager.ts";
import { AuthService } from "../auth/service.ts";
import { AuthStore } from "../auth/store.ts";
import type { RouteRequest } from "../http.ts";
import { createRemoteRoutes } from "./api.ts";
import { RemoteOffer } from "./offer.ts";
import { RemoteAccess } from "./service.ts";
import { markRemote } from "./through.ts";

const ends: (() => unknown)[] = [];
afterEach(async () => { for (const end of ends.splice(0)) await end(); });

/** The routes of a Space whose relay is nowhere. */
async function space() {
  const db = new Database(":memory:"), home = await mkdtemp(join(tmpdir(), "r-"));
  const remote = new RemoteAccess({ home, relay: { zone: "relay.test", port: 443 }, platform: "linux", auth: new AuthService(new AuthStore(db)), routes: () => ({}), app: () => undefined, websocket: { message() {} }, onOrigin: () => {}, endApps: () => {}, dial: { host: "127.0.0.1", port: 1 } });
  ends.push(() => remote.stop());
  const offer = new RemoteOffer(db);
  const routes = createRemoteRoutes({ remote, offer, manager: managerGuard({ token: "op", isOther: (t) => t === "app" }) });
  const call = async (method: "GET" | "PUT", body?: unknown, o: { token?: string; device?: boolean } = {}) => {
    const req = new Request("http://127.0.0.1/api/remote", { method, headers: { authorization: `Bearer ${o.token ?? "op"}` }, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (o.device) markRemote(req);
    const r = await routes["/api/remote"][method](req as RouteRequest);
    return { status: r.status, body: await r.json() as { offer?: true; enabled?: boolean } };
  };
  const offered = async (device = false) => (await call("GET", undefined, { device })).body.offer;
  return { home, offer, call, offered };
}

test("a new Space may point out other devices until that is put away; a Space from before is never asked", async () => {
  const s = await space();
  expect(await s.offered()).toBeUndefined();
  s.offer.begin();
  expect([await s.offered(), await s.offered(true)]).toEqual([true, undefined]);
  expect((await s.call("PUT", { offer: true })).status).toBe(400);
  expect((await s.call("PUT", { offer: false }, { token: "app" })).status).toBe(403);
  expect((await s.call("PUT", { offer: false })).status).toBe(200);
  // Putting it away changes nothing else, and it does not come back.
  expect(await readdir(s.home)).toEqual([]);
  s.offer.begin();
  expect(await s.offered()).toBeUndefined();
});

test.skipIf(process.platform === "win32")("turning remote access on answers it as well, also once it is off again", async () => {
  const s = await space();
  s.offer.begin();
  for (const enabled of [true, false]) expect((await s.call("PUT", { enabled })).body.enabled).toBe(enabled);
  expect(await s.offered()).toBeUndefined();
});
