import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { whichUsable } from "../host-tools.ts";
import type { HostProbe } from "./helper.ts";

/**
 * The desktop's host helper on macOS (docs/desktop.md#shape): `macos_helper.swift`, ScreenCaptureKit,
 * VideoToolbox and CGEvent in one Swift file. The Server archive ships source, not binaries, so the
 * helper is compiled with the Xcode Command Line Tools' `swiftc` on first use into
 * `<workspace>/run/desktop/macos-helper-<hash of the source>`; a changed source builds a new one.
 *
 * Screen Recording and Accessibility belong to the responsible process, the `bun` launchd started for
 * the Server, and only the owner grants them in System Settings.
 */

export const MACOS_HELPER_SOURCE = join(import.meta.dir, "macos_helper.swift");
const PREFIX = "macos-helper-";
const COMPILE_TIMEOUT_MS = 5 * 60_000;
const PROBE_TIMEOUT_MS = 15_000;

export const SCREEN_PERMISSION = "Screen Recording permission for bun: System Settings → Privacy & Security → Screen & System Audio Recording, then restart ai-space";
export const INPUT_PERMISSION = "Accessibility permission for bun, for the viewer's mouse and keys (view only until then): System Settings → Privacy & Security → Accessibility, then restart ai-space";

export type HelperBinary = { path: string } | { missing: string };

const building = new Map<string, Promise<HelperBinary>>();

/** The compiler, unless it is the Command Line Tools stub that only offers to install them. */
export function findSwiftc(): string | undefined {
  return whichUsable("swiftc") ?? whichUsable("swiftc", { PATH: "/usr/bin" });
}

/**
 * The compiled helper for the current source, built when missing. Concurrent callers share one build;
 * the binary appears by an atomic rename, so a half-written file is never run; binaries of an older
 * source are removed.
 */
export async function helperBinary(cacheDir: string, opts: { source?: string; swiftc?: string } = {}): Promise<HelperBinary> {
  const source = opts.source ?? MACOS_HELPER_SOURCE;
  let text: Uint8Array;
  try {
    text = await Bun.file(source).bytes();
  } catch (e) {
    return { missing: `the helper's source ${source}: ${(e as Error).message}` };
  }
  const name = PREFIX + createHash("sha256").update(text).digest("hex").slice(0, 16);
  const path = join(cacheDir, name);
  if (existsSync(path)) return { path };
  const running = building.get(path);
  if (running) return running;
  const p = build(source, cacheDir, name, opts.swiftc).finally(() => building.delete(path));
  building.set(path, p);
  return p;
}

async function build(source: string, cacheDir: string, name: string, swiftcGiven?: string): Promise<HelperBinary> {
  const swiftc = swiftcGiven ?? findSwiftc();
  if (!swiftc) return { missing: "the Swift compiler (xcode-select --install)" };
  const path = join(cacheDir, name);
  await mkdir(cacheDir, { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  const proc = Bun.spawn([swiftc, "-O", "-swift-version", "5", "-o", tmp, source], { stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill(), COMPILE_TIMEOUT_MS);
  const [err, , code] = await Promise.all([new Response(proc.stderr).text(), new Response(proc.stdout).text(), proc.exited]);
  clearTimeout(timer);
  if (code !== 0 || !existsSync(tmp)) {
    await rm(tmp, { force: true });
    const last = err.split("\n").map((l) => l.trim()).filter((l) => l.includes("error")).slice(0, 3).join("; ") || `exit ${code}`;
    return { missing: `the desktop helper did not compile with ${swiftc}: ${last.slice(0, 400)}` };
  }
  await rename(tmp, path);
  // Binaries of another source, and builds left half-way by a process that died.
  for (const f of await readdir(cacheDir).catch(() => [] as string[])) {
    if (f.startsWith(PREFIX) && f !== name && !f.startsWith(`${name}.tmp-`)) await rm(join(cacheDir, f), { force: true }).catch(() => {});
  }
  return { path };
}

/** The helper's `--probe` answer: the permission preflights (no prompt) and the main display. */
export type MacProbe = { screen: boolean; input: boolean; displays: number; width: number; height: number };

export async function runProbe(binary: string, flag: "--probe" | "--request-permissions" = "--probe"): Promise<Partial<MacProbe>> {
  const p = Bun.spawn([binary, flag], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const timer = setTimeout(() => p.kill(), PROBE_TIMEOUT_MS);
  const text = await new Response(p.stdout).text();
  await p.exited;
  clearTimeout(timer);
  return JSON.parse(text.trim().split("\n").pop() || "{}") as Partial<MacProbe>;
}

/** The binary the last successful probe found: `startHelper` runs it. */
let built: string | undefined;

export function macHelperPath(): string | undefined {
  return built;
}

/**
 * What a Mac can do (helper.ts `probeHost`). The program appears in System Settings' list only after
 * it asked, so when Screen Recording is not granted the probe asks once (`--request-permissions`): the
 * owner then finds `bun` in the list, switches it on, and restarts ai-space.
 */
export async function probeMac(cacheDir: string, opts: { requestPermissions?: boolean } = {}): Promise<HostProbe> {
  const bin = await helperBinary(cacheDir);
  if ("missing" in bin) return { capture: false, missing: [bin.missing] };
  let r: Partial<MacProbe>;
  try {
    r = await runProbe(bin.path);
  } catch (e) {
    return { capture: false, missing: [`the desktop helper's probe failed: ${(e as Error).message}`] };
  }
  built = bin.path;
  if (!r.displays) return { capture: false, missing: ["no display (is ai-space running in the user's session?)"] };
  if ((!r.screen || !r.input) && opts.requestPermissions !== false) {
    try {
      await runProbe(bin.path, "--request-permissions");
    } catch {
      /* the probe's answer stands */
    }
  }
  const base = { encoder: "videotoolbox", source: "screencapturekit" as const };
  if (!r.screen) return { capture: false, ...base, missing: [SCREEN_PERMISSION, ...(r.input ? [] : [INPUT_PERMISSION])] };
  return { capture: true, ...base, missing: r.input ? [] : [INPUT_PERMISSION] };
}
