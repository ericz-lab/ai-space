import { afterEach, describe, expect, test } from "bun:test";
import { loadPeer, peerApi } from "./api.ts";

describe("peerApi", () => {
  test("this Space's route, or the same route through a peer", () => {
    expect(peerApi(undefined, "/tasks")).toBe("/api/tasks");
    expect(peerApi(null, "/tasks")).toBe("/api/tasks");
    expect(peerApi("", "/tasks")).toBe("/api/tasks");
    expect(peerApi("hub", "/tasks")).toBe("/api/peers/hub/tasks");
    expect(peerApi("hub")).toBe("/api/peers/hub");
    expect(peerApi(undefined)).toBe("/api");
  });

  test("the peer's name is escaped as one path segment", () => {
    expect(peerApi("a b/c?d", "/desktop")).toBe("/api/peers/a%20b%2Fc%3Fd/desktop");
  });
});

describe("loadPeer", () => {
  const real = globalThis.fetch;
  let asked: string[] = [];
  const answer = (body: string, status = 200, type = "application/json") => {
    asked = [];
    globalThis.fetch = (async (url: string) => {
      asked.push(url);
      return new Response(body, { status, headers: { "content-type": type } });
    }) as unknown as typeof fetch;
  };
  afterEach(() => {
    globalThis.fetch = real;
  });
  const pick = (d: Record<string, unknown>) => ({ tasks: (d.tasks ?? []) as string[] });

  test("reads the route through the peer and hands the body to pick", async () => {
    answer(JSON.stringify({ ok: true, tasks: ["a"] }));
    expect(await loadPeer("lab 1", "/tasks", pick)).toEqual({ peer: "lab 1", tasks: ["a"] });
    expect(asked).toEqual(["/api/peers/lab%201/tasks"]);
    answer(JSON.stringify({ ok: true }));
    expect(await loadPeer("lab", "/tasks", pick)).toEqual({ peer: "lab", tasks: [] });
  });

  test("a core without the route is old: its 404, or its page where JSON was asked", async () => {
    answer(JSON.stringify({ ok: false, error: "not found" }), 404);
    expect(await loadPeer("lab", "/tasks", pick)).toEqual({ peer: "lab", old: true });
    answer("Not Found", 404, "text/plain");
    expect(await loadPeer("lab", "/tasks", pick)).toEqual({ peer: "lab", old: true });
    answer("<!doctype html><title>panel</title>", 200, "text/html");
    expect(await loadPeer("lab", "/tasks", pick)).toEqual({ peer: "lab", old: true });
  });

  test("the hub's own unknown peer, a refusal and a network failure are errors", async () => {
    answer(JSON.stringify({ ok: false, error: "unknown peer: lab" }), 404);
    expect(await loadPeer("lab", "/tasks", pick)).toEqual({ peer: "lab", error: "unknown peer: lab" });
    answer(JSON.stringify({ ok: false }), 502);
    expect(await loadPeer("lab", "/tasks", pick)).toEqual({ peer: "lab", error: "HTTP 502" });
    globalThis.fetch = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    expect(await loadPeer("lab", "/tasks", pick)).toEqual({ peer: "lab", error: "offline" });
  });
});
