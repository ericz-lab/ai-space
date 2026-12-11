import { afterAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executableAgrees, expandHome, renameToAbsent, replaceFileSync, settleWorkingDirectory, syncDirectory } from "./host-fs.ts";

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
