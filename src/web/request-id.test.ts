import { expect, test } from "bun:test";
import { uuidV4 } from "../space/packages/contract.ts";
import { requestId } from "./request-id.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

test("in a secure context it is crypto.randomUUID", () => {
  expect(requestId({ randomUUID: () => "from-random-uuid", getRandomValues: crypto.getRandomValues.bind(crypto) })).toBe("from-random-uuid");
  expect(requestId()).toMatch(UUID);
});

test("over plain http (no randomUUID) it is still a lowercase UUID v4 the routes accept", () => {
  const insecure = { getRandomValues: crypto.getRandomValues.bind(crypto) };
  const seen = new Set<string>();
  for (let i = 0; i < 200; i++) {
    const id = requestId(insecure);
    expect(id).toMatch(UUID);
    expect(uuidV4(id, "id")).toBe(id); // the package routes' check, the strictest of the receivers
    seen.add(id);
  }
  expect(seen.size).toBe(200);
});

test("the fallback sets the version and variant bits whatever the random bytes are", () => {
  const all = (fill: number) => ({ getRandomValues: <T extends ArrayBufferView | null>(a: T) => (a instanceof Uint8Array && a.fill(fill), a) });
  expect(requestId(all(0xff))).toBe("ffffffff-ffff-4fff-bfff-ffffffffffff");
  expect(requestId(all(0x00))).toBe("00000000-0000-4000-8000-000000000000");
});
