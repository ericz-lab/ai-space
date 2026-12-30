import { expect, test } from "bun:test";
import { DEFAULT_PORT, listenPortOf, portOf, reachHost } from "./port.ts";

const at = (v: string | undefined) => ({ SPACE_PORT: v });

test("unset or blank is the default port", () => {
  // config.ts read `Number(env.SPACE_PORT ?? 8700)`, so `SPACE_PORT=` was 0: a random port.
  for (const v of [undefined, "", "  "]) {
    expect(listenPortOf(at(v))).toBe(DEFAULT_PORT);
    expect(portOf(at(v))).toBe(DEFAULT_PORT);
  }
  expect(DEFAULT_PORT).toBe(8700);
});

test("digits up to 65535 are the port, around blanks", () => {
  expect(listenPortOf(at("9000"))).toBe(9000);
  expect(listenPortOf(at(" 8711 "))).toBe(8711);
  expect(listenPortOf(at("65535"))).toBe(65535);
  expect(portOf(at("18700"))).toBe(18700);
});

test("0 lets the Server pick a port; another process cannot know it and reads the default", () => {
  expect(listenPortOf(at("0"))).toBe(0);
  expect(portOf(at("0"))).toBe(DEFAULT_PORT);
});

test("a malformed value: the Server refuses it, a reader takes the default", () => {
  for (const v of ["abc", "9e3", "-1", "70000", "8700.5", "0x10", "123456"]) {
    expect([v, listenPortOf(at(v))]).toEqual([v, undefined]);
    expect([v, portOf(at(v))]).toEqual([v, DEFAULT_PORT]);
  }
});

test("a Server that listens on every address is reached on loopback, any other where it listens", () => {
  for (const v of [undefined, "", " ", "0.0.0.0", "::", "[::]", "127.0.0.1"]) expect(reachHost(v)).toBe("127.0.0.1");
  expect(["192.168.4.131", "localhost", "::1", "[fd00::7]"].map(reachHost)).toEqual(["192.168.4.131", "localhost", "[::1]", "[fd00::7]"]);
});
