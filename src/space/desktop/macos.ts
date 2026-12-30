import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { whichUsable } from "../host-tools.ts";
import type { HostProbe } from "./helper.ts";

/**
 * The desktop's host helper on macOS (docs/desktop.md#shape): `macos_helper.swift`, ScreenCaptureKit,
 * VideoToolbox and CGEvent in one Swift file. The Server archive ships source, not binaries, so the
 * helper is compiled with the Xcode Command Line Tools' `swiftc` on first use into a minimal app bundle,
 * `<workspace>/run/desktop/AI Space Screen.app`, and signed (`SPACE_DESKTOP_SIGN_IDENTITY`, else ad hoc).
 *
 * Screen Recording and Accessibility belong to the responsible process. The helper disclaims the
 * responsibility its parent (`bun`) would have, so macOS asks for and checks them against "AI Space
 * Screen" (`identity: "helper"` in its probe); where it cannot, they stay with `bun` (`"parent"`). Only
 * the owner grants them in System Settings.
 */

export const MACOS_HELPER_SOURCE = join(import.meta.dir, "macos_helper.swift");
/** The name the owner finds in System Settings. */
export const HELPER_APP_NAME = "AI Space Screen";
export const HELPER_BUNDLE_ID = "dev.ai-space.screen";
const APP_DIR = `${HELPER_APP_NAME}.app`;
const EXECUTABLE = "ai-space-screen";
/** Written next to the bundle when an ad hoc signed bundle replaced an older one: its grants are gone. */
const UPDATED_MARK = "screen-updated";
/** The bare binaries of earlier releases. */
const LEGACY_PREFIX = "macos-helper-";
const COMPILE_TIMEOUT_MS = 5 * 60_000;
/** The keychain may be asking the owner to let `codesign` use the key; nobody at the Mac must not hold the probe forever. */
const SIGN_TIMEOUT_MS = 5 * 60_000;
const PROBE_TIMEOUT_MS = 15_000;

const SCREEN_PANE = "System Settings → Privacy & Security → Screen & System Audio Recording";
const INPUT_PANE = "System Settings → Privacy & Security → Accessibility";

/** The status's line for Screen Recording, naming the program that needs it. */
export function screenPermission(identity: MacIdentity = "parent", updated = false): string {
  if (identity === "helper" && updated) {
    return `the helper was updated; allow ${HELPER_APP_NAME} again in ${SCREEN_PANE} (switch it off and on again; if it stays off, remove it with − so that ai-space asks again), then restart ai-space`;
  }
  return `Screen Recording permission for ${grantee(identity)}: ${SCREEN_PANE}, then restart ai-space`;
}

/** The status's line for Accessibility, naming the program that needs it. */
export function inputPermission(identity: MacIdentity = "parent", updated = false): string {
  if (identity === "helper" && updated) {
    return `the helper was updated; allow ${HELPER_APP_NAME} again in ${INPUT_PANE} for the viewer's mouse and keys (view only until then; switch it off and on again; if it stays off, remove it with − so that ai-space asks again), then restart ai-space`;
  }
  return `Accessibility permission for ${grantee(identity)}, for the viewer's mouse and keys (view only until then): ${INPUT_PANE}, then restart ai-space`;
}

function grantee(identity: MacIdentity): string {
  return identity === "helper" ? HELPER_APP_NAME : "bun";
}

/** Which program macOS holds responsible for the helper: the helper itself, or the `bun` that started it. */
export type MacIdentity = "helper" | "parent";

export type HelperBinary =
  | {
      /** The executable inside the bundle. */
      path: string;
      /** The bundle. */
      app: string;
      /** The first 16 hex of the source's SHA-256. */
      version: string;
      /** How it is signed: ad hoc (grants end with every rebuild) or with `SPACE_DESKTOP_SIGN_IDENTITY`. */
      signing: "adhoc" | "identity";
      /** An ad hoc bundle that replaced an older build, whose grants macOS no longer applies. */
      updated: boolean;
    }
  | { missing: string };

const building = new Map<string, Promise<HelperBinary>>();

/** The compiler, unless it is the Command Line Tools stub that only offers to install them. */
export function findSwiftc(): string | undefined {
  return whichUsable("swiftc") ?? whichUsable("swiftc", { PATH: "/usr/bin" });
}

/**
 * The helper's bundle for the current source, built when missing or older. The path never changes
 * (TCC lists a program by where it is), only its contents: built and signed next to it, then swapped in
 * by renames, so a half-written bundle is never run. Concurrent callers share one build; an unchanged
 * source leaves the bundle, its signature and so its grants alone.
 */
export async function helperBinary(cacheDir: string, opts: { source?: string; swiftc?: string; signIdentity?: string } = {}): Promise<HelperBinary> {
  const source = opts.source ?? MACOS_HELPER_SOURCE;
  let text: Uint8Array;
  try {
    text = await Bun.file(source).bytes();
  } catch (e) {
    return { missing: `the helper's source ${source}: ${(e as Error).message}` };
  }
  const version = createHash("sha256").update(text).digest("hex").slice(0, 16);
  const identity = opts.signIdentity?.trim() || "-";
  const app = join(cacheDir, APP_DIR);
  const path = join(app, "Contents", "MacOS", EXECUTABLE);
  const current = await bundleInfo(app);
  if (current && current.version === version && current.sign === identity && existsSync(path)) {
    return { path, app, version, signing: identity === "-" ? "adhoc" : "identity", updated: existsSync(join(cacheDir, UPDATED_MARK)) };
  }
  const running = building.get(app);
  if (running) return running;
  const p = build(source, cacheDir, version, identity, current?.version, opts.swiftc).finally(() => building.delete(app));
  building.set(app, p);
  return p;
}

/** The version and signing identity recorded in a bundle's Info.plist. */
export async function bundleInfo(app: string): Promise<{ version: string; sign: string } | undefined> {
  try {
    const plist = await Bun.file(join(app, "Contents", "Info.plist")).text();
    const key = (k: string) => new RegExp(`<key>${k}</key>\\s*<string>([^<]*)</string>`).exec(plist)?.[1]?.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    const version = key("SpaceSourceHash");
    return version ? { version, sign: key("SpaceSignIdentity") ?? "-" } : undefined;
  } catch {
    return undefined;
  }
}

function xml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function infoPlist(version: string, signIdentity: string): string {
  const purpose = `${HELPER_APP_NAME} shows this Mac's screen in an ai-space panel during a Remote Desktop session the owner turned on.`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>${HELPER_BUNDLE_ID}</string>
  <key>CFBundleName</key>
  <string>${HELPER_APP_NAME}</string>
  <key>CFBundleDisplayName</key>
  <string>${HELPER_APP_NAME}</string>
  <key>CFBundleExecutable</key>
  <string>${EXECUTABLE}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSScreenCaptureUsageDescription</key>
  <string>${xml(purpose)}</string>
  <key>NSAccessibilityUsageDescription</key>
  <string>${xml(`${HELPER_APP_NAME} types and clicks what the viewer of a Remote Desktop session sends.`)}</string>
  <key>SpaceSourceHash</key>
  <string>${version}</string>
  <key>SpaceSignIdentity</key>
  <string>${xml(signIdentity)}</string>
</dict>
</plist>
`;
}

async function build(source: string, cacheDir: string, version: string, identity: string, previous: string | undefined, swiftcGiven?: string): Promise<HelperBinary> {
  const swiftc = swiftcGiven ?? findSwiftc();
  if (!swiftc) return { missing: "the Swift compiler (xcode-select --install)" };
  await mkdir(cacheDir, { recursive: true });
  const work = join(cacheDir, `.build-${process.pid}-${randomBytes(4).toString("hex")}`);
  const staged = join(work, APP_DIR);
  const macos = join(staged, "Contents", "MacOS");
  await mkdir(macos, { recursive: true });
  const fail = async (missing: string): Promise<HelperBinary> => {
    await rm(work, { recursive: true, force: true });
    return { missing };
  };
  const proc = Bun.spawn([swiftc, "-O", "-swift-version", "5", "-o", join(macos, EXECUTABLE), source], { stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill(), COMPILE_TIMEOUT_MS);
  const [err, , code] = await Promise.all([new Response(proc.stderr).text(), new Response(proc.stdout).text(), proc.exited]);
  clearTimeout(timer);
  if (code !== 0 || !existsSync(join(macos, EXECUTABLE))) {
    const last = err.split("\n").map((l) => l.trim()).filter((l) => l.includes("error")).slice(0, 3).join("; ") || `exit ${code}`;
    return fail(`the desktop helper did not compile with ${swiftc}: ${last.slice(0, 400)}`);
  }
  await Bun.write(join(staged, "Contents", "Info.plist"), infoPlist(version, identity));
  await Bun.write(join(staged, "Contents", "PkgInfo"), "APPL????");
  // The identifier is fixed, so a real identity's designated requirement (identifier + certificate)
  // matches every rebuild and the owner's grants survive updates; ad hoc, the requirement is the code's
  // hash and a rebuild needs the grants again.
  const sign = Bun.spawn(["/usr/bin/codesign", "--force", "--sign", identity, "--identifier", HELPER_BUNDLE_ID, staged], { stdout: "pipe", stderr: "pipe" });
  let unanswered = false;
  const signTimer = setTimeout(() => ((unanswered = true), sign.kill()), SIGN_TIMEOUT_MS);
  const [signErr, signCode] = await Promise.all([new Response(sign.stderr).text(), sign.exited]);
  clearTimeout(signTimer);
  if (signCode !== 0) {
    const why = unanswered ? "codesign did not finish (is the keychain asking on this Mac?)" : signErr.trim().split("\n").pop()?.slice(0, 300) || `exit ${signCode}`;
    return fail(`the desktop helper could not be signed${identity === "-" ? "" : ` with "${identity}" (SPACE_DESKTOP_SIGN_IDENTITY)`}: ${why}`);
  }
  // Swap: the old bundle aside, the new one in, the old one removed. The path is free only between
  // the two renames.
  const app = join(cacheDir, APP_DIR);
  const aside = join(cacheDir, `.old-${randomBytes(4).toString("hex")}.app`);
  const replaced = existsSync(app);
  if (replaced) await rename(app, aside);
  await rename(staged, app);
  await rm(work, { recursive: true, force: true });
  const adhoc = identity === "-";
  const mark = join(cacheDir, UPDATED_MARK);
  const updated = adhoc && replaced && previous !== undefined && previous !== version;
  if (updated) await Bun.write(mark, `${previous} → ${version}\n`);
  else if (!adhoc) await rm(mark, { force: true });
  // Bundles set aside, builds left half-way by a process that died, the bare binaries of before.
  for (const f of await readdir(cacheDir).catch(() => [] as string[])) {
    if (f.startsWith(".old-") || f.startsWith(LEGACY_PREFIX) || (f.startsWith(".build-") && join(cacheDir, f) !== work)) {
      await rm(join(cacheDir, f), { recursive: true, force: true }).catch(() => {});
    }
  }
  return { path: join(app, "Contents", "MacOS", EXECUTABLE), app, version, signing: adhoc ? "adhoc" : "identity", updated: updated || (adhoc && existsSync(mark)) };
}

/** The grants are in effect: an earlier update's note is no longer true. */
async function clearUpdated(cacheDir: string): Promise<void> {
  await rm(join(cacheDir, UPDATED_MARK), { force: true }).catch(() => {});
}

/** The helper's `--probe` answer: the permission preflights (no prompt), the main display, and whose grants count. */
export type MacProbe = {
  screen: boolean;
  input: boolean;
  displays: number;
  /** The main display in pixels (as pixelWidth, pixelHeight). */
  width: number;
  height: number;
  pixelWidth: number;
  pixelHeight: number;
  /** The same as pixelWidth and pixelHeight, under the names helper.ts reads. */
  screenWidth: number;
  screenHeight: number;
  pointWidth: number;
  pointHeight: number;
  identity: MacIdentity;
  bundle: string | null;
};

export async function runProbe(binary: string, flag: "--probe" | "--request-permissions" = "--probe", env?: Record<string, string | undefined>): Promise<Partial<MacProbe>> {
  const p = Bun.spawn([binary, flag], { stdout: "pipe", stderr: "pipe", stdin: "ignore", ...(env ? { env: env as Record<string, string> } : {}) });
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
 * it asked, so when a grant is missing the probe asks once (`--request-permissions`): the owner then
 * finds "AI Space Screen" (or `bun`, see `identity`) in the list, switches it on, and restarts ai-space.
 */
export async function probeMac(cacheDir: string, opts: { requestPermissions?: boolean; signIdentity?: string } = {}): Promise<HostProbe> {
  const bin = await helperBinary(cacheDir, { signIdentity: opts.signIdentity });
  if ("missing" in bin) return { capture: false, missing: [bin.missing] };
  let r: Partial<MacProbe>;
  try {
    r = await runProbe(bin.path);
  } catch (e) {
    return { capture: false, missing: [`the desktop helper's probe failed: ${(e as Error).message}`] };
  }
  built = bin.path;
  const identity: MacIdentity = r.identity === "helper" ? "helper" : "parent";
  const program = identity === "helper" ? HELPER_APP_NAME : "bun";
  const display =
    typeof r.pixelWidth === "number" && typeof r.pixelHeight === "number"
      ? { pixelWidth: r.pixelWidth, pixelHeight: r.pixelHeight, width: r.pointWidth ?? r.pixelWidth, height: r.pointHeight ?? r.pixelHeight }
      : undefined;
  const screen = typeof r.screenWidth === "number" && typeof r.screenHeight === "number" ? { screenWidth: r.screenWidth, screenHeight: r.screenHeight } : {};
  const about = { identity, program, helperApp: bin.app, ...screen, ...(display ? { display } : {}) };
  if (!r.displays) return { capture: false, ...about, missing: ["no display (is ai-space running in the user's session?)"] };
  if ((!r.screen || !r.input) && opts.requestPermissions !== false) {
    try {
      await runProbe(bin.path, "--request-permissions");
    } catch {
      /* the probe's answer stands */
    }
  }
  if (r.screen && r.input) await clearUpdated(cacheDir);
  const updated = bin.updated && identity === "helper";
  const base = { encoder: "videotoolbox", source: "screencapturekit" as const, sources: true, ...about };
  const inputLine = r.input ? [] : [inputPermission(identity, updated)];
  if (!r.screen) return { capture: false, ...base, missing: [screenPermission(identity, updated), ...inputLine] };
  return { capture: true, ...base, missing: inputLine };
}
