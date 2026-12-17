import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { personsClient } from "../auth/caller.ts";
import { Connections } from "../packages/connections.ts";
import { PackageLinks } from "../packages/links.ts";
import type { WsAttachment } from "../terminal/service.ts";
import { clientAddress, createNearRoutes, forwardedAddress, sameNetwork } from "./near.ts";

// The near hint of the direct origin (docs/router.md#the-near-hint).

const cleanups: (() => void)[] = [];
afterEach(() => { for (const f of cleanups.splice(0).reverse()) f(); });

test("sameNetwork: equal IPv4, the same IPv6 /64, mapped IPv4 as IPv4; nothing else", () => {
  expect(sameNetwork("203.0.113.5", "203.0.113.5")).toBe(true);
  expect(sameNetwork("203.0.113.5", "203.0.113.6")).toBe(false);
  expect(sameNetwork("2001:db8:1:2::10", "2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe(true);
  expect(sameNetwork("2001:db8:1:2::10", "2001:db8:1:3::10")).toBe(false);
  expect(sameNetwork("[2001:DB8:1:2::10]", "2001:db8:1:2:0:0:0:1")).toBe(true);
  expect(sameNetwork("fe80::1%en0", "fe80::2")).toBe(true);
  expect(sameNetwork("::ffff:203.0.113.5", "203.0.113.5")).toBe(true);
  expect(sameNetwork("::ffff:cb00:7105", "203.0.113.5")).toBe(true);
  // Different families, empty, unparsable.
  expect(sameNetwork("203.0.113.5", "2001:db8::1")).toBe(false);
  for (const bad of ["", "nope", "203.0.113.256", "1:2:3:4:5:6:7:8:9", "1::2::3", "2001:db8::g"]) expect(sameNetwork(bad, bad)).toBe(false);
  // Loopback and unspecified: what every client looks like behind a proxy that names none.
  for (const local of ["127.0.0.1", "::1", "::ffff:127.0.0.1", "0.0.0.0", "::"]) expect(sameNetwork(local, local)).toBe(false);
});

test("clientAddress: CF-Connecting-IP, else the first X-Forwarded-For, else the socket's peer", () => {
  const server = { requestIP: () => ({ address: "198.51.100.7" }) };
  const req = (headers: Record<string, string>) => new Request("https://space.example.com/api/direct/near", { headers });
  expect(clientAddress(req({ "cf-connecting-ip": "203.0.113.5", "x-forwarded-for": "203.0.113.9" }), server)).toBe("203.0.113.5");
  expect(clientAddress(req({ "x-forwarded-for": "203.0.113.9, 10.0.0.1" }), server)).toBe("203.0.113.9");
  expect(clientAddress(req({}), server)).toBe("198.51.100.7");
  expect(clientAddress(req({}), undefined)).toBe("");
  // What the sign-in limiter has always read (auth/api.ts `clientOf`).
  expect(forwardedAddress(req({ "x-forwarded-for": " 203.0.113.9 , 10.0.0.1" }))).toBe("203.0.113.9");
  expect(forwardedAddress(req({}))).toBe("");
});

/** A hub's links with one incoming connection, and a socket opened on it from `address`. */
function hub() {
  const db = new Database(":memory:"); cleanups.push(() => db.close());
  const store = new Connections(db, crypto.randomUUID());
  const links = new PackageLinks(store, { env: {}, apps: () => [] }); cleanups.push(() => links.close());
  const dial = (address?: string) => {
    const space = crypto.randomUUID();
    const c = store.create({ remoteSpaceId: space, direction: "incoming" }).connection;
    const socket = { send() {}, close() {}, getBufferedAmount: () => 0 };
    const attachment: WsAttachment = links.accept(c, () => true, address);
    attachment.open(socket as never);
    return { space, id: c.id, close: () => attachment.close(socket as never, 1000, "") };
  };
  return { store, links, dial };
}

test("the links name the Spaces whose live incoming channel came from the caller's network, and forget a closed one", () => {
  const { store, links, dial } = hub();
  const home = dial("203.0.113.5"), office = dial("198.51.100.7"), unknown = dial();
  expect(links.near("203.0.113.5")).toEqual([home.space]);
  expect(links.near("::ffff:198.51.100.7")).toEqual([office.space]);
  expect(links.near("192.0.2.1")).toEqual([]);
  expect(links.status().find((c) => c.id === unknown.id)?.connected).toBe(true);
  // Nothing of the address shows in the connection list.
  expect(JSON.stringify(links.status())).not.toContain("203.0.113.5");
  home.close();
  expect(links.near("203.0.113.5")).toEqual([]);
  // A disabled connection is not near either.
  store.update(office.id, { enabled: false });
  expect(links.near("198.51.100.7")).toEqual([]);
});

test("GET /api/direct/near answers a person's client only, by its address, and nothing when off", async () => {
  const { links, dial } = hub();
  const home = dial("203.0.113.5");
  const isDevice = (t: string) => t === "device-1";
  const make = (on: boolean) => createNearRoutes({ on, client: (r) => personsClient(r, { isDevice }), spaces: (a) => links.near(a) })["/api/direct/near"]!.GET;
  const ask = async (on: boolean, headers: Record<string, string>) => (await make(on)(new Request("https://space.example.com/api/direct/near", { headers }), { requestIP: () => ({ address: "127.0.0.1" }) }).json()) as { spaces: string[] };
  const from = { "cf-connecting-ip": "203.0.113.5" };
  // A browser session (no bearer) and a device credential.
  expect(await ask(true, from)).toEqual({ spaces: [home.space] });
  expect(await ask(true, { ...from, authorization: "Bearer device-1" })).toEqual({ spaces: [home.space] });
  // Another network, or one the proxy does not name (loopback).
  expect(await ask(true, { "cf-connecting-ip": "203.0.113.6" })).toEqual({ spaces: [] });
  expect(await ask(true, {})).toEqual({ spaces: [] });
  // An app's token, the operator token, a hub's: not a person's client.
  for (const t of ["app-token", "operator", "hub-token"]) expect(await ask(true, { ...from, authorization: `Bearer ${t}` })).toEqual({ spaces: [] });
  // SPACE_DIRECT_AUTO=off.
  expect(await ask(false, from)).toEqual({ spaces: [] });
  // A closed connection is forgotten.
  home.close();
  expect(await ask(true, from)).toEqual({ spaces: [] });
});
