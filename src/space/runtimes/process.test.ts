import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTemp, WINDOWS } from "../testing.ts";
import { spawnCollect } from "./process.ts";

const posixOnly = test.skipIf(WINDOWS);

posixOnly("a child that does not read its stdin still gives its own exit code and stderr", async () => {
  const r = await spawnCollect(["sh", "-c", "echo no >&2; exit 3"], { stdin: "x".repeat(1 << 20) });
  expect(r.code).toBe(3);
  expect(r.stderr).toBe("no\n");
});

// The broken pipe showed as an unhandled rejection, which the test runner could swallow: a child Bun
// process without an `unhandledRejection` listener dies of it instead.
posixOnly("writing stdin to a child that exits without reading it leaves no unhandled rejection", async () => {
  const dir = await mkdtemp(join(tmpdir(), "spawn-epipe-"));
  try {
    const script = join(dir, "epipe.ts");
    await Bun.write(
      script,
      `import { spawnCollect } from ${JSON.stringify(join(import.meta.dir, "process.ts"))};
const input = new Uint8Array(2 * 1024 * 1024);
for (let round = 0; round < 50; round++) {
  const results = await Promise.all(Array.from({ length: 8 }, () => spawnCollect(["sh", "-c", "exit 1"], { stdin: input })));
  if (results.some((r) => r.code !== 1)) throw new Error("wrong exit code");
}
console.log("done");
`,
    );
    const child = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ code, out: out.trim(), err }).toEqual({ code: 0, out: "done", err: "" });
  } finally {
    await removeTemp(dir);
  }
}, 30_000);
