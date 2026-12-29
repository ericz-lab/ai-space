import { afterAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executableAgrees, expandHome, renameDirectory, renameToAbsent, replaceFileSync, settleWorkingDirectory, syncDirectory, writeFileAtomic, writeFileAtomicSync } from "./host-fs.ts";
import { WINDOWS } from "./testing.ts";

const dirs: string[] = [];
const tmp = async () => {
  const d = await mkdtemp(join(tmpdir(), "space-host-fs-"));
  dirs.push(d);
  return d;
};
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

test("a staged directory moves to a destination that is absent, with its files", async () => {
  const root = await tmp();
  const stage = join(root, "stage");
  await Bun.write(join(stage, "space.yaml"), "app: demo\n");
  await Bun.write(join(stage, "dist", "index.js"), "1");
  await renameToAbsent(stage, join(root, "apps-demo"));
  expect((await readdir(join(root, "apps-demo"))).sort()).toEqual(["dist", "space.yaml"]);
  expect((await readdir(root)).sort()).toEqual(["apps-demo"]);
  await syncDirectory(root); // durable where the host can say so; never an error
});

test("a directory in use on Windows is moved once it is free; any other error, and any elsewhere, is the caller's at once", async () => {
  const failing = (code: string, times: number) => {
    let calls = 0;
    const rename = async () => {
      if (++calls <= times) throw Object.assign(new Error(code), { code });
    };
    return { rename, calls: () => calls };
  };
  for (const code of ["EPERM", "EACCES", "EBUSY"]) {
    const f = failing(code, 3);
    await renameDirectory("a", "b", { platform: "win32", rename: f.rename });
    expect(f.calls()).toBe(4);
  }
  const stuck = failing("EPERM", Infinity);
  await expect(renameDirectory("a", "b", { platform: "win32", waitMs: 20, rename: stuck.rename })).rejects.toThrow("EPERM");
  expect(stuck.calls()).toBeGreaterThan(1);
  for (const [platform, code] of [["win32", "ENOENT"], ["linux", "EPERM"]] as const) {
    const f = failing(code, 1);
    await expect(renameDirectory("a", "b", { platform, rename: f.rename })).rejects.toThrow(code);
    expect(f.calls()).toBe(1);
  }
});

test("a destination that exists is never replaced, empty or not, and the stage is kept", async () => {
  const root = await tmp();
  for (const name of ["empty", "full"]) {
    const stage = join(root, `stage-${name}`);
    const destination = join(root, name);
    await Bun.write(join(stage, "new.txt"), "new");
    await mkdir(destination);
    if (name === "full") await Bun.write(join(destination, "theirs.txt"), "theirs");
    await expect(renameToAbsent(stage, destination)).rejects.toThrow();
    expect(await readdir(destination)).toEqual(name === "full" ? ["theirs.txt"] : []);
    expect(await readdir(stage)).toEqual(["new.txt"]);
  }
});

test("the executable flag is checked against the mode only where the host keeps one", () => {
  const windows = process.platform === "win32";
  expect(executableAgrees(0o755, true)).toBe(true);
  expect(executableAgrees(0o644, false)).toBe(true);
  expect(executableAgrees(0o644, true)).toBe(windows);
  expect(executableAgrees(0o755, false)).toBe(windows);
});

test("a working directory reached through a link becomes the real one on Windows, and is left alone elsewhere", () => {
  const link = String.raw`C:\p\current`;
  const release = String.raw`C:\p\releases\1.0.0`;
  const moved: string[] = [];
  const cwd = (dir: string) => ({ get: () => dir, set: (to: string) => void moved.push(to) });
  const real = (p: string) => (p === link ? release : p);
  settleWorkingDirectory("win32", cwd(link), real);
  expect(moved).toEqual([release]);
  // Already the real one; another system; a directory that cannot be resolved: nothing moves.
  settleWorkingDirectory("win32", cwd(release), real);
  settleWorkingDirectory("linux", cwd(link), real);
  settleWorkingDirectory("win32", cwd(link), () => {
    throw new Error("ENOENT");
  });
  expect(moved).toEqual([release]);
});

const refusal = (code: string) => Object.assign(new Error(code), { code });

test("replaceFileSync on Windows tries again while another handle holds a file, and only then", () => {
  let calls = 0;
  const busyTwice = () => { if (++calls <= 2) throw refusal("EPERM"); };
  replaceFileSync("a", "b", { platform: "win32", rename: busyTwice });
  expect(calls).toBe(3);

  // An error that waiting cannot cure is thrown at once.
  calls = 0;
  expect(() => replaceFileSync("a", "b", { platform: "win32", rename: () => { calls++; throw refusal("ENOENT"); } })).toThrow("ENOENT");
  expect(calls).toBe(1);

  // A handle that never closes: the refusal is reported once the wait is over.
  expect(() => replaceFileSync("a", "b", { platform: "win32", waitMs: 20, rename: () => { throw refusal("EBUSY"); } })).toThrow("EBUSY");

  // POSIX replaces whatever is open, so a refusal there is real.
  calls = 0;
  expect(() => replaceFileSync("a", "b", { platform: "linux", rename: () => { calls++; throw refusal("EPERM"); } })).toThrow("EPERM");
  expect(calls).toBe(1);
});

test("replaceFileSync puts the new file in place of the old one", async () => {
  const dir = await tmp();
  await Bun.write(join(dir, "new"), "new");
  await Bun.write(join(dir, "old"), "old");
  replaceFileSync(join(dir, "new"), join(dir, "old"));
  expect(await Bun.file(join(dir, "old")).text()).toBe("new");
  expect(await readdir(dir)).toEqual(["old"]);
});

test("expandHome: ~, ~/ and ~\\ are the home directory; nothing else is", () => {
  expect(expandHome("~", "/home/u")).toBe("/home/u");
  expect(expandHome("~/apps", "/home/u")).toBe("/home/u/apps");
  // Only the Develop page's copy knew the Windows separator.
  expect(expandHome("~\\apps", "C:\\Users\\u")).toBe("C:\\Users\\u\\apps");
  // `space worktree` read `~bob` as `<home>bob`.
  expect(expandHome("~bob/x", "/home/u")).toBe("~bob/x");
  expect(expandHome("/abs/~/x", "/home/u")).toBe("/abs/~/x");
  expect(expandHome("rel", "/home/u")).toBe("rel");
  // The command's copies left the path alone without a HOME; the Server's always had one.
  expect(expandHome("~/apps", "")).toBe("~/apps");
});

test("writeFileAtomic replaces a file whole, text or bytes, and leaves no temporary file", async () => {
  const dir = await tmp();
  const file = join(dir, "runtimes.yaml");
  await writeFileAtomic(file, "one");
  await writeFileAtomic(file, "two");
  expect(await Bun.file(file).text()).toBe("two");
  await writeFileAtomic(join(dir, "obj"), new Uint8Array([0, 255, 1]));
  expect([...new Uint8Array(await Bun.file(join(dir, "obj")).arrayBuffer())]).toEqual([0, 255, 1]);
  writeFileAtomicSync(file, "three");
  expect(await Bun.file(file).text()).toBe("three");
  expect((await readdir(dir)).sort()).toEqual(["obj", "runtimes.yaml"]);
});

// The copies named their temporary file `<file>.<pid>.tmp`, or `<file>.tmp`: two writes of one
// file in one process could write into the same one, and the second rename found it gone.
test("writeFileAtomic: writes of one file at once in one process do not share a temporary file", async () => {
  const dir = await tmp();
  const file = join(dir, "memory.md");
  await Promise.all(Array.from({ length: 20 }, (_, i) => writeFileAtomic(file, `v${i}`)));
  expect(await Bun.file(file).text()).toMatch(/^v\d+$/);
  expect(await readdir(dir)).toEqual(["memory.md"]);
});

test.skipIf(WINDOWS)("writeFileAtomic gives the mode exactly, whatever the replaced file had", async () => {
  const dir = await tmp();
  const env = join(dir, ".env");
  await writeFile(env, "OLD=1\n", { mode: 0o644 });
  await writeFileAtomic(env, "SECRET=1\n", { mode: 0o600 });
  expect((await stat(env)).mode & 0o777).toBe(0o600);
  const old = process.umask(0o077);
  try {
    // The umask makes 0o640 into 0o600 on creation; the file gets the mode asked for.
    writeFileAtomicSync(env, "SECRET=2\n", { mode: 0o640 });
  } finally {
    process.umask(old);
  }
  expect((await stat(env)).mode & 0o777).toBe(0o640);
  expect(await Bun.file(env).text()).toBe("SECRET=2\n");
});

test("writeFileAtomic removes its temporary file when the rename fails", async () => {
  const dir = await tmp();
  await mkdir(join(dir, "taken"), { recursive: true });
  await Bun.write(join(dir, "taken", "x"), "x");
  await expect(writeFileAtomic(join(dir, "taken"), "data")).rejects.toThrow();
  expect(() => writeFileAtomicSync(join(dir, "taken"), "data")).toThrow();
  expect(await readdir(dir)).toEqual(["taken"]);
});
