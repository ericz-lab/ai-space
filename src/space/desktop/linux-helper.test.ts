import { describe, expect, test } from "bun:test";
import { join } from "node:path";

// The Linux helper's own functions against real GStreamer elements; only where they are installed.
const PYTHON = "/usr/bin/python3";
const needs = 'import gi; gi.require_version("Gst", "1.0"); from gi.repository import Gst; Gst.init(None); import sys; sys.exit(0 if Gst.ElementFactory.find("x264enc") else 1)';
const hasGst = process.platform === "linux" && Bun.spawnSync([PYTHON, "-c", needs], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;

describe.if(hasGst)("the Linux helper's pipeline", () => {
  test("a keyframe asked for comes, though the encoder makes none by itself", () => {
    const script = `
import sys, time
sys.path.insert(0, ${JSON.stringify(join(import.meta.dir))})
import linux_helper as h
from gi.repository import Gst
Gst.init(None)
pipe = Gst.parse_launch(h.pipeline_text("videotestsrc is-live=true", 320, 200, "x264enc", 30, 500))
keys = []
def on(sink):
    buf = sink.emit("pull-sample").get_buffer()
    keys.append(not buf.has_flags(Gst.BufferFlags.DELTA_UNIT))
    return Gst.FlowReturn.OK
pipe.get_by_name("vsink").connect("new-sample", on)
pipe.get_by_name("vvalve").set_property("drop", False)
pipe.set_state(Gst.State.PLAYING)
def wait(n, count):
    end = time.monotonic() + 5
    while count() < n and time.monotonic() < end: time.sleep(0.02)
wait(5, lambda: len(keys))
before = keys.count(True)
sent = h.force_keyframe(pipe)
wait(before + 1, lambda: keys.count(True))
print(before, sent, keys.count(True))
pipe.set_state(Gst.State.NULL)
`;
    const r = Bun.spawnSync([PYTHON, "-c", script], { stdout: "pipe", stderr: "pipe" });
    expect(r.stdout.toString().trim()).toBe("1 True 2");
  });
});
