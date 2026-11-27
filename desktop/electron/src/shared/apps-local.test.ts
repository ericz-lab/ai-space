import { describe, expect, test } from "bun:test";
import { CLIENT_ACCENT, isLoopbackHost, windowAddress } from "./apps.ts";

const BASE = "http://127.0.0.1:8700";
const usage = { url: "https://usage.dailie.ai/?lang={lang}&accent={accent}", service: { port: 8880, health: "ok" } };

describe("where the window opens an app", () => {
  test("this computer's Space, a public hostname and its own server: the loopback port, path for path", () => {
    expect(windowAddress(usage, BASE, "zh", true)).toEqual({ address: `http://127.0.0.1:8880/?lang=zh&accent=${CLIENT_ACCENT}`, public: `https://usage.dailie.ai/?lang=zh&accent=${CLIENT_ACCENT}` });
    expect(windowAddress({ url: "https://x.example.com/a/b?c=1#d", service: { port: 9000 } }, BASE, "en", true)?.address).toBe("http://127.0.0.1:9000/a/b?c=1#d");
  });
  test("already local: a Space path (the gateway) or a loopback address stays", () => {
    expect(windowAddress({ url: "/_space/apps/model-watch", service: null }, BASE, "zh", true)).toEqual({ address: `${BASE}/_space/apps/model-watch` });
    expect(windowAddress({ url: "http://127.0.0.1:9083/?lang={lang}", service: { port: 9083 } }, BASE, "zh", true)).toEqual({ address: "http://127.0.0.1:9083/?lang=zh" });
  });
  test("this computer's Space but no local route: the address the Space gives", () => {
    expect(windowAddress({ url: "https://a.example.com/" }, BASE, "zh", true)).toEqual({ address: "https://a.example.com/" });
    expect(windowAddress({ url: "https://a.example.com/", service: null }, BASE, "zh", true)).toEqual({ address: "https://a.example.com/" });
  });
  test("a remote Space: always the address it gives (its loopback is not this computer's)", () => {
    expect(windowAddress(usage, "https://space.example.com", "zh", false)).toEqual({ address: `https://usage.dailie.ai/?lang=zh&accent=${CLIENT_ACCENT}` });
    expect(windowAddress({ url: "/_space/apps/x" }, "https://space.example.com", "zh", false)).toEqual({ address: "https://space.example.com/_space/apps/x" });
  });
  test("malformed data never yields a local address", () => {
    for (const port of [0, -1, 70000, 1.5, "8880", null, undefined, Number.NaN]) expect(windowAddress({ url: usage.url, service: { port } }, BASE, "zh", true)?.public).toBeUndefined();
    expect(windowAddress({ url: "javascript:alert(1)", service: { port: 8880 } }, BASE, "zh", true)).toBeNull();
    expect(windowAddress({ url: "", service: { port: 8880 } }, BASE, "zh", true)).toBeNull();
    expect(windowAddress({ url: "https://u:p@a.example.com/", service: { port: 8880 } }, BASE, "zh", true)).toBeNull();
  });
  test("loopback hosts", () => {
    expect(["127.0.0.1", "localhost", "[::1]", "127.1.2.3"].every(isLoopbackHost)).toBe(true);
    expect(["192.168.1.2", "example.com", "gw-1.localhost"].some(isLoopbackHost)).toBe(false);
  });
});
