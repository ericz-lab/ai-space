import { describe, expect, test } from "bun:test";
import { join } from "node:path";

// The Linux helper's own functions against real GStreamer elements; only where they are installed.
const PYTHON = process.platform === "linux" ? "/usr/bin/python3" : (Bun.which("python3") ?? "");
const needs = 'import gi; gi.require_version("Gst", "1.0"); from gi.repository import Gst; Gst.init(None); import sys; sys.exit(0 if Gst.ElementFactory.find("x264enc") else 1)';
const hasGst = PYTHON !== "" && Bun.spawnSync([PYTHON, "-c", needs], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;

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

  test("on a screen at rest the last change is sent though it came too soon or while held, and a keyframe comes", () => {
    const script = `
import sys, time
sys.path.insert(0, ${JSON.stringify(join(import.meta.dir))})
import linux_helper as h
from gi.repository import GLib, Gst
Gst.init(None)
# As a compositor's stream says it: any rate up to a most (with neither, x264enc keeps one frame back).
src = "appsrc name=cap is-live=true format=time do-timestamp=true caps=video/x-raw,format=GRAY8,width=320,height=200,framerate=0/1,max-framerate=60/1"
pipe = Gst.parse_launch(h.pipeline_text(src, 320, 200, "x264enc", 30, 500))
got = []
def on(sink):
    got.append(not sink.emit("pull-sample").get_buffer().has_flags(Gst.BufferFlags.DELTA_UNIT))
    return Gst.FlowReturn.OK
pipe.get_by_name("vsink").connect("new-sample", on)
hold = pipe.get_by_name("hold")
snapper = h.Snapper(hold.get_static_pad("sink"))
again = h.Resender(pipe, snapper)
again.pace = pace = h.Pace(2)
h.limit_rate(pipe.get_by_name("vrate"), pace, again.look)
pipe.get_by_name("vvalve").set_property("drop", False)
pipe.set_state(Gst.State.PLAYING)
loop = GLib.MainLoop()
def turn(ms):
    GLib.timeout_add(ms, loop.quit)
    loop.run()
def screen(level):
    pipe.get_by_name("cap").emit("push-buffer", Gst.Buffer.new_wrapped(bytes([level]) * 64000))
counts = []
def count():
    counts.append(len(got))
screen(0); turn(200); count()
screen(200); turn(200); count()   # too soon at 2 a second: dropped
turn(600); count()                # sent once the gap passed
turn(700); count()                # and only once
hold.set_property("drop", True); screen(90); turn(700); count()
hold.set_property("drop", False); again.look(); turn(200); count()
h.force_keyframe(pipe); pace.want = True; again.look(); turn(200); count()
print(counts, got)
pipe.set_state(Gst.State.NULL)
`;
    const r = Bun.spawnSync([PYTHON, "-c", script], { stdout: "pipe", stderr: "pipe" });
    expect(r.stdout.toString().trim()).toBe("[1, 1, 2, 2, 2, 3, 4] [True, False, False, True]");
  });

  test("Caps Lock: a viewer's state is set, an older viewer's press goes through as the key", () => {
    const script = `
import sys
sys.path.insert(0, ${JSON.stringify(join(import.meta.dir))})
import linux_helper as h
keys = []
class Screen:
    devices = 3
    size = None
    on = False
    def caps_on(self): return self.on
    def keycode(self, code, down):
        keys.append([code, down])
        if down: self.on = not self.on
i = h.Input(Screen(), False)
def key(down, **more): i.handle({"type": "key", "code": "CapsLock", "key": "", "down": down, **more})
key(True, caps=True); key(False)
print(keys); keys.clear()
key(False, caps=False); key(False, caps=False)
print(keys); keys.clear()
key(True); key(False)
print(keys, i.portal.on)
`;
    const r = Bun.spawnSync([PYTHON, "-c", script], { stdout: "pipe", stderr: "pipe" });
    expect(r.stdout.toString().trim().split("\n")).toEqual(["[[58, True], [58, False]]", "[[58, True], [58, False]]", "[[58, True], [58, False]] True"]);
  });

  test("a source's size is read before it runs; one that leaves it open has none", () => {
    const script = `
import sys
sys.path.insert(0, ${JSON.stringify(join(import.meta.dir))})
import linux_helper as h
from gi.repository import Gst
Gst.init(None)
open_ = Gst.ElementFactory.make("videotestsrc")
fixed = Gst.ElementFactory.make("multifilesrc")
fixed.set_property("caps", Gst.Caps.from_string("video/x-raw,format=BGRx,width=2560,height=1600,framerate=30/1"))
print(h.source_size(open_), h.source_size(fixed), h.source_size(Gst.ElementFactory.make("fakesrc")))
`;
    const r = Bun.spawnSync([PYTHON, "-c", script], { stdout: "pipe", stderr: "pipe" });
    expect(r.stdout.toString().trim()).toBe("None (2560, 1600) None");
  });
});
