import { describe, expect, test } from "bun:test";
import { peerApi } from "./api.ts";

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
