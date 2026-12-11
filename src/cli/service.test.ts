import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SERVER_LABEL, SERVER_UNIT } from "../space/services/server.ts";
import { runCli } from "./testing.ts";
import { EXIT } from "./types.ts";

/**
 * `space service` as a command (upgrade.test.ts, uninstall.test.ts and open.test.ts for the
 * others). The workspace and the unit directory are temporary, and nothing here starts, stops or
 * removes a real service: the verbs that would are covered with a fake runner in
 * src/space/services/server.test.ts.
 */

let root = "";
const unitFile = process.platform === "darwin" ? `${SERVER_LABEL}.plist` : process.platform === "win32" ? "ai-space.xml" : SERVER_UNIT;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "space-cli-service-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function env(): Promise<Record<string, string>> {
  const dir = await mkdtemp(join(root, "m-"));
  await mkdir(join(dir, "units"));
  return { SPACE_HOME: join(dir, "ws"), SPACE_SERVICE_UNITS: join(dir, "units") };
}

describe("space service", () => {
  test("workspace prints where the service runs", async () => {
    const e = await env();
    const r = await runCli(["service", "workspace"], () => {}, { env: e });
    expect(r.code).toBe(EXIT.ok);
    expect(r.out).toEqual([e.SPACE_HOME!]);
  });

  test("status of a machine without the unit", async () => {
    const e = await env();
    const r = await runCli(["service", "--json"], () => {}, { env: e });
    expect(r.code).toBe(EXIT.ok);
    expect(JSON.parse(r.out.join("\n"))).toMatchObject({ ok: true, kind: "server", installed: false, running: false, file: join(e.SPACE_SERVICE_UNITS!, unitFile), workspace: e.SPACE_HOME });
  });

  test("info --json: no unit, the workspace and its port, read only", async () => {
    const e = await env();
    await mkdir(e.SPACE_HOME!);
    await Bun.write(join(e.SPACE_HOME!, ".env"), "SPACE_PORT=8799\n");
    const r = await runCli(["service", "info", "--json"], () => {}, { env: e });
    expect(r.code).toBe(EXIT.ok);
    const i = JSON.parse(r.out.join("\n"));
    expect(i).toMatchObject({ ok: true, installed: false, workspace: e.SPACE_HOME, port: 8799, file: join(e.SPACE_SERVICE_UNITS!, unitFile) });
    expect(i.source).toBeUndefined();
    const text = await runCli(["service", "info"], () => {}, { env: e });
    expect(text.out.join("\n")).toContain("not installed");
  });

  test("restart without the unit says how to install it", async () => {
    const r = await runCli(["service", "restart"], () => {}, { env: await env() });
    expect(r.code).toBe(EXIT.failed);
    expect(r.err.join("\n")).toContain(process.platform === "win32" ? "space service install" : "bash deploy/install.sh");
  });
});
