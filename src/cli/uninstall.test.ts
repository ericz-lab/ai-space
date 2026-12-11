import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SERVER_LABEL, SERVER_UNIT } from "../space/services/server.ts";
import { runCli } from "./testing.ts";
import { EXIT } from "./types.ts";

/** `space uninstall` as a command, on a temporary workspace and unit directory: nothing real is removed. */

let root = "";
const unitFile = process.platform === "darwin" ? `${SERVER_LABEL}.plist` : process.platform === "win32" ? "ai-space.xml" : SERVER_UNIT;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "space-cli-uninstall-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function env(): Promise<Record<string, string>> {
  const dir = await mkdtemp(join(root, "m-"));
  await mkdir(join(dir, "units"));
  return { SPACE_HOME: join(dir, "ws"), SPACE_SERVICE_UNITS: join(dir, "units") };
}

describe("space uninstall", () => {
  test("--dry-run lists what would go and what stays, and removes nothing", async () => {
    const e = await env();
    await Bun.write(join(e.SPACE_SERVICE_UNITS!, unitFile), "unit");
    await mkdir(e.SPACE_HOME!);
    const r = await runCli(["uninstall", "--dry-run"], () => {}, { env: e });
    expect(r.code).toBe(EXIT.ok);
    const text = r.out.join("\n");
    expect(text).toContain("stop ai-space and remove");
    expect(text).toContain("a checkout, not a release");
    expect(text).toContain("--workspace deletes it too");
    expect(await Bun.file(join(e.SPACE_SERVICE_UNITS!, unitFile)).exists()).toBe(true);
  });

  test("without a terminal it needs --yes", async () => {
    const e = await env();
    await Bun.write(join(e.SPACE_SERVICE_UNITS!, unitFile), "unit");
    const r = await runCli(["uninstall"], () => {}, { env: e });
    expect(r.code).toBe(EXIT.usage);
    expect(r.err[0]).toContain("pass --yes");
    expect(await Bun.file(join(e.SPACE_SERVICE_UNITS!, unitFile)).exists()).toBe(true);
  });

  test("at a terminal, anything but yes removes nothing", async () => {
    const e = await env();
    await Bun.write(join(e.SPACE_SERVICE_UNITS!, unitFile), "unit");
    const r = await runCli(["uninstall"], () => {}, { env: e, isTTY: true, prompt: async () => "n" });
    expect(r.code).toBe(EXIT.failed);
    expect(r.err.at(-1)).toBe("nothing removed");
    expect(await Bun.file(join(e.SPACE_SERVICE_UNITS!, unitFile)).exists()).toBe(true);
  });
});
