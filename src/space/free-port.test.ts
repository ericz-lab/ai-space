import { expect, test } from "bun:test";
import { freePort, portFree } from "./free-port.ts";

test("freePort gives a loopback port that is free, and portFree sees it taken while a server holds it", () => {
  const port = freePort();
  expect(port).toBeGreaterThan(0);
  expect(port).toBeLessThanOrEqual(65535);
  expect(portFree(port)).toBe(true);
  const server = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() });
  try {
    expect(portFree(port)).toBe(false);
  } finally {
    server.stop(true);
  }
  expect(portFree(port)).toBe(true);
});

test("portFree sees a plain TCP listener too", () => {
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  try {
    expect(portFree(listener.port)).toBe(false);
  } finally {
    listener.stop(true);
  }
});
