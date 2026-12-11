import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { opener } from "./open.ts";
import { runCli } from "./testing.ts";
import { EXIT } from "./types.ts";

/** `space open` as a command. */

let root = "";

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "space-cli-open-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function env(): Promise<Record<string, string>> {
  const dir = await mkdtemp(join(root, "m-"));
  await mkdir(join(dir, "units"));
  return { SPACE_HOME: join(dir, "ws"), SPACE_SERVICE_UNITS: join(dir, "units") };
}

describe("space open", () => {
  test("--print gives the panel's address and opens nothing", async () => {
    const r = await runCli(["open", "--print"], () => {}, { env: { ...(await env()), SPACE_PORT: "18700" } });
    expect(r.code).toBe(EXIT.ok);
    expect(r.out).toEqual(["http://127.0.0.1:18700/"]);
  });

  test("a browser only where this session has a screen", () => {
    expect(opener({}, "darwin")).toEqual(["open"]);
    expect(opener({ SSH_CONNECTION: "192.0.2.2 1 192.0.2.1 22" }, "darwin")).toBeUndefined();
    expect(opener({ DISPLAY: ":0" }, "linux", () => "/usr/bin/xdg-open")).toEqual(["xdg-open"]);
    expect(opener({ DISPLAY: ":0" }, "linux", () => null)).toBeUndefined();
    expect(opener({}, "linux", () => "/usr/bin/xdg-open")).toBeUndefined();
  });
});
