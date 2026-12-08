import { expect } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Test helper: a generated file that another program reads (a systemd unit, a LaunchAgent, a
 * manifest) compared whole with its golden copy, `__golden__/<name>` beside the test. The golden
 * copy is the file itself, so a reviewer reads exactly what the machine gets. After a deliberate
 * change, write the copies again and read the diff:
 *
 *     SPACE_TEST_UPDATE_GOLDEN=1 bun test <test file>
 */
export function expectGolden(testDir: string, name: string, actual: string): void {
  const file = join(testDir, "__golden__", name);
  if (process.env.SPACE_TEST_UPDATE_GOLDEN === "1") {
    mkdirSync(join(testDir, "__golden__"), { recursive: true });
    writeFileSync(file, actual);
    return;
  }
  if (!existsSync(file)) throw new Error(`no golden file ${file}; write it with SPACE_TEST_UPDATE_GOLDEN=1`);
  expect(actual).toBe(readFileSync(file, "utf8"));
}
