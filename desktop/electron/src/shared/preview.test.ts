import { describe, expect, test } from "bun:test";
import { consoleLog, elementShot, evict, inFrame, isLocalSpace, PickGate, previewAddress, previewLayout, previewMode, previewRequest, refusedLog, requestLog, spacePorts } from "./preview.ts";

const remote = { url: "https://space.example.com", ports: [8700] };
const local = { url: "http://127.0.0.1:8700", ports: [8700, 8701] };

describe("addresses", () => {
  test("the Space's ports on loopback: its own address's and those it names", () => {
    expect(spacePorts(local).sort()).toEqual([8700, 8701]);
    expect(spacePorts({ url: "http://localhost:9000", ports: [] })).toEqual([9000]);
    expect(spacePorts(remote)).toEqual([8700]);
    expect(spacePorts({ url: "x", ports: [0, 70000, 3000] })).toEqual([3000]);
  });

  test("a Space on loopback is on this computer", () => {
    expect(isLocalSpace("http://127.0.0.1:8700")).toBe(true);
    expect(isLocalSpace("http://[::1]:8700")).toBe(true);
    expect(isLocalSpace("https://space.example.com")).toBe(false);
    expect(isLocalSpace("not a url")).toBe(false);
  });

  test("the browser tab's rules hold", () => {
    expect(previewAddress("file:///etc/passwd", { space: local, typed: true })).toEqual({ ok: false, reason: "scheme" });
    expect(previewAddress("javascript:alert(1)", { space: local, typed: true })).toEqual({ ok: false, reason: "scheme" });
    expect(previewAddress("http://user:pw@example.com", { space: local, typed: true })).toEqual({ ok: false, reason: "credentials" });
    expect(previewAddress("localhost:8700", { space: local, typed: true })).toEqual({ ok: false, reason: "space-port" });
    expect(previewAddress("http://[::1]:8701/x", { space: local, typed: true })).toEqual({ ok: false, reason: "space-port" });
    expect(previewAddress("", { space: local, typed: true })).toEqual({ ok: false, reason: "empty" });
  });

  test("never the Space's own origin", () => {
    expect(previewAddress("https://space.example.com/?page=settings", { space: remote, typed: true })).toEqual({ ok: false, reason: "space" });
    expect(previewAddress("https://other.example.com/", { space: remote, typed: false })).toMatchObject({ ok: true, loopback: false });
  });

  test("loopback: with a Space on this computer, or typed here", () => {
    expect(previewAddress("localhost:5173", { space: local, typed: false })).toMatchObject({ ok: true, url: "http://localhost:5173/", loopback: true });
    expect(previewAddress("http://127.0.0.1:5173/", { space: remote, typed: false })).toEqual({ ok: false, reason: "loopback" });
    expect(previewAddress("http://127.0.0.1:5173/", { space: remote, typed: true })).toMatchObject({ ok: true, loopback: true });
  });

  test("requests: http(s) and ws only, not the Space, loopback by the same rule", () => {
    const o = { space: remote, loopbackOk: false };
    expect(previewRequest("https://cdn.example.com/a.js", o)).toBeNull();
    expect(previewRequest("wss://example.com/hmr", o)).toBeNull();
    expect(previewRequest("data:text/plain,hi", o)).toBeNull();
    expect(previewRequest("file:///etc/hosts", o)).toBe("scheme");
    expect(previewRequest("chrome://settings", o)).toBe("scheme");
    expect(previewRequest("ftp://example.com/x", o)).toBe("scheme");
    expect(previewRequest("https://space.example.com/api/space", o)).toBe("space");
    expect(previewRequest("http://127.0.0.1:5173/", o)).toBe("loopback");
    expect(previewRequest("ws://localhost:5173/", o)).toBe("loopback");
    expect(previewRequest("http://127.0.0.1:5173/", { space: remote, loopbackOk: true })).toBeNull();
    expect(previewRequest("http://127.0.0.1:8700/api/space", { space: remote, loopbackOk: true })).toBe("space");
    expect(previewRequest("http://localhost:8701/", { space: local, loopbackOk: false })).toBe("space");
    expect(previewRequest("ws://[::1]:8700/api/terminal/ws", { space: local, loopbackOk: true })).toBe("space");
    expect(previewRequest("http://localhost:5173/", { space: local, loopbackOk: false })).toBeNull();
  });
});

describe("on the window", () => {
  const rect = { x: 10, y: 20, width: 300, height: 400 };
  const base = { place: { rect, covered: false, width: null }, shell: "clear" as const, selected: true, appInFront: false, windowShown: true, failed: false };

  test("shown only when every gate is open", () => {
    expect(previewMode(base)).toBe("show");
    expect(previewMode({ ...base, place: null })).toBe("hide");
    expect(previewMode({ ...base, place: { ...base.place, rect: null } })).toBe("hide");
    expect(previewMode({ ...base, selected: false })).toBe("hide");
    expect(previewMode({ ...base, appInFront: true })).toBe("hide");
    expect(previewMode({ ...base, windowShown: false })).toBe("hide");
    expect(previewMode({ ...base, failed: true })).toBe("hide");
    expect(previewMode({ ...base, shell: "hidden" })).toBe("hide");
  });

  test("a dialog of the panel or a card of the window over it: a picture instead", () => {
    expect(previewMode({ ...base, place: { ...base.place, covered: true } })).toBe("freeze");
    expect(previewMode({ ...base, shell: "covered" })).toBe("freeze");
    // Hidden wins over covered: nothing to draw a picture into.
    expect(previewMode({ ...base, shell: "covered", appInFront: true })).toBe("hide");
  });

  test("bounds at the window's zoom, inside its content", () => {
    expect(previewLayout(rect, null, 1, { width: 1000, height: 800 })).toEqual({ bounds: { x: 10, y: 20, width: 300, height: 400 }, emulation: null });
    expect(previewLayout(rect, null, 1.25, { width: 1000, height: 800 })?.bounds).toEqual({ x: 13, y: 25, width: 375, height: 500 });
    expect(previewLayout({ x: 900, y: 700, width: 300, height: 300 }, null, 1, { width: 1000, height: 800 })?.bounds).toEqual({ x: 900, y: 700, width: 100, height: 100 });
    expect(previewLayout({ x: 1200, y: 0, width: 10, height: 10 }, null, 1, { width: 1000, height: 800 })).toBeNull();
  });

  test("a phone's width emulated, scaled into a narrower place", () => {
    const fits = previewLayout({ x: 0, y: 0, width: 375, height: 600 }, 375, 1, { width: 1000, height: 800 });
    expect(fits?.emulation).toEqual({ width: 375, height: 600, scale: 1 });
    const narrow = previewLayout({ x: 0, y: 0, width: 300, height: 600 }, 375, 1, { width: 1000, height: 800 });
    expect(narrow?.emulation).toEqual({ width: 375, height: 750, scale: 0.8 });
    const zoomed = previewLayout({ x: 0, y: 0, width: 375, height: 600 }, 375, 1.25, { width: 1000, height: 800 });
    expect(zoomed?.emulation?.width).toBe(375);
    expect(zoomed?.emulation?.scale).toBeCloseTo(1.25);
  });

  test("the panel's place in the window: offset by its frame and cut to it", () => {
    const frame = { x: 0, y: 44, width: 1000, height: 700 };
    expect(inFrame({ x: 600, y: 100, width: 400, height: 500 }, frame)).toEqual({ x: 600, y: 144, width: 400, height: 500 });
    expect(inFrame({ x: 800, y: 600, width: 400, height: 400 }, frame)).toEqual({ x: 800, y: 644, width: 200, height: 100 });
    expect(inFrame({ x: 0, y: -900, width: 100, height: 100 }, frame)).toBeNull();
  });

  test("at most three views: the one shown longest ago goes, never the one in front", () => {
    const m = new Map([
      ["a", 1],
      ["b", 2],
      ["c", 3],
      ["d", 4],
    ]);
    expect(evict(m, "d")).toEqual(["a"]);
    expect(evict(m, "a")).toEqual(["b"]);
    expect(evict(new Map([["a", 1]]), null)).toEqual([]);
  });
});

describe("picking", () => {
  test("one answer per press, only for that press", () => {
    const g = new PickGate();
    expect(g.take(1)).toBe(false);
    const a = g.press();
    expect(g.picking).toBe(true);
    const b = g.press();
    expect(g.take(a)).toBe(false);
    expect(g.take(b)).toBe(true);
    expect(g.take(b)).toBe(false);
    expect(g.picking).toBe(false);
    const c = g.press();
    expect(g.cancel()).toBe(true);
    expect(g.take(c)).toBe(false);
    expect(g.cancel()).toBe(false);
  });

  test("an element's capture: its box at the view's scale, cut to the view", () => {
    expect(elementShot({ x: 10, y: 20, w: 100, h: 40 }, 1, { width: 400, height: 300 })).toEqual({ x: 10, y: 20, width: 100, height: 40 });
    expect(elementShot({ x: 10, y: 20, w: 100, h: 40 }, 0.8, { width: 400, height: 300 })).toEqual({ x: 8, y: 16, width: 80, height: 32 });
    expect(elementShot({ x: 350, y: 280, w: 100, h: 40 }, 1, { width: 400, height: 300 })).toEqual({ x: 350, y: 280, width: 50, height: 20 });
    expect(elementShot({ x: 500, y: 0, w: 10, h: 10 }, 1, { width: 400, height: 300 })).toBeNull();
  });
});

describe("the console", () => {
  test("errors and warnings only, cleaned", () => {
    expect(consoleLog({ level: "info", message: "hi" }, 1)).toBeNull();
    expect(consoleLog({ level: "debug", message: "hi" }, 1)).toBeNull();
    expect(consoleLog({ level: "error", message: "Uncaught TypeError: x is undefined", sourceId: "http://localhost:5173/src/main.ts?t=1&token=abc", lineNumber: 12 }, 5)).toEqual({ kind: "error", text: "Uncaught TypeError: x is undefined", source: "http://localhost:5173/src/main.ts?t=1&token=redacted:12", at: 5 });
    expect(consoleLog({ level: "warning", message: "password=hunter2 is weak" }, 1)?.text).toBe("password=[redacted] is weak");
    expect(consoleLog({ level: "error", message: "x".repeat(2000) }, 1)?.text.length).toBe(500);
  });

  test("failed requests: network errors and 4xx/5xx, not aborted or our own refusals", () => {
    expect(requestLog({ url: "http://localhost:5173/api/x?key=s3cr3t", method: "GET", statusCode: 404 }, 1)).toEqual({ kind: "request", text: "http://localhost:5173/api/x?key=redacted", source: "", status: 404, method: "GET", at: 1 });
    expect(requestLog({ url: "http://localhost:5173/", method: "GET", statusCode: 200 }, 1)).toBeNull();
    expect(requestLog({ url: "http://localhost:5174/", method: "POST", error: "net::ERR_CONNECTION_REFUSED" }, 1)?.text).toBe("ERR_CONNECTION_REFUSED http://localhost:5174/");
    expect(requestLog({ url: "http://a/", method: "GET", error: "net::ERR_ABORTED" }, 1)).toBeNull();
    expect(requestLog({ url: "http://a/", method: "GET", error: "net::ERR_BLOCKED_BY_CLIENT" }, 1)).toBeNull();
    expect(refusedLog("file:///etc/passwd?x=1", "scheme", 1)?.text).toBe("refused by the preview: only http(s) pages are shown: file:///etc/passwd");
  });
});
