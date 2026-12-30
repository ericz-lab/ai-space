import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTemp } from "../testing.ts";
import { type HelperHandle, type HelperOptions, probeHost, startHelper } from "./helper.ts";
import { HELPER_APP_NAME, HELPER_BUNDLE_ID, MACOS_HELPER_SOURCE, bundleInfo, findSwiftc, helperBinary, infoPlist, inputPermission, runProbe, screenPermission } from "./macos.ts";
import { codecFromAnnexB } from "./protocol.ts";

// The macOS helper itself, compiled with swiftc into its app bundle and driven with its test pattern:
// the same encoder, Annex B rewriting, JPEG branch and controls as a real session, with no screen
// permission needed. The bundle is kept in one directory under the system's temp folder (never the
// workspace's run/desktop), so a rerun skips the compile. Nothing here asks macOS for a permission.
// The parallel runner (scripts/test.ts) gives each file a temporary folder of its own and names the
// system's in AI_SPACE_TEST_SHARED_TMP, so the bundle still outlives the run.
// The sessions run concurrently: most of their time is real time spent watching frames arrive.

const MAC = process.platform === "darwin" && Boolean(findSwiftc());
const CACHE = join(process.env.AI_SPACE_TEST_SHARED_TMP || tmpdir(), "ai-space-desktop-test-helper");
const FFPROBE = ["/opt/homebrew/bin/ffprobe", "/usr/local/bin/ffprobe"].find((p) => existsSync(p)) ?? Bun.which("ffprobe");
const MAX_CHANNEL_MESSAGE = 1024 * 1024;

/** A JPEG's size from its start-of-frame marker. */
function jpegSize(d: Uint8Array): { width: number; height: number } | undefined {
  for (let i = 2; i + 9 < d.length; ) {
    if (d[i] !== 0xff) return undefined;
    const marker = d[i + 1]!;
    const len = (d[i + 2]! << 8) | d[i + 3]!;
    if (marker >= 0xc0 && marker <= 0xc3) return { height: (d[i + 5]! << 8) | d[i + 6]!, width: (d[i + 7]! << 8) | d[i + 8]! };
    i += 2 + len;
  }
  return undefined;
}

type Got = { branch: number; key: boolean; time: number; data: Uint8Array; at: number };

function nalTypes(au: Uint8Array): number[] {
  const out: number[] = [];
  for (let i = 0; i + 3 < au.length; i++) {
    if (au[i] === 0 && au[i + 1] === 0 && au[i + 2] === 1) {
      out.push(au[i + 3]! & 0x1f);
      i += 2;
    }
  }
  return out;
}

/** The picture size an access unit's SPS declares (the crop applied), as a decoder reads it. */
function spsSize(au: Uint8Array): { width: number; height: number; profile: number; level: number } | undefined {
  let at = -1;
  for (let i = 0; i + 3 < au.length; i++) {
    if (au[i] === 0 && au[i + 1] === 0 && au[i + 2] === 1 && (au[i + 3]! & 0x1f) === 7) {
      at = i + 4;
      break;
    }
  }
  if (at < 0) return undefined;
  // The RBSP: emulation prevention bytes (00 00 03) removed.
  const rbsp: number[] = [];
  for (let i = at; i < au.length; i++) {
    if (i + 2 < au.length && au[i] === 0 && au[i + 1] === 0 && au[i + 2] === 1) break;
    if (i >= at + 2 && au[i] === 3 && au[i - 1] === 0 && au[i - 2] === 0) continue;
    rbsp.push(au[i]!);
  }
  let bit = 0;
  const u = (n: number) => {
    let v = 0;
    for (let k = 0; k < n; k++, bit++) v = (v << 1) | ((rbsp[bit >> 3]! >> (7 - (bit & 7))) & 1);
    return v;
  };
  const ue = () => {
    let zeros = 0;
    while (u(1) === 0) zeros++;
    return (1 << zeros) - 1 + u(zeros);
  };
  const profile = u(8);
  u(8);
  const level = u(8);
  ue();
  let chroma = 1;
  if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile)) {
    chroma = ue();
    if (chroma === 3) u(1);
    ue();
    ue();
    u(1);
    if (u(1)) throw new Error("scaling lists are not parsed here");
  }
  ue();
  const poc = ue();
  if (poc === 0) ue();
  else if (poc === 1) throw new Error("pic_order_cnt_type 1 is not parsed here");
  ue();
  u(1);
  const wMbs = ue() + 1;
  const hMaps = ue() + 1;
  const frameOnly = u(1);
  if (!frameOnly) u(1);
  u(1);
  let [l, r, t, b] = [0, 0, 0, 0];
  if (u(1)) [l, r, t, b] = [ue(), ue(), ue(), ue()];
  const cropX = chroma === 0 ? 1 : 2;
  const cropY = (chroma === 1 ? 2 : 1) * (2 - frameOnly);
  return { width: wMbs * 16 - cropX * (l + r), height: hMaps * 16 * (2 - frameOnly) - cropY * (t + b), profile, level };
}

async function until<T>(probe: () => T | undefined | false, what: string, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = probe();
    if (v) return v;
    await Bun.sleep(20);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A test-pattern session with its frames and events collected. */
function session(bin: string, scratch: string, extra: string[], o: Partial<HelperOptions> = {}) {
  const frames: Got[] = [];
  const events: Record<string, unknown>[] = [];
  const framesBefore = new WeakMap<object, number>();
  const s = { frames, events, framesBefore, exit: undefined as number | null | undefined, h: undefined as unknown as HelperHandle };
  s.h = startHelper({
    argv: [bin, "--test-pattern", ...extra],
    tokenFile: join(scratch, "token"),
    mode: "video",
    encoder: "videotoolbox",
    maxWidth: 1280,
    fps: 15,
    bitrateKbps: 1500,
    viewOnly: false,
    onFrame: (branch, key, time, data) => frames.push({ branch, key, time, data, at: Date.now() }),
    onEvent: (e) => {
      // How many frames came before it: a frame after a switch is one at or past this index.
      framesBefore.set(e, frames.length);
      events.push(e);
    },
    onExit: (code) => {
      s.exit = code;
    },
    ...o,
  });
  return s;
}

test("the status names the program to grant", () => {
  expect(screenPermission("helper")).toContain(`Screen Recording permission for ${HELPER_APP_NAME}:`);
  expect(inputPermission("helper")).toContain(`Accessibility permission for ${HELPER_APP_NAME},`);
  expect(screenPermission("parent")).toContain("Screen Recording permission for bun:");
  expect(inputPermission("parent")).toContain("Accessibility permission for bun,");
  expect(screenPermission("helper", true)).toStartWith(`the helper was updated; allow ${HELPER_APP_NAME} again in System Settings → Privacy & Security → Screen & System Audio Recording`);
  expect(inputPermission("helper", true)).toStartWith(`the helper was updated; allow ${HELPER_APP_NAME} again in System Settings → Privacy & Security → Accessibility`);
  // Only the helper's own grants are tied to its build.
  expect(screenPermission("parent", true)).toBe(screenPermission("parent"));
});

describe.skipIf(!MAC)("macOS desktop helper", () => {
  let bin = "";
  let scratch = "";

  // Built once, by the first test that needs it (a cold compile can take minutes).
  const binary = async () => {
    if (bin) return bin;
    const b = await helperBinary(CACHE);
    if ("missing" in b) throw new Error(b.missing);
    return (bin = b.path);
  };

  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), "desk-mac-"));
  });

  afterAll(() => removeTemp(scratch));

  test("an app bundle at a fixed path, signed ad hoc with the fixed identifier", async () => {
    const b = await helperBinary(CACHE);
    if ("missing" in b) throw new Error(b.missing);
    expect(b.app).toBe(join(CACHE, "AI Space Screen.app"));
    expect(b.path).toBe(join(b.app, "Contents", "MacOS", "ai-space-screen"));
    expect(b.signing).toBe("adhoc");
    const plist = await Bun.file(join(b.app, "Contents", "Info.plist")).text();
    expect(plist).toContain(`<key>CFBundleIdentifier</key>\n  <string>${HELPER_BUNDLE_ID}</string>`);
    expect(plist).toContain(`<key>CFBundleName</key>\n  <string>${HELPER_APP_NAME}</string>`);
    expect(plist).toContain("<key>LSUIElement</key>\n  <true/>");
    expect(plist).toContain(`<key>SpaceSourceHash</key>\n  <string>${b.version}</string>`);
    expect(b.version).toMatch(/^[0-9a-f]{16}$/);
    const cs = Bun.spawnSync(["/usr/bin/codesign", "-dv", b.app]);
    const info = cs.stderr.toString();
    expect(info).toContain(`Identifier=${HELPER_BUNDLE_ID}`);
    expect(info).toContain("Signature=adhoc");
    expect(info).toMatch(/Info\.plist entries=\d+/);
    expect(Bun.spawnSync(["/usr/bin/codesign", "--verify", "--strict", b.app]).exitCode).toBe(0);
    // An unchanged source leaves the bundle alone (its signature, so its grants).
    const before = Bun.spawnSync(["/usr/bin/codesign", "-dv", "--verbose=4", b.app]).stderr.toString().match(/CDHash=\w+/)?.[0];
    const again = await helperBinary(CACHE);
    expect("path" in again && again.path).toBe(b.path);
    expect(Bun.spawnSync(["/usr/bin/codesign", "-dv", "--verbose=4", b.app]).stderr.toString().match(/CDHash=\w+/)?.[0]).toBe(before);
  }, 300_000);

  test.concurrent("--probe: the helper's own identity, the permission answers and the display in pixels and points", async () => {
    const r = await runProbe(await binary());
    expect(typeof r.screen).toBe("boolean");
    expect(typeof r.input).toBe("boolean");
    expect(r.displays).toBeGreaterThanOrEqual(0);
    // Started by bun, yet responsible for itself: the grants that count are AI Space Screen's.
    expect(r.identity).toBe("helper");
    expect(r.bundle).toBe(HELPER_BUNDLE_ID);
    if (r.displays) {
      expect(r.pixelWidth).toBe(r.width!);
      expect(r.screenWidth).toBe(r.pixelWidth!);
      expect(r.screenHeight).toBe(r.pixelHeight!);
      expect(r.pixelHeight).toBe(r.height!);
      expect(r.pixelWidth!).toBeGreaterThanOrEqual(r.pointWidth!);
      expect(r.pointHeight).toBeGreaterThan(0);
    }
  }, 300_000);

  test.concurrent("--probe with the marker already set does not re-execute and says the parent's grants count", async () => {
    const r = await runProbe(await binary(), "--probe", { ...process.env, SPACE_HELPER_DISCLAIMED: "1" });
    expect(r.identity).toBe("parent");
    expect(typeof r.screen).toBe("boolean");
  }, 300_000);

  test.concurrent("probeHost on darwin: ScreenCaptureKit and VideoToolbox, the identity and the program named", async () => {
    const r = await runProbe(await binary());
    const p = await probeHost("darwin", process.env, { cacheDir: CACHE, requestPermissions: false });
    // A Mac whose display is asleep lists no display: the probe then stops at "no display" and names no source.
    if (r.displays) expect(p.source).toBe("screencapturekit");
    if (r.displays) expect(p.encoder).toBe("videotoolbox");
    else expect(p.missing.join(" ")).toContain("no display");
    expect(p.identity).toBe("helper");
    expect(p.program).toBe(HELPER_APP_NAME);
    expect(p.helperApp).toBe(join(CACHE, "AI Space Screen.app"));
    expect(p.capture).toBe(Boolean(r.screen && r.displays));
    if (r.displays) expect([p.screenWidth, p.screenHeight]).toEqual([r.pixelWidth!, r.pixelHeight!]);
    if (r.displays) expect(p.display).toEqual({ width: r.pointWidth!, height: r.pointHeight!, pixelWidth: r.pixelWidth!, pixelHeight: r.pixelHeight! });
    // "… permission for AI Space Screen", or "the helper was updated; allow AI Space Screen again" after a rebuild.
    const screenLine = p.missing.find((m) => m.includes("Screen & System Audio Recording"));
    const inputLine = p.missing.find((m) => m.includes("Privacy & Security → Accessibility"));
    if (r.displays && !r.screen) expect(screenLine).toMatch(new RegExp(`permission for ${HELPER_APP_NAME}|allow ${HELPER_APP_NAME} again`));
    if (r.displays && !r.input) expect(inputLine).toMatch(new RegExp(`permission for ${HELPER_APP_NAME}|allow ${HELPER_APP_NAME} again`));
    expect(p.missing.join(" ")).not.toContain("for bun");
  }, 300_000);

  test.concurrent("a changed source rebuilds in place: same path, new version, older builds removed, the update said", async () => {
    const dir = join(scratch, "cache");
    const src = join(scratch, "helper.swift");
    const text = await Bun.file(MACOS_HELPER_SOURCE).text();
    // The compile itself is the first test's; here a stand-in for swiftc puts the helper built there at
    // the output path (a real executable, so the bundle signs and verifies) and counts its calls.
    const calls = join(scratch, "swiftc-calls");
    const swiftc = join(scratch, "swiftc");
    writeFileSync(swiftc, `#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && out="$2"; shift; done\necho call >> '${calls}'\ncp '${await binary()}' "$out"\n`);
    chmodSync(swiftc, 0o755);
    const compiles = () => (existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean).length : 0);
    writeFileSync(src, text + "\n// first\n");
    await Bun.write(join(dir, "macos-helper-0000000000000000"), "stale");
    const [a, b] = await Promise.all([helperBinary(dir, { source: src, swiftc }), helperBinary(dir, { source: src, swiftc })]);
    if ("missing" in a || "missing" in b) throw new Error("no build");
    expect(a.path).toBe(b.path);
    expect(a.updated).toBe(false);
    // Concurrent callers share one build.
    expect(compiles()).toBe(1);
    expect(existsSync(join(dir, "macos-helper-0000000000000000"))).toBe(false);

    writeFileSync(src, text + "\n// second\n");
    const c = await helperBinary(dir, { source: src, swiftc });
    if ("missing" in c) throw new Error(c.missing);
    expect(c.path).toBe(a.path);
    expect(c.version).not.toBe(a.version);
    expect(c.updated).toBe(true);
    expect((await Array.fromAsync(new Bun.Glob("*").scan({ cwd: dir, onlyFiles: false, dot: true }))).sort()).toEqual(["AI Space Screen.app", "screen-updated"]);
    expect(Bun.spawnSync(["/usr/bin/codesign", "--verify", "--strict", c.app]).exitCode).toBe(0);
    expect(compiles()).toBe(2);
    // The note stays until the grants are seen (probeMac clears it).
    const d = await helperBinary(dir, { source: src, swiftc });
    expect("updated" in d && d.updated).toBe(true);
    expect(compiles()).toBe(2);

    const none = await helperBinary(join(scratch, "none"), { source: src, swiftc: "" });
    expect(none).toEqual({ missing: "the Swift compiler (xcode-select --install)" });
  }, 600_000);

  test.concurrent("test pattern: keyframes, deltas, hold and go, bitrate, pictures and back, quit", async () => {
    const s = session(await binary(), scratch, []);
    const { frames, events, h } = s;
    try {
      const ready = await until(() => events.find((e) => e.type === "ready"), "ready");
      expect(ready).toMatchObject({ mode: "video", width: 1280, height: 720, sourceWidth: 1920, sourceHeight: 1080, encoder: "videotoolbox", modes: ["video", "pictures"], input: false, identity: "helper", display: 1 });

      // The first access unit is a whole keyframe: parameter sets, then the IDR slice.
      await until(() => frames.length >= 5, "five video frames");
      const first = frames[0]!;
      expect(first.branch).toBe(1);
      expect(first.key).toBe(true);
      expect([...first.data.subarray(0, 4)]).toEqual([0, 0, 0, 1]);
      const types = nalTypes(first.data);
      expect(types).toContain(7);
      expect(types).toContain(8);
      expect(types).toContain(5);
      expect(codecFromAnnexB(first.data)).toMatch(/^avc1\.42/);
      for (const f of frames.slice(1, 5)) {
        expect(f.key).toBe(false);
        expect(nalTypes(f.data)).not.toContain(5);
        expect(codecFromAnnexB(f.data)).toBeUndefined();
      }
      expect(Math.abs(first.time - Date.now())).toBeLessThan(10_000);

      // About two seconds from the start for ffprobe.
      await until(() => Date.now() - first.at >= 2000, "two seconds of video");
      const clip = join(scratch, "clip.h264");
      writeFileSync(clip, Buffer.concat(frames.filter((f) => f.branch === 1).map((f) => f.data)));

      // A keyframe on request, and only then.
      expect(frames.filter((f) => f.key).length).toBe(1);
      let mark = frames.length;
      h.send({ type: "keyframe" });
      const again = await until(() => frames.slice(mark).find((f) => f.key), "a requested keyframe");
      expect(nalTypes(again.data)).toEqual(expect.arrayContaining([7, 8, 5]));

      // Held: nothing new is encoded (what VideoToolbox already had may still come out).
      h.send({ type: "hold" });
      await Bun.sleep(400);
      mark = frames.length;
      await Bun.sleep(800);
      expect(frames.length).toBe(mark);
      h.send({ type: "go" });
      await until(() => frames.length > mark, "frames after go");

      // A lower bitrate is taken on the running encoder: fewer bytes per second.
      const rate = async (ms: number) => {
        const from = frames.length;
        await Bun.sleep(ms);
        return frames.slice(from).reduce((n, f) => n + f.data.byteLength, 0) / (ms / 1000);
      };
      const high = await rate(2000);
      h.send({ type: "bitrate", kbps: 300 });
      await Bun.sleep(1000);
      const low = await rate(2000);
      expect(low).toBeLessThan(high * 0.6);
      h.send({ type: "bitrate", kbps: 1500 });

      // Pictures: whole JPEGs.
      mark = events.length;
      h.send({ type: "mode", mode: "pictures" });
      await until(() => events.slice(mark).find((e) => e.type === "mode" && e.mode === "pictures"), "the pictures mode event");
      let fmark = frames.length;
      const pic = await until(() => frames.slice(fmark).find((f) => f.branch === 2), "a picture");
      expect(pic.key).toBe(true);
      expect([...pic.data.subarray(0, 2)]).toEqual([0xff, 0xd8]);
      expect([...pic.data.subarray(-2)]).toEqual([0xff, 0xd9]);

      // Back to video: a keyframe first.
      mark = events.length;
      fmark = frames.length;
      h.send({ type: "mode", mode: "video" });
      await until(() => events.slice(mark).find((e) => e.type === "mode" && e.mode === "video"), "the video mode event");
      const back = await until(() => frames.slice(fmark).find((f) => f.branch === 1), "a video frame after the switch");
      expect(back.key).toBe(true);

      h.send({ type: "quit" });
      await until(() => s.exit !== undefined, "the helper's exit");
      expect(s.exit).toBe(0);

      if (FFPROBE) {
        const p = Bun.spawnSync([FFPROBE, "-v", "error", "-show_entries", "stream=codec_name,width,height,has_b_frames", "-of", "json", clip]);
        const st = (JSON.parse(p.stdout.toString()) as { streams: Record<string, unknown>[] }).streams[0];
        expect(st).toMatchObject({ codec_name: "h264", width: 1280, height: 720, has_b_frames: 0 });
      }
    } finally {
      h.kill();
    }
  }, 300_000);

  test.concurrent("fps caps the frame rate on the running session and the normal rate restores it; unknown commands are ignored", async () => {
    const s = session(await binary(), scratch, [], { maxWidth: 640, fps: 20 });
    const { frames, events, h } = s;
    const count = async (ms: number) => {
      const from = frames.length;
      await Bun.sleep(ms);
      return (frames.length - from) / (ms / 1000);
    };
    try {
      await until(() => events.find((e) => e.type === "ready"), "ready");
      await until(() => frames.length >= 3, "the first frames");
      const normal = await count(1500);
      expect(normal).toBeGreaterThan(12);

      h.send({ type: "bogus", fps: 1 });
      h.send({ type: "fps" });
      h.send({ type: "fps", fps: "two" });
      h.send({ type: "fps", fps: 2 });
      await Bun.sleep(700);
      const capped = await count(2000);
      expect(capped).toBeGreaterThanOrEqual(1);
      expect(capped).toBeLessThanOrEqual(3);

      h.send({ type: "fps", fps: 20 });
      await Bun.sleep(500);
      expect(await count(1500)).toBeGreaterThan(12);
      expect(s.exit).toBeUndefined();
      expect(events.filter((e) => e.type === "error")).toEqual([]);
    } finally {
      h.kill();
    }
  }, 300_000);

  test.concurrent("the cursor: offered in ready; asked for, its shape (image once per id) and position, no echo of the viewer's own pointer", async () => {
    const s = session(await binary(), scratch, ["--test-input"], { maxWidth: 960, fps: 10 });
    const { events, h } = s;
    try {
      const ready = await until(() => events.find((e) => e.type === "ready"), "ready");
      expect(ready.cursor).toBe(true);
      expect(ready.input).toBe(true);
      // Nothing about the cursor before it is asked for.
      await Bun.sleep(300);
      expect(events.filter((e) => e.type === "cursor" || e.type === "cursorAt")).toEqual([]);
      h.send({ type: "cursor", local: true });
      const first = await until(() => events.find((e) => e.type === "cursor"), "the first shape");
      // The pattern is 1920 wide, the picture 960: the shape's size and hot spot are in the picture's pixels.
      expect(String(first.id)).toMatch(/^[0-9a-f]+$/);
      expect(typeof first.imageWidth).toBe("number");
      const png = Buffer.from(String(first.image), "base64");
      expect(png.subarray(1, 4).toString("latin1")).toBe("PNG");
      await until(() => events.filter((e) => e.type === "cursorAt").length >= 3, "positions while the pattern moves it");
      // The viewer's pointer: an arrow on the left half, an I-beam on the right, and no position sent back.
      h.send({ type: "pointer", x: 0.2, y: 0.2, buttons: 0 });
      await Bun.sleep(300);
      const atBefore = events.filter((e) => e.type === "cursorAt").length;
      h.send({ type: "pointer", x: 0.8, y: 0.2, buttons: 0 });
      await Bun.sleep(300);
      h.send({ type: "pointer", x: 0.1, y: 0.7, buttons: 0 });
      await Bun.sleep(300);
      expect(events.filter((e) => e.type === "cursorAt").length).toBe(atBefore);
      const shapes = events.filter((e) => e.type === "cursor");
      const arrow = shapes.find((e) => e.width === 7 && e.height === 11);
      const ibeam = shapes.find((e) => e.width === 4.5 && e.height === 9);
      expect(arrow).toMatchObject({ hotX: 0.5, hotY: 0.5 });
      expect(ibeam).toMatchObject({ hotX: 2.3, hotY: 4.5 });
      // A shape seen before comes again by its id alone.
      const ids = shapes.map((e) => e.id);
      expect(new Set(ids).size).toBe(2);
      for (const id of new Set(ids)) expect(shapes.filter((e) => e.id === id && e.image).length).toBe(1);
      expect(shapes.at(-1)).not.toHaveProperty("image");
      // Off again: no more cursor events.
      h.send({ type: "cursor", local: false });
      await Bun.sleep(200);
      const n = events.length;
      await Bun.sleep(400);
      expect(events.slice(n).filter((e) => e.type === "cursor" || e.type === "cursorAt")).toEqual([]);
      expect(events.filter((e) => e.type === "error")).toEqual([]);
    } finally {
      h.kill();
    }
  }, 300_000);

  test.concurrent("a native 2880-wide picture: not clamped, constrained high without reordering, no frame near the socket's limit", async () => {
    const s = session(await binary(), scratch, ["--fake-sources", "--display", "2"], { maxWidth: 2880, fps: 30, bitrateKbps: 8000 });
    const { frames, events, h } = s;
    try {
      const ready = await until(() => events.find((e) => e.type === "ready"), "ready");
      expect(ready).toMatchObject({ width: 2880, height: 1800, sourceWidth: 2880, sourceHeight: 1800, display: 2, profile: "constrained-high" });
      await until(() => frames.length >= 3, "the first frames", 15_000);
      for (let i = 0; i < 3; i++) {
        const mark = frames.length;
        h.send({ type: "keyframe" });
        await until(() => frames.slice(mark).find((f) => f.key), "a requested keyframe", 15_000);
      }
      await Bun.sleep(500);
      const keys = frames.filter((f) => f.key);
      expect(keys.length).toBeGreaterThanOrEqual(4);
      for (const k of keys) {
        // High profile (100) with constraint_set4 and 5 (no B-frames), a level that holds 2880x1800 at 30.
        const sps = spsSize(k.data);
        expect(sps).toMatchObject({ width: 2880, height: 1800, profile: 100 });
        expect(sps!.level).toBeGreaterThanOrEqual(51);
        expect(codecFromAnnexB(k.data)).toMatch(/^avc1\.640c/i);
      }
      // Under a channel message's 1 MiB, let alone the local socket's 4 MB.
      expect(Math.max(...frames.map((f) => f.data.byteLength))).toBeLessThan(MAX_CHANNEL_MESSAGE);
      if (FFPROBE) {
        const clip = join(scratch, "native.h264");
        writeFileSync(clip, Buffer.concat(frames.map((f) => f.data)));
        const p = Bun.spawnSync([FFPROBE, "-v", "error", "-show_entries", "stream=codec_name,profile,width,height,has_b_frames", "-of", "json", clip]);
        const st = (JSON.parse(p.stdout.toString()) as { streams: Record<string, unknown>[] }).streams[0];
        expect(st).toMatchObject({ codec_name: "h264", width: 2880, height: 1800, has_b_frames: 0 });
      }
    } finally {
      h.kill();
    }
  }, 300_000);

  test.concurrent("--pictures-max-width: JPEGs at most that wide while video keeps the native width; a channel's keyframe under 1 MiB", async () => {
    const s = session(await binary(), scratch, ["--fake-sources", "--display", "2"], { maxWidth: 2880, picturesMaxWidth: 1920, fps: 30, bitrateKbps: 3000 });
    const { frames, events, h } = s;
    try {
      const ready = await until(() => events.find((e) => e.type === "ready"), "ready");
      expect(ready).toMatchObject({ mode: "video", width: 2880, height: 1800 });
      const key = await until(() => frames.find((f) => f.key), "the first keyframe", 15_000);
      expect(spsSize(key.data)).toMatchObject({ width: 2880, height: 1800 });
      expect(key.data.byteLength).toBeLessThan(MAX_CHANNEL_MESSAGE);

      const mark = frames.length;
      h.send({ type: "mode", mode: "pictures" });
      const pic = await until(() => frames.slice(mark).find((f) => f.branch === 2), "a picture", 15_000);
      expect(jpegSize(pic.data)).toEqual({ width: 1920, height: 1200 });
      expect(pic.data.byteLength).toBeLessThan(MAX_CHANNEL_MESSAGE);
    } finally {
      h.kill();
    }
  }, 300_000);

  // Live Desk's commands (docs/desktop.md#live-desk-commands). The accessibility tree here is the fake
  // one (--fake-ax): no app on this Mac is read or acted on, and nothing is injected.

  /** Sends a command with an id and waits for the event of the same type and id. */
  const ask = async (s: ReturnType<typeof session>, type: string, body: Record<string, unknown>, ms = 8000) => {
    const id = `${type}${Math.random().toString(36).slice(2, 8)}`;
    s.h.send({ type, id, ...body });
    return until(() => s.events.find((e) => e.type === type && e.id === id), `${type} ${JSON.stringify(body)}`, ms);
  };

  type Node = { role: string; name?: string; value?: string; ref?: string; actions?: string[]; box?: number[]; focused?: boolean; enabled?: boolean; children?: Node[] };
  const flat = (n: Node): Node[] => [n, ...(n.children ?? []).flatMap(flat)];

  test.concurrent("ready offers snap, ax and watchInput; snap is sharp, scaled, and comes while the stream is held", async () => {
    const s = session(await binary(), scratch, ["--fake-ax"], { maxWidth: 1280, fps: 10 });
    const { events, h } = s;
    try {
      const ready = await until(() => events.find((e) => e.type === "ready"), "ready");
      expect(ready).toMatchObject({ snap: true, ax: true });
      expect(typeof ready.watchInput).toBe("boolean");
      await until(() => s.frames.length >= 2, "the first frames");
      h.send({ type: "hold" });
      await Bun.sleep(200);
      const small = await ask(s, "snap", { maxWidth: 640 });
      expect(small).toMatchObject({ width: 640, height: 360 });
      const jpeg = Buffer.from(String(small.jpeg), "base64");
      expect(jpegSize(jpeg)).toEqual({ width: 640, height: 360 });
      // The test pattern's picture is the stream's (1280 wide): never scaled up.
      const big = await ask(s, "snap", { maxWidth: 4000 });
      expect(big).toMatchObject({ width: 1280, height: 720 });
      // A snap without an id is not answered; nothing went wrong.
      h.send({ type: "snap", maxWidth: 800 });
      await Bun.sleep(300);
      expect(events.filter((e) => e.type === "snap" && e.id === undefined)).toEqual([]);
      // The person's input is watched only when asked; the helper's own (none here) never counts.
      h.send({ type: "watchInput", on: true });
      await Bun.sleep(1200);
      h.send({ type: "watchInput", on: false });
      const seen = events.filter((e) => e.type === "userInput");
      if (!ready.watchInput) expect(seen).toEqual([]);
      // At most 4 a second, whoever is at this Mac.
      expect(seen.length).toBeLessThanOrEqual(6);
      for (const e of seen) expect(["pointer", "key"]).toContain(String(e.kind));
      expect(events.filter((e) => e.type === "error")).toEqual([]);
      expect(s.exit).toBeUndefined();
    } finally {
      h.kill();
    }
  }, 300_000);

  test.concurrent("ax snapshot: the interactive tree, refs in order, boxes as fractions, no secret, the menu bar by root, maxNodes", async () => {
    const s = session(await binary(), scratch, ["--fake-ax"], { maxWidth: 640, fps: 5 });
    try {
      await until(() => s.events.find((e) => e.type === "ready"), "ready");
      const front = await ask(s, "ax", { op: "front" });
      expect(front).toMatchObject({ ok: true, front: { app: "Test App", bundle: "dev.ai-space.test-app", window: "Notes" } });

      const a = await ask(s, "ax", { op: "snapshot" });
      expect(a.ok).toBe(true);
      const snap = a.snapshot as { id: string; app: string; window: string; complete: boolean; refCount: number; tree: Node };
      const sid = snap.id;
      expect(sid).toMatch(/^s\d+$/);
      expect(snap).toMatchObject({ app: "Test App", window: "Notes", complete: true });
      const tree = snap.tree;
      expect(tree).toMatchObject({ role: "application", name: "Test App" });
      const [win, menubar] = tree.children!;
      expect(win).toMatchObject({ role: "window", name: "Notes", focused: true, box: [0.0521, 0.0926, 0.4167, 0.5556] });
      // Two nameless groups around Save collapse; the label (nothing to act on) is left out.
      expect(win!.children!.map((n) => [n.role, n.name])).toEqual([
        ["button", "Save"],
        ["textfield", "Title"],
        ["securetextfield", "Password"],
        ["slider", "Volume"],
        ["group", "Rows"],
        ["button", "Off screen"],
        ["button", "Disabled"],
      ]);
      const byName = Object.fromEntries(flat(tree).filter((n) => n.name).map((n) => [n.name!, n]));
      expect(byName.Save).toEqual({ role: "button", name: "Save", ref: `@${sid}:e1`, actions: ["press"], box: [0.0625, 0.1111, 0.0417, 0.0278] });
      expect(byName.Title).toMatchObject({ value: "Hello", actions: ["focus", "setValue"] });
      expect(byName.Password!.value).toBeUndefined();
      expect(byName.Volume).toMatchObject({ value: "5", actions: ["setValue", "increment", "decrement"] });
      expect(byName["Off screen"]!.box).toBeUndefined();
      expect(byName.Disabled!.enabled).toBe(false);
      expect(byName.Save!.enabled).toBeUndefined();
      // Refs in document order, one per node that can be acted on, the menu bar's last.
      const refs = flat(tree).flatMap((n) => (n.ref ? [n.ref] : []));
      expect(refs).toEqual(Array.from({ length: refs.length }, (_, i) => `@${sid}:e${i + 1}`));
      expect(snap.refCount).toBe(refs.length);
      expect(menubar).toEqual({ role: "menubar", ref: refs.at(-1) });

      const menus = await ask(s, "ax", { op: "snapshot", root: menubar!.ref });
      const mtree = (menus.snapshot as { tree: Node }).tree;
      expect(mtree.role).toBe("menubar");
      expect(mtree.ref).toBeDefined();
      // File's nameless menu collapses into its one item.
      expect(mtree.children).toMatchObject([{ role: "menubaritem", name: "File", actions: ["press"], children: [{ role: "menuitem", name: "New" }] }]);

      const all = await ask(s, "ax", { op: "snapshot", interactive: false });
      const allNodes = flat((all.snapshot as { tree: Node }).tree);
      expect(allNodes.find((n) => n.role === "statictext")).toMatchObject({ value: "Just a label" });
      expect(allNodes.filter((n) => n.role === "group").length).toBe(3);

      const cut = await ask(s, "ax", { op: "snapshot", maxNodes: 3 });
      const cutSnap = cut.snapshot as { complete: boolean; tree: Node };
      expect(cutSnap.complete).toBe(false);
      // The window's children were cut: it gets a ref with no actions, for root.
      const cutWin = cutSnap.tree.children![0]!;
      expect(cutWin.role).toBe("window");
      expect(cutWin.ref).toBeDefined();
      expect(cutWin.actions).toBeUndefined();
      const rest = await ask(s, "ax", { op: "snapshot", root: cutWin.ref });
      expect((rest.snapshot as { tree: Node }).tree.role).toBe("window");

      expect(await ask(s, "ax", { op: "snapshot", app: "Nope" })).toMatchObject({ ok: false, code: "NOT_FOUND" });
      expect(await ask(s, "ax", { op: "bogus" })).toMatchObject({ ok: false, code: "UNSUPPORTED" });
      expect(s.events.filter((e) => e.type === "error")).toEqual([]);
    } finally {
      s.h.kill();
    }
  }, 300_000);

  test.concurrent("ax act: actions on refs, a secure field refused, a gone element and an old snapshot STALE_REF", async () => {
    const s = session(await binary(), scratch, ["--fake-ax"], { maxWidth: 640, fps: 5 });
    const snapshot = async () => {
      const a = await ask(s, "ax", { op: "snapshot" });
      const nodes = flat((a.snapshot as { tree: Node }).tree);
      return Object.fromEntries(nodes.filter((n) => n.name && n.ref).map((n) => [n.name!, n.ref!]));
    };
    const act = (ref: string | undefined, action: string, value?: string) => ask(s, "ax", { op: "act", ref, action, ...(value !== undefined ? { value } : {}) });
    try {
      await until(() => s.events.find((e) => e.type === "ready"), "ready");
      const first = await snapshot();
      // focused: nothing yet (the fake's focus is the last element focused); then the secure field, no snapshot made.
      expect(await ask(s, "ax", { op: "focused" })).toMatchObject({ ok: true, focused: null });
      expect(await act(first.Password, "focus")).toMatchObject({ ok: true });
      expect(await ask(s, "ax", { op: "focused" })).toMatchObject({ ok: true, focused: { role: "securetextfield", secure: true, name: "Password" } });
      expect(await act(first.Save, "press")).toEqual(expect.objectContaining({ ok: true }));
      expect(await act(first.Title, "setValue", "World")).toMatchObject({ ok: true });
      expect(await act(first.Title, "focus")).toMatchObject({ ok: true });
      expect(await act(first.Volume, "increment")).toMatchObject({ ok: true });
      expect(await act(first.Volume, "setValue", "7")).toMatchObject({ ok: true });
      expect(await act(first.Password, "setValue", "x")).toMatchObject({ ok: false, code: "UNSUPPORTED" });
      expect(await act(first.Save, "increment")).toMatchObject({ ok: false, code: "UNSUPPORTED" });
      expect(await act(first.Save, "fly")).toMatchObject({ ok: false, code: "UNSUPPORTED" });
      expect(await act(first.Title, "setValue")).toMatchObject({ ok: false, code: "FAILED" });
      const again = await ask(s, "ax", { op: "snapshot" });
      const nodes = flat((again.snapshot as { tree: Node }).tree);
      expect(nodes.find((n) => n.name === "Title")).toMatchObject({ value: "World", focused: true });
      expect(nodes.find((n) => n.name === "Volume")).toMatchObject({ value: "7" });

      // Row 2 goes away when "Delete row 2" is pressed: its ref is stale, and it is not in the next snapshot.
      expect(await act(first["Delete row 2"], "press")).toMatchObject({ ok: true });
      expect(await act(first["Row 2"], "press")).toMatchObject({ ok: false, code: "STALE_REF" });
      expect((await snapshot())["Row 2"]).toBeUndefined();
      expect(await act("@s999:e1", "press")).toMatchObject({ ok: false, code: "STALE_REF" });
      expect(await act(undefined, "press")).toMatchObject({ ok: false, code: "STALE_REF" });

      // Four snapshots later the first one's refs are forgotten (again + 1 above, 2 more here).
      await snapshot();
      await snapshot();
      expect(await act(first.Save, "press")).toMatchObject({ ok: false, code: "STALE_REF" });
      expect(s.events.filter((e) => e.type === "error")).toEqual([]);
    } finally {
      s.h.kill();
    }
  }, 300_000);

  // docs/livedesk.md#two-pointers: an app opened or found without bringing it forward, the window at a
  // point, one app's own focus, and input posted to one pid. Fake apps and made-up pids: with
  // --test-input nothing is posted, the helper only says what would have gone.
  test.concurrent("background acting: ready offers targetedInput; open, at, front's pid, focused by pid, post; select and confirm", async () => {
    const s = session(await binary(), scratch, ["--fake-ax", "--test-input"], { maxWidth: 640, fps: 5 });
    const plain = session(await binary(), scratch, ["--fake-ax"], { maxWidth: 640, fps: 5 });
    try {
      const ready = await until(() => s.events.find((e) => e.type === "ready"), "ready");
      expect(ready.targetedInput).toBe(true);
      expect((await until(() => plain.events.find((e) => e.type === "ready"), "ready")).targetedInput).toBe(false);

      expect(await ask(s, "ax", { op: "front" })).toMatchObject({ ok: true, front: { app: "Test App", pid: 4242 } });
      expect(await ask(s, "ax", { op: "open", app: "test app" })).toMatchObject({ ok: true, front: { app: "Test App", bundle: "dev.ai-space.test-app", window: "Notes" }, pid: 4242, launched: false, windows: 1 });
      expect(await ask(s, "ax", { op: "open", app: "dev.ai-space.slow-app" })).toMatchObject({ ok: true, pid: 4243 });
      expect(await ask(s, "ax", { op: "open", app: "Nope" })).toMatchObject({ ok: false, code: "NOT_FOUND" });
      expect(await ask(s, "ax", { op: "open", app: "" })).toMatchObject({ ok: false, code: "NOT_FOUND" });
      // Test App's window is 100,100 800x600 of 1920x1080.
      expect(await ask(s, "ax", { op: "at", x: 0.25, y: 0.25 })).toMatchObject({ ok: true, at: { pid: 4242, app: "Test App", title: "Notes" } });
      expect(await ask(s, "ax", { op: "at", x: 0.9, y: 0.9 })).toMatchObject({ ok: true, at: null });

      const a = await ask(s, "ax", { op: "snapshot" });
      const nodes = flat((a.snapshot as { tree: Node }).tree);
      const byName = Object.fromEntries(nodes.filter((n) => n.name).map((n) => [n.name!, n]));
      expect(byName["Row 1"]).toMatchObject({ role: "row", actions: ["press", "select"] });
      expect(byName["Off screen"]!.actions).toEqual(["press", "confirm"]);
      const act = (ref: string | undefined, action: string) => ask(s, "ax", { op: "act", ref, action });
      expect(await act(byName["Row 1"]!.ref, "select")).toMatchObject({ ok: true });
      expect(await act(byName["Off screen"]!.ref, "confirm")).toMatchObject({ ok: true });
      expect(await act(byName.Save!.ref, "select")).toMatchObject({ ok: false, code: "UNSUPPORTED" });
      expect(await act(byName.Save!.ref, "raise")).toMatchObject({ ok: false, code: "UNSUPPORTED" });

      // One app's own focus: Test App's is the field focused last; another pid's is nothing here.
      expect(await act(byName.Title!.ref, "focus")).toMatchObject({ ok: true });
      expect(await ask(s, "ax", { op: "focused", pid: 4242 })).toMatchObject({ ok: true, focused: { role: "textfield", name: "Title" } });
      expect(await ask(s, "ax", { op: "focused", pid: 4243 })).toMatchObject({ ok: true, focused: null });

      const cursorAt = s.events.filter((e) => e.type === "cursorAt").length;
      s.h.send({ type: "post", pid: 4242, input: { type: "pointer", x: 0.25, y: 0.25, buttons: 1 } });
      const posted = await until(() => s.events.find((e) => e.type === "posted"), "posted");
      expect(posted).toEqual({ type: "posted", pid: 4242, input: { type: "pointer", x: 0.25, y: 0.25, buttons: 1 } });
      // The helper without input posts nothing and says nothing.
      plain.h.send({ type: "post", pid: 4242, input: { type: "key", code: "Enter", key: "Enter", down: true } });
      await Bun.sleep(300);
      expect(plain.events.filter((e) => e.type === "posted")).toEqual([]);
      expect(s.events.filter((e) => e.type === "cursorAt").length).toBe(cursorAt);
      expect([...s.events, ...plain.events].filter((e) => e.type === "error")).toEqual([]);
    } finally {
      s.h.kill();
      plain.h.kill();
    }
  }, 300_000);

  // docs/livedesk.md#two-pointers: the click ladder in a fake Chromium browser whose web content is in the
  // tree only once it was asked for: `press_at` presses a native control and only locates a web element,
  // `find_named` finds an element by its name near a point, `click` answers for the private and borrow
  // rungs without posting anything. No real app is hit-tested, pressed or clicked.
  test.concurrent("press_at, find_named, click: native pressed, web located, a canvas NOT_FOUND; by name near a point; the rungs; the web tree asked for and released", async () => {
    const s = session(await binary(), scratch, ["--fake-ax", "--test-input"], { maxWidth: 640, fps: 5 });
    // Test Browser's window is 1000,100 800x700 of 1920x1080: fractions of those points.
    const at = (x: number, y: number) => ({ x: x / 1920, y: y / 1080 });
    const press = (x: number, y: number, pid = 4244) => ask(s, "ax", { op: "press_at", pid, ...at(x, y) });
    try {
      await until(() => s.events.find((e) => e.type === "ready"), "ready");
      expect(await ask(s, "ax", { op: "at", ...at(1200, 300) })).toMatchObject({ ok: true, at: { pid: 4244, app: "Test Browser" } });
      // In the page nothing is pressed (Chromium's AXPress reports success and runs no click handler): the
      // element is located, the link around its text.
      expect(await press(1200, 212)).toMatchObject({ ok: true, pressed: { role: "link", name: "Show 70 posts", action: "locate", web: true, hit: 'statictext "Show 70 posts"', box: [1100 / 1920, 200 / 1080, 300 / 1920, 30 / 1080].map((v) => Math.round(v * 10000) / 10000) } });
      expect(await press(1030, 435)).toMatchObject({ ok: true, pressed: { role: "button", name: "Like", action: "locate", web: true } });
      expect(await press(1300, 520)).toMatchObject({ ok: true, pressed: { role: "textfield", name: "Post text", action: "locate" } });
      // Located, not focused.
      expect(await ask(s, "ax", { op: "focused", pid: 4244 })).toMatchObject({ ok: true, focused: null });
      const secret = await press(1300, 575);
      expect(secret).toMatchObject({ ok: true, pressed: { role: "securetextfield", name: "Password", action: "locate" } });
      expect(JSON.stringify(secret)).not.toContain("hunter2");
      const canvas = await press(1300, 700);
      expect(canvas).toMatchObject({ ok: false, code: "NOT_FOUND" });
      expect(String(canvas.message)).toContain('group "Canvas"');
      expect(await press(1600, 515)).toMatchObject({ ok: false, code: "FAILED" });
      // The browser's own toolbar is native: pressed.
      expect(await press(1020, 120)).toMatchObject({ ok: true, pressed: { role: "button", name: "Back", action: "press" } });
      expect(await press(1300, 120)).toMatchObject({ ok: true, pressed: { role: "textfield", action: "focus" } });
      // Test App: its Save button, and nothing of Test Browser's at Test App's points.
      expect(await press(140, 135, 4242)).toMatchObject({ ok: true, pressed: { role: "button", name: "Save" } });
      expect(await press(1200, 212, 4242)).toMatchObject({ ok: false, code: "NOT_FOUND" });
      expect(await press(1200, 212, 0)).toMatchObject({ ok: false, code: "NOT_FOUND" });

      // The snapshot of the browser holds the page: links and buttons with refs, nothing below the fold,
      // no element listed only for Chromium's show-menu.
      const snap = await ask(s, "ax", { op: "snapshot", app: "Test Browser" });
      const nodes = flat((snap.snapshot as { tree: Node }).tree);
      const web = nodes.find((n) => n.role === "webarea");
      expect(web).toBeDefined();
      expect(flat(web!).map((n) => [n.role, n.name])).toEqual([
        ["webarea", "Home / X"],
        ["link", "Show 70 posts"],
        ["button", "Like"],
        ["textfield", "Post text"],
        ["button", "Disabled post"],
        ["securetextfield", "Password"],
      ]);
      expect(nodes.find((n) => n.name === "Show 70 posts")).toMatchObject({ actions: ["press", "showMenu", "scrollTo"], ref: expect.any(String) });

      // Released: the page is gone from the tree until it is asked for again.
      expect(await ask(s, "ax", { op: "release" })).toMatchObject({ ok: true, released: 1 });
      expect(await ask(s, "ax", { op: "release" })).toMatchObject({ ok: true, released: 0 });
      expect(await press(1200, 212)).toMatchObject({ ok: true, pressed: { name: "Show 70 posts" } });

      // By name near a point: the link (not its text) though the point is a little off; case and quotes do not matter.
      const find = (x: number, y: number, name: string, pid = 4244) => ask(s, "ax", { op: "find_named", pid, name, ...at(x, y) });
      expect(await find(1180, 240, "show 70 Posts")).toMatchObject({ ok: true, found: { role: "link", name: "Show 70 posts", web: true, distance: 10 } });
      expect(await find(1200, 300, '"Like"')).toMatchObject({ ok: true, found: { role: "button", name: "Like" } });
      expect(await find(1020, 120, "Back")).toMatchObject({ ok: true, found: { role: "button", name: "Back", distance: 0 } });
      expect((await find(1020, 120, "Back")).found).not.toHaveProperty("web");
      // Too far, or no such name: refused, saying what is at the point (and where the far one is).
      const far = await find(1300, 700, "Show 70 posts");
      expect(far).toMatchObject({ ok: false, code: "NOT_FOUND" });
      expect(String(far.message)).toContain('the point is on group "Canvas"');
      expect(String(far.message)).toContain("elsewhere, at 651 199");
      const none = await find(1300, 700, "Post a reply");
      expect(String(none.message)).toContain('no element named "Post a reply" near there');
      expect(String(none.message)).not.toContain("elsewhere");
      // Below the fold: not on the screenshot.
      expect(await find(1200, 790, "Far below")).toMatchObject({ ok: false, code: "NOT_FOUND" });
      expect(JSON.stringify(await find(1300, 575, "Password"))).not.toContain("hunter2");

      // The rungs: answered, nothing posted. The private one onto the window at the point; the borrowed
      // pointer only onto the app in front whose window is on top there.
      const click = (x: number, y: number, road: string, pid = 4244) => ask(s, "ax", { op: "click", pid, road, ...at(x, y) });
      expect(await click(1200, 212, "private")).toMatchObject({ ok: true, clicked: { rung: "private", window: 3 } });
      expect(await click(1200, 212, "borrow")).toMatchObject({ ok: true, clicked: { rung: "borrow", restored: true } });
      const covered = await click(1200, 212, "borrow", 4242);
      expect(covered).toMatchObject({ ok: false, code: "COVERED" });
      expect(String(covered.message)).toContain("Test Browser's window is on top there");
      expect(await click(1200, 212, "private", 4242)).toMatchObject({ ok: false, code: "COVERED" });
      expect(await click(1200, 212, "sideways")).toMatchObject({ ok: false, code: "UNSUPPORTED" });
      expect(s.events.filter((e) => e.type === "posted")).toEqual([]);
      expect(s.events.filter((e) => e.type === "error")).toEqual([]);
    } finally {
      s.h.kill();
    }
  }, 300_000);

  // docs/livedesk.md#two-pointers ("by request"): system-level actions. Only the fake apps' state changes
  // (--fake-ax): no app on this Mac is hidden, activated, moved or quit; the plain test pattern offers none.
  test.concurrent("desk: ready.desk; each action on the fake apps, read back; window actions need the grant; none without fake apps", async () => {
    const s = session(await binary(), scratch, ["--fake-ax"], { maxWidth: 640, fps: 5 });
    const denied = session(await binary(), scratch, ["--fake-ax-denied"], { maxWidth: 640, fps: 5 });
    const bare = session(await binary(), scratch, [], { maxWidth: 640, fps: 5 });
    const desk = (x: ReturnType<typeof session>, action: string, more: Record<string, unknown> = {}) => ask(x, "ax", { op: "desk", action, ...more });
    try {
      const ready = await until(() => s.events.find((e) => e.type === "ready"), "ready");
      expect(ready.desk).toEqual(["show_desktop", "activate", "hide", "unhide", "minimize", "unminimize", "fullscreen", "exit_fullscreen", "place", "close_window", "quit"]);
      expect(await desk(s, "show_desktop")).toMatchObject({ ok: true, changed: true, hidden: ["Test App", "Slow App", "Test Browser"] });
      expect(await desk(s, "show_desktop")).toMatchObject({ ok: true, changed: false, hidden: [] });
      expect(await desk(s, "unhide", { app: "test app" })).toMatchObject({ ok: true, front: { app: "Test App", bundle: "dev.ai-space.test-app" }, pid: 4242, changed: true });
      expect(await desk(s, "activate", { app: "dev.ai-space.slow-app" })).toMatchObject({ ok: true, pid: 4243, changed: true });
      // No app named: the one in front, which is Slow App now.
      expect(await desk(s, "hide")).toMatchObject({ ok: true, pid: 4243, changed: true });
      expect(await desk(s, "hide", { app: "Slow App" })).toMatchObject({ ok: true, changed: false });
      expect(await desk(s, "minimize", { app: "Test App" })).toMatchObject({ ok: true, changed: true });
      expect(await desk(s, "minimize", { app: "Test App" })).toMatchObject({ ok: true, changed: false });
      expect(await desk(s, "unminimize", { app: "Test App" })).toMatchObject({ ok: true, changed: true });
      expect(await desk(s, "fullscreen", { app: "Test App" })).toMatchObject({ ok: true, changed: true });
      expect(await desk(s, "exit_fullscreen", { app: "Test App" })).toMatchObject({ ok: true, changed: true });
      expect(await desk(s, "place", { app: "Test App", place: "left" })).toMatchObject({ ok: true, changed: true });
      expect(await desk(s, "place", { app: "Test App", place: "left" })).toMatchObject({ ok: true, changed: false });
      expect(await desk(s, "place", { app: "Test App", place: "diagonal" })).toMatchObject({ ok: false, code: "FAILED" });
      expect(await desk(s, "close_window", { app: "Test App" })).toMatchObject({ ok: true, changed: true });
      expect(await desk(s, "quit", { app: "Slow App" })).toMatchObject({ ok: true, changed: true });
      expect(await desk(s, "unhide", { app: "Slow App" })).toMatchObject({ ok: false, code: "NOT_FOUND" });
      expect(await desk(s, "activate", { app: "Nope" })).toMatchObject({ ok: false, code: "NOT_FOUND" });
      expect(await desk(s, "fly")).toMatchObject({ ok: false, code: "UNSUPPORTED" });

      // Without the grant: the app-level actions still go, the window actions say NO_PERMISSION.
      await until(() => denied.events.find((e) => e.type === "ready"), "ready without the grant");
      expect(await desk(denied, "hide", { app: "Test App" })).toMatchObject({ ok: true, changed: true });
      for (const action of ["minimize", "place", "close_window"]) expect(await desk(denied, action, { app: "Test App", place: "left" })).toMatchObject({ ok: false, code: "NO_PERMISSION" });

      // The test pattern without fake apps offers none and does none: this Mac's real apps stay as they are.
      expect((await until(() => bare.events.find((e) => e.type === "ready"), "ready")).desk).toEqual([]);
      expect(await desk(bare, "show_desktop")).toMatchObject({ ok: false, code: "UNSUPPORTED" });
      expect([...s.events, ...denied.events, ...bare.events].filter((e) => e.type === "error")).toEqual([]);
    } finally {
      s.h.kill();
      denied.h.kill();
      bare.h.kill();
    }
  }, 300_000);

  test.concurrent("ax: a slow app runs into the deadline while frames keep coming (cut, complete: false); no grant answers NO_PERMISSION", async () => {
    const s = session(await binary(), scratch, ["--fake-ax"], { maxWidth: 640, fps: 10 });
    const denied = session(await binary(), scratch, ["--fake-ax-denied"], { maxWidth: 640, fps: 5 });
    try {
      await until(() => s.events.find((e) => e.type === "ready"), "ready");
      await until(() => s.frames.length >= 2, "the first frames");
      const started = Date.now();
      const pending = ask(s, "ax", { op: "snapshot", app: "Slow App" }, 10_000);
      await Bun.sleep(500);
      const mark = s.frames.length;
      await Bun.sleep(2000);
      // The capture does not wait for the accessibility tree.
      expect(s.frames.length - mark).toBeGreaterThanOrEqual(10);
      // Cut at the deadline, not lost: what was read is answered, the rest is for root.
      const late = await pending;
      expect(late).toMatchObject({ ok: true, snapshot: { complete: false } });
      const lateWin = (late.snapshot as { tree: Node }).tree.children![0]!;
      expect(lateWin.ref).toBeDefined();
      expect(lateWin.children!.length).toBeLessThan(12);
      expect(Date.now() - started).toBeLessThan(6000);
      // The queue is free again.
      expect(await ask(s, "ax", { op: "front" })).toMatchObject({ ok: true });

      const ready = await until(() => denied.events.find((e) => e.type === "ready"), "ready without the grant");
      expect(ready.ax).toBe(false);
      for (const op of ["snapshot", "act", "focused"]) {
        expect(await ask(denied, "ax", { op, ref: "@s1:e1", action: "press" })).toMatchObject({ ok: false, code: "NO_PERMISSION" });
      }
      // The app in front comes from the window list, which needs no grant; its window's title does.
      const front = await ask(denied, "ax", { op: "front" });
      expect(front).toMatchObject({ ok: true, front: { app: "Test App", bundle: "dev.ai-space.test-app" } });
      expect((front.front as Record<string, unknown>).window).toBeUndefined();
    } finally {
      s.h.kill();
      denied.h.kill();
    }
  }, 300_000);

  test.concurrent("ax front on this Mac, read only: the app in front within a second, with or without Accessibility", async () => {
    const s = session(await binary(), scratch, [], { maxWidth: 640, fps: 5 });
    try {
      await until(() => s.events.find((e) => e.type === "ready"), "ready");
      // From the window list, accessibility asked with a short timeout: a slow app in front or no grant
      // never makes it time out. NOT_FOUND only on a Mac with no app window on screen (a bare CI runner).
      for (let i = 0; i < 3; i++) {
        const started = Date.now();
        const front = await ask(s, "ax", { op: "front" }, 3000);
        expect(Date.now() - started).toBeLessThan(1000);
        if (front.ok) expect(front).toMatchObject({ front: { app: expect.any(String) } });
        else expect(front).toMatchObject({ ok: false, code: "NOT_FOUND" });
      }
    } finally {
      s.h.kill();
    }
  }, 300_000);

  test.concurrent("sources: the list, a switch to a window and back, a window that closes, an unknown id", async () => {
    const listed = Bun.spawnSync([await binary(), "--test-pattern", "--fake-sources", "--list-sources"]);
    const list = JSON.parse(listed.stdout.toString().trim()) as Record<string, unknown>;
    expect(list).toEqual({
      type: "sources",
      displays: [
        { id: 1, name: "Test Display", width: 1920, height: 1080, pixelWidth: 1920, pixelHeight: 1080, main: true },
        { id: 2, name: "Test Retina", width: 1440, height: 900, pixelWidth: 2880, pixelHeight: 1800, main: false },
      ],
      windows: [
        { id: 101, app: "Test App", title: "Notes", width: 800, height: 600, onScreen: true },
        { id: 102, app: "Test App", title: "Closes soon", width: 640, height: 480, onScreen: true },
      ],
    });

    const s = session(await binary(), scratch, ["--fake-sources", "--window", "101"]);
    const { frames, events, h } = s;
    const sourceEvent = async (send: Record<string, unknown>, what: string, ms = 8000) => {
      const mark = events.length;
      h.send(send);
      const e = await until(() => events.slice(mark).find((x) => x.type === "source"), what, ms);
      // The first frame after the event is a keyframe of the new size (the old size's frames come before it).
      const k = await until(() => frames.slice(s.framesBefore.get(e)).find((f) => f.branch === 1), `a frame after ${what}`);
      expect(k.key).toBe(true);
      return { e, size: spsSize(k.data) };
    };
    try {
      const ready = await until(() => events.find((e) => e.type === "ready"), "ready");
      expect(ready).toMatchObject({ window: 101, width: 800, height: 600, sourceWidth: 800, sourceHeight: 600 });
      expect(ready.display).toBeUndefined();

      let mark = events.length;
      h.send({ type: "sources" });
      const answer = await until(() => events.slice(mark).find((e) => e.type === "sources"), "the sources event");
      expect(answer).toEqual(list);

      let r = await sourceEvent({ type: "source", display: 2 }, "a switch to display 2");
      expect(r.e).toEqual({ type: "source", display: 2, width: 1280, height: 800, sourceWidth: 2880, sourceHeight: 1800 });
      expect(r.size).toMatchObject({ width: 1280, height: 800 });

      r = await sourceEvent({ type: "source", window: 999 }, "a switch to a window that is not there");
      expect(r.e).toEqual({ type: "source", display: 1, width: 1280, height: 720, sourceWidth: 1920, sourceHeight: 1080, reason: "no window 999" });

      r = await sourceEvent({ type: "source", window: 102 }, "a switch to window 102");
      expect(r.e).toEqual({ type: "source", window: 102, width: 640, height: 480, sourceWidth: 640, sourceHeight: 480 });
      expect(r.size).toMatchObject({ width: 640, height: 480 });
      mark = events.length;
      const closed = await until(() => events.slice(mark).find((e) => e.type === "source"), "the window closing", 5000);
      expect(closed).toEqual({ type: "source", display: 1, width: 1280, height: 720, sourceWidth: 1920, sourceHeight: 1080, reason: "window closed" });

      // Not a session end: frames go on, nothing was an error.
      const fmark = frames.length;
      await until(() => frames.length > fmark + 2, "frames after the fallback");
      expect(events.filter((e) => e.type === "error")).toEqual([]);
      expect(s.exit).toBeUndefined();
    } finally {
      h.kill();
    }
  }, 300_000);
});

test("a signing identity with & < > is read back from the plist as it was written", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-plist-"));
  try {
    const sign = "Developer ID Application: A & B <C> (TEAM)";
    await Bun.write(join(dir, "Contents", "Info.plist"), infoPlist("v1", sign));
    expect(await bundleInfo(dir)).toEqual({ version: "v1", sign });
  } finally {
    await removeTemp(dir);
  }
});
