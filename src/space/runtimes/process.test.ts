import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTemp, WINDOWS } from "../testing.ts";
import { sendInput, spawnCollect } from "./process.ts";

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

posixOnly("a background child holding the pipes does not keep the call after the command ended", async () => {
  const started = Date.now();
  const r = await spawnCollect(["sh", "-c", "sleep 30 & echo $!; echo warn >&2; exit 4"]);
  process.kill(Number(r.stdout));
  expect(Date.now() - started).toBeLessThan(10_000);
  expect({ ...r, stdout: "" }).toEqual({ code: 4, stdout: "", stderr: "warn\n", timedOut: false, aborted: false });
});

posixOnly("onLine gets the last partial line when a background child holds the pipe", async () => {
  const lines: string[] = [];
  const r = await spawnCollect(["sh", "-c", "sleep 30 & printf '%s\\n\\nlast' $!"], { onLine: (line) => lines.push(line) });
  process.kill(Number(lines[0]));
  expect(lines[1]).toBe("last");
  expect(r.stdout).toBe(lines.join("\n"));
});

posixOnly("a timeout still returns the output that came before it", async () => {
  const r = await spawnCollect(["sh", "-c", "echo first; sleep 30"], { timeoutMs: 300 });
  expect(r).toEqual({ code: null, stdout: "first\n", stderr: "", timedOut: true, aborted: false });
});

posixOnly("output larger than a pipe's buffer arrives whole", async () => {
  const r = await spawnCollect(["sh", "-c", "head -c 5000000 /dev/zero | tr '\\0' x"]);
  expect(r.stdout.length).toBe(5_000_000);
});

test("input to a process that is gone is dropped, whether the write fails at once or later", async () => {
  const gone = () => {
    throw Object.assign(new Error("EPIPE: broken pipe, write"), { code: "EPIPE" });
  };
  expect(() => sendInput({ write: gone, end: gone }, "hi")).not.toThrow();
  let ended = 0;
  sendInput({ write: () => Promise.reject(new Error("EPIPE")) as never, end: () => ++ended }, "hi");
  await Bun.sleep(0); // an unhandled rejection would fail the test here
  sendInput({ write: gone, end: () => ++ended }, "hi");
  expect(ended).toBe(2);
});
