/**
 * A stand-in for linux_helper.py in tests (desktop.test.ts): the same record stream and stdin lines,
 * no screen. It announces itself, then sends a frame every 20 ms of the current mode (an H.264-looking
 * keyframe first, then deltas; or a "JPEG"), honours hold/go/mode/keyframe and the `fps` cap, takes
 * `bitrate` and `text` as the real one does (nothing to encode or type here), and writes every stdin line
 * to FAKE_HELPER_LOG so a test can see what reached it. FAKE_HELPER_FAIL makes it exit with an error;
 * FAKE_HELPER_SOURCE ("2880x1800") is the screen's own size it reports, 1280x720 by default.
 */
import { appendFileSync } from "node:fs";

const log = process.env.FAKE_HELPER_LOG;
const args = process.argv.slice(2);
const arg = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
let mode = arg("--mode") === "pictures" ? "pictures" : "video";
const encoder = arg("--encoder");
const size = Number(process.env.FAKE_HELPER_FRAME ?? 2000);
const [sourceWidth, sourceHeight] = (process.env.FAKE_HELPER_SOURCE ?? "1280x720").split("x").map(Number);

const out = (kind: number, payload: Uint8Array) => {
  const head = new Uint8Array(5);
  new DataView(head.buffer).setUint8(0, kind);
  new DataView(head.buffer).setUint32(1, payload.length);
  process.stdout.write(head);
  process.stdout.write(payload);
};
const event = (o: unknown) => out(2, new TextEncoder().encode(JSON.stringify(o)));

if (process.env.FAKE_HELPER_FAIL) {
  event({ type: "error", error: process.env.FAKE_HELPER_FAIL });
  process.exit(2);
}

if (log) appendFileSync(log, JSON.stringify({ type: "args", args }) + "\n");
event({ type: "ready", mode, width: 1280, height: 720, encoder: encoder ?? null, modes: encoder ? ["video", "pictures"] : ["pictures"], input: !args.includes("--view-only"), source: "fake", sourceWidth, sourceHeight, args });

let held = false;
let key = true;
/** The `fps` cap: at most one frame per 1000/fps ms (0 = the fake's own pace). */
let gapMs = 0;
let last = 0;
setInterval(() => {
  if (held) return;
  const now = Date.now();
  if (gapMs && now - last < gapMs * 0.9) return;
  last = now;
  const branch = mode === "video" ? 1 : 2;
  const isKey = branch === 2 || key;
  key = false;
  const body = new Uint8Array(10 + size);
  const v = new DataView(body.buffer);
  v.setUint8(0, branch);
  v.setUint8(1, isKey ? 1 : 0);
  v.setFloat64(2, Date.now());
  // SPS of constrained baseline level 3.1 at the start of a keyframe: 00 00 00 01 67 42 E0 1F.
  if (branch === 1 && isKey) body.set([0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f], 10);
  out(1, body);
}, 20);

let pending = "";
process.stdin.on("data", (d) => {
  pending += d.toString();
  let i: number;
  while ((i = pending.indexOf("\n")) >= 0) {
    const line = pending.slice(0, i);
    pending = pending.slice(i + 1);
    if (log) appendFileSync(log, line + "\n");
    const m = JSON.parse(line) as { type: string; mode?: string; fps?: number };
    // `bitrate` and `text` need nothing here: the log above is what a test asserts on.
    if (m.type === "hold") held = true;
    else if (m.type === "go") held = false;
    else if (m.type === "keyframe") key = true;
    else if (m.type === "fps" && typeof m.fps === "number" && m.fps > 0) gapMs = 1000 / m.fps;
    else if (m.type === "mode" && m.mode) {
      mode = m.mode;
      key = true;
      event({ type: "mode", mode });
    } else if (m.type === "quit") process.exit(0);
  }
});
process.stdin.on("end", () => process.exit(0));
