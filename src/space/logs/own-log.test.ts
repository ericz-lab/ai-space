import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnLogs } from "./logs.ts";
import { ownLogTemplate } from "./own-log.ts";

const windows = process.platform === "win32";

/** Runs `code` with its output appended to `log` as the service manager does it: by cmd.exe's `>>`, or a file open for appending. */
async function serve(dir: string, log: string, code: string): Promise<void> {
  const file = join(dir, "server.ts");
  await Bun.write(file, `import { rotateOwnLog } from ${JSON.stringify(join(import.meta.dir, "own-log.ts"))};\nconst log = ${JSON.stringify(log)};\n${code}`);
  const launcher = join(dir, "launcher.cmd");
  if (windows) await Bun.write(launcher, `@echo off\r\n"${process.execPath}" "${file}" >> "${log}" 2>&1\r\n`);
  const argv = windows ? ["cmd.exe", "/d", "/c", launcher] : ["sh", "-c", 'exec "$0" "$1" >> "$2" 2>&1', process.execPath, file, log];
  const p = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });
  const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  expect({ out, err, exit }).toEqual({ out: "", err: "", exit: 0 });
}
const linesOf = async (file: string) => (await Bun.file(file).text()).split(/\r?\n/).filter(Boolean);

test("over its cap the log the process prints to is kept once and started over, with every line in one of the two", async () => {
  const dir = await mkdtemp(join(tmpdir(), "own-log-"));
  try {
    const log = join(dir, "it's space.log");
    await Bun.write(log, "from before\n");
    await serve(dir, log, `
      for (let i = 0; i < 50; i++) (i % 2 ? console.error : console.log)("old " + i);
      const did = [rotateOwnLog(log, 1_000_000), rotateOwnLog(log, 100)];
      console.error("new " + did);
      console.log("new too");
      process.stdout.write("new three\\n");
    `);
    expect(await linesOf(`${log}.1`)).toEqual(["from before", ...Array.from({ length: 50 }, (_, i) => `old ${i}`)]);
    expect(await linesOf(log)).toEqual(["new false,true", "new too", "new three"]);

    // Read as before: across the two when the new one is short, from the new one alone when it is not.
    const read = async (lines: number) => {
      const p = spawnLogs(ownLogTemplate(log), { app: "space", lines, follow: false });
      const got: string[] = [];
      for await (const l of p.lines) got.push(l.trimEnd());
      return got;
    };
    expect(await read(5)).toEqual(["old 48", "old 49", "new false,true", "new too", "new three"]);
    expect(await read(2)).toEqual(["new too", "new three"]);
    await rm(`${log}.1`);
    expect(await read(5)).toEqual(["new false,true", "new too", "new three"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a file the process does not print to is left alone, there or not", async () => {
  const dir = await mkdtemp(join(tmpdir(), "own-log-"));
  try {
    const [log, other] = [join(dir, "space.log"), join(dir, "other.log")];
    await Bun.write(other, "x".repeat(500));
    await serve(dir, log, `console.log([rotateOwnLog(${JSON.stringify(other)}, 100), rotateOwnLog(${JSON.stringify(join(dir, "none"))}, 100)].join());`);
    expect(await linesOf(log)).toEqual(["false,false"]);
    expect(await Bun.file(`${other}.1`).exists()).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test.skipIf(windows)("a reader that follows the log gets the new lines and leaves no tail behind", async () => {
  const dir = await mkdtemp(join(tmpdir(), "own-log-"));
  try {
    const log = join(dir, "space.log");
    await Bun.write(`${log}.1`, "a\nb\n");
    await Bun.write(log, "c\n");
    const p = spawnLogs(ownLogTemplate(log), { app: "space", lines: 2, follow: true });
    const got: string[] = [];
    for await (const l of p.lines) {
      got.push(l);
      if (got.length === 2) await Bun.$`echo d >> ${log}`;
      if (got.length === 3) break;
    }
    expect(got).toEqual(["b", "c", "d"]);
    p.kill();
    await p.exited;
    expect(await Bun.$`ps -axo command=`.text()).not.toContain(log);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
