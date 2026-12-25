import { afterEach, expect, test } from "bun:test";
import { readRun } from "./live.ts";

const real = globalThis.fetch;
afterEach(() => void (globalThis.fetch = real));
const answering = (r: () => Response) => void (globalThis.fetch = Object.assign(async () => r(), { preconnect: real.preconnect }));

test("a run is over when its Space has none of the id, not when that Space cannot say", async () => {
  answering(() => Response.json({ ok: true, run: { id: "r", status: "running" } }));
  expect(await readRun("/api/peers/box/agents/a/b", "r")).toMatchObject({ status: "running" });
  answering(() => Response.json({ ok: false, error: "unknown run" }, { status: 404 }));
  expect(await readRun("/b", "r")).toBeNull();
  answering(() => Response.json({ ok: false, error: "box did not answer" }, { status: 502 }));
  expect(readRun("/b", "r")).rejects.toThrow("box did not answer");
  answering(() => new Response("<html>", { status: 503 }));
  expect(readRun("/b", "r")).rejects.toThrow("HTTP 503");
});
