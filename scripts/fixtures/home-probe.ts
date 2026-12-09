// Run by scripts/test-home.test.ts as `bun test ./scripts/fixtures/home-probe.ts`: prints what a test
// file sees of its home, so the guard (scripts/test-home.ts) can be checked from the outside. Its name
// keeps it out of the suite's own discovery.
import { Database } from "bun:sqlite";
import { test } from "bun:test";
import { homedir, tmpdir } from "node:os";

test("the home a test sees", () => {
  const child = Bun.spawnSync(["/bin/sh", "-c", 'printf "%s|%s|%s" "$HOME" "$XDG_CONFIG_HOME" "$SPACE_HOME"']).stdout.toString();
  const [childHome, childXdg, childSpace] = child.split("|");
  const db = new Database(":memory:");
  const sync = (db.query("PRAGMA synchronous").get() as { synchronous: number }).synchronous;
  db.close();
  console.log(`PROBE ${JSON.stringify({ homedir: homedir(), tmp: tmpdir(), env: process.env.HOME, xdg: process.env.XDG_CONFIG_HOME ?? "", space: process.env.SPACE_HOME ?? "", keep: process.env.SPACE_TEST_KEEP ?? "", childHome, childXdg, childSpace, sync })}`);
});
