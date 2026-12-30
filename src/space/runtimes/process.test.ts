import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTemp, WINDOWS } from "../testing.ts";
import { endProcess, sendInput, spawnCollect } from "./process.ts";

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

const runs = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 150 && !ok(); i++) await Bun.sleep(20);
  return ok();
};
/** A shell with a child, both past SIGTERM or not; its id and the child's. */
async function family(o: { parent: string; child: string }) {
  const proc = Bun.spawn(["/bin/sh", "-c", `${o.parent}\n/bin/sh -c '${o.child}; echo $$; while :; do sleep 0.1; done' &\nwhile :; do sleep 0.1; done`], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const { value } = await proc.stdout.getReader().read();
  return { proc, child: Number(new TextDecoder().decode(value).trim()) };
}
const DEAF = 'trap "" TERM';

posixOnly("a process that ignores SIGTERM is killed a little later, with its children", async () => {
  const { proc, child } = await family({ parent: DEAF, child: DEAF });
  endProcess(proc, { graceMs: 300 });
  await Bun.sleep(150);
  expect([runs(proc.pid), runs(child)]).toEqual([true, true]);
  expect(await until(() => proc.signalCode === "SIGKILL" && !runs(child))).toBe(true);
});

posixOnly("a process that ends by itself: a child that stays is killed when it was asked too, else left", async () => {
  const asked = await family({ parent: ":", child: DEAF });
  endProcess(asked.proc, { tree: true, graceMs: 300 });
  await asked.proc.exited;
  expect(runs(asked.child)).toBe(true);
  expect(await until(() => !runs(asked.child))).toBe(true);
  const left = await family({ parent: ":", child: ":" });
  try {
    endProcess(left.proc, { graceMs: 100 });
    await left.proc.exited;
    await Bun.sleep(300);
    expect(runs(left.child)).toBe(true);
  } finally {
    process.kill(left.child, "SIGKILL");
  }
});

posixOnly("the wait for a process that will not end does not hold up an exit", async () => {
  const code = `import { endProcess } from ${JSON.stringify(join(import.meta.dir, "process.ts"))};
const p = Bun.spawn(["/bin/sh", "-c", 'trap "" TERM; echo $$; exec sleep 2'], { stdout: "inherit" });
await Bun.sleep(200);
p.unref();
endProcess(p, { graceMs: 60_000 });`;
  const started = Date.now();
  const p = Bun.spawn([process.execPath, "-e", code], { stdout: "ignore", stderr: "pipe" });
  expect(await p.exited).toBe(0);
  expect(Date.now() - started).toBeLessThan(10_000);
});
