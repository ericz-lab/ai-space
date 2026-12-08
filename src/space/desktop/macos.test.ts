import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTemp } from "../testing.ts";
import { type HelperHandle, probeHost, startHelper } from "./helper.ts";
import { MACOS_HELPER_SOURCE, findSwiftc, helperBinary, runProbe } from "./macos.ts";
import { codecFromAnnexB } from "./protocol.ts";

// The macOS helper itself, compiled with swiftc and driven with its test pattern: the same encoder,
// Annex B rewriting, JPEG branch and controls as a real session, with no screen permission needed.
// The binary is kept in one directory under the system's temp folder, so a rerun skips the compile.

const MAC = process.platform === "darwin" && Boolean(findSwiftc());
const CACHE = join(tmpdir(), "ai-space-desktop-test-helper");
const FFPROBE = ["/opt/homebrew/bin/ffprobe", "/usr/local/bin/ffprobe"].find((p) => existsSync(p)) ?? Bun.which("ffprobe");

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

async function until<T>(probe: () => T | undefined | false, what: string, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = probe();
    if (v) return v;
    await Bun.sleep(20);
  }
  throw new Error(`timed out waiting for ${what}`);
}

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

  test("--probe answers the permissions and the display as one JSON line", async () => {
    const r = await runProbe(await binary());
    expect(typeof r.screen).toBe("boolean");
    expect(typeof r.input).toBe("boolean");
    expect(r.displays).toBeGreaterThanOrEqual(0);
    expect(typeof r.width).toBe("number");
  }, 300_000);

  test("probeHost on darwin: ScreenCaptureKit and VideoToolbox, capture as Screen Recording allows", async () => {
    const r = await runProbe(await binary());
    const p = await probeHost("darwin", process.env, { cacheDir: CACHE, requestPermissions: false });
    expect(p.source).toBe("screencapturekit");
    expect(p.encoder).toBe("videotoolbox");
    expect(p.capture).toBe(Boolean(r.screen && r.displays));
    if (!r.screen) expect(p.missing.join(" ")).toContain("Screen Recording");
  }, 300_000);

  test("one build for concurrent callers, older builds removed, no swiftc said in words", async () => {
    const dir = join(scratch, "cache");
    const src = join(scratch, "helper.swift");
    writeFileSync(src, (await Bun.file(MACOS_HELPER_SOURCE).text()) + "\n// another hash\n");
    await Bun.write(join(dir, "macos-helper-0000000000000000"), "stale");
    const [a, b] = await Promise.all([helperBinary(dir, { source: src }), helperBinary(dir, { source: src })]);
    expect("path" in a && "path" in b && a.path === b.path).toBe(true);
    expect(existsSync(join(dir, "macos-helper-0000000000000000"))).toBe(false);
    const none = await helperBinary(join(scratch, "none"), { source: src, swiftc: "" });
    expect(none).toEqual({ missing: "the Swift compiler (xcode-select --install)" });
  }, 300_000);

  test("test pattern: keyframes, deltas, hold and go, bitrate, pictures and back, quit", async () => {
    const frames: Got[] = [];
    const events: Record<string, unknown>[] = [];
    let exit: number | null | undefined;
    const h: HelperHandle = startHelper({
      argv: [await binary(), "--test-pattern"],
      tokenFile: join(scratch, "token"),
      mode: "video",
      encoder: "videotoolbox",
      maxWidth: 1280,
      fps: 15,
      bitrateKbps: 1500,
      viewOnly: false,
      onFrame: (branch, key, time, data) => frames.push({ branch, key, time, data, at: Date.now() }),
      onEvent: (e) => events.push(e),
      onExit: (code) => {
        exit = code;
      },
    });
    try {
      const ready = await until(() => events.find((e) => e.type === "ready"), "ready");
      expect(ready).toMatchObject({ mode: "video", width: 1280, height: 720, encoder: "videotoolbox", modes: ["video", "pictures"], input: false });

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
      await until(() => exit !== undefined, "the helper's exit");
      expect(exit).toBe(0);

      if (FFPROBE) {
        const p = Bun.spawnSync([FFPROBE, "-v", "error", "-show_entries", "stream=codec_name,width,height,has_b_frames", "-of", "json", clip]);
        const s = (JSON.parse(p.stdout.toString()) as { streams: Record<string, unknown>[] }).streams[0];
        expect(s).toMatchObject({ codec_name: "h264", width: 1280, height: 720, has_b_frames: 0 });
      }
    } finally {
      h.kill();
    }
  }, 300_000);
});
