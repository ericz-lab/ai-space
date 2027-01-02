import { describe, expect, test } from "bun:test";
import { join } from "node:path";

// linux_rules.py, the Linux helper's decisions, under any Python 3: a clock that stands still until told.
const PYTHON = Bun.which("python3");
const DRIVER = `
import json, sys
sys.path.insert(0, ${JSON.stringify(join(import.meta.dir))})
import linux_rules as r
out = []
`;

function py(code: string): unknown {
  const p = Bun.spawnSync([PYTHON!, "-c", `${DRIVER}${code}\nprint(json.dumps(out))`], { stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(p.stderr.toString());
  return JSON.parse(p.stdout.toString());
}

describe.if(PYTHON !== null)("the Linux helper's rules", () => {
  test("a frame dropped for the rate is owed until it, or a newer one, went", () => {
    const got = py(`
t = [10.0]
p = r.Pace(2, now=lambda: t[0])
out.append([p.wait(None), p.take("a"), p.wait("a")])
t[0] = 10.1
out.append([p.take("b"), round(p.wait("b"), 3)])
t[0] = 10.6
out.append([p.wait("b"), p.take("b"), p.wait("b")])
`);
    expect(got).toEqual([[null, true, null], [false, 0.45], [0, true, null]]);
  });

  test("a page that shows again has the dropped frame at once: a faster rate shortens the wait, a keyframe ends it", () => {
    const got = py(`
t = [10.0]
p = r.Pace(2, now=lambda: t[0])
p.take("a")
t[0] = 10.1
p.take("b")
p.set_fps(30)
out.append(p.wait("b"))
p.set_fps(2)
p.want = True
out.append([p.wait("b"), p.take("b"), p.wait("b")])
p.want = True
out.append([p.wait("b"), p.take("b"), p.wait("b")])
`);
    expect(got).toEqual([0, [0, true, null], [0, true, null]]);
  });

  test("Caps Lock is set to the viewer's state: tapped only when the machine's differs, read where it can be", () => {
    const got = py(`
real = [False]
taps = []
def tap():
    taps.append(1)
    real[0] = not real[0]
def run(read, states):
    taps.clear()
    c = r.CapsLock(read, tap)
    for s in states:
        c.set(s)
    return [len(taps), real[0]]
out.append(run(lambda: real[0], [True, True, False]))
real[0] = True
out.append(run(lambda: real[0], [True, False]))
# Nothing says how it stands: followed from off.
out.append(run(lambda: None, [False, True, False]))
c = r.CapsLock(lambda: None, tap)
taps.clear()
c.toggled()
c.set(True)
out.append(len(taps))
`);
    expect(got).toEqual([[2, false], [1, false], [2, false], 0]);
  });

  // Linux names a light with colons (`input3::capslock`), which Windows takes in no folder's name.
  test.skipIf(process.platform === "win32")("a keyboard's light says whether Caps Lock is on; without one nothing is said", () => {
    const got = py(`
import os, tempfile
d = tempfile.mkdtemp()
out.append(r.caps_led(d))
for name, v in (("input3::capslock", "0"), ("input3::numlock", "1")):
    os.mkdir(os.path.join(d, name))
    open(os.path.join(d, name, "brightness"), "w").write(v + "\\n")
out.append(r.caps_led(d))
open(os.path.join(d, "input3::capslock", "brightness"), "w").write("1\\n")
out.append(r.caps_led(d))
`);
    expect(got).toEqual([null, false, true]);
  });

  test("an X11 screen's size: the server's, unless the operator wrote another", () => {
    const got = py(`
W, H = "SPACE_DESKTOP_X11_WIDTH", "SPACE_DESKTOP_X11_HEIGHT"
for asked, env in (((2560, 1600), {}), ((2560, 1600), {W: "1280", H: "800"}), ((2560, 1600), {W: "", H: "wide"}), (None, {}), (None, {W: "1280", H: "800"})):
    out.append(r.x11_size(asked, env))
`);
    expect(got).toEqual([[2560, 1600], [1280, 800], [2560, 1600], [1920, 1080], [1280, 800]]);
  });

  test("what an X11 screen's monitors show, without the space of one that is off", () => {
    const got = py(`
import linux_x11 as x
out += [x.bounds([(0, 0, 2560, 1440)]), x.bounds([(1920, 0, 2560, 1440), (0, 360, 1920, 1080), (4480, 0, 0, 0)]), x.bounds([])]
`);
    expect(got).toEqual([[0, 0, 2560, 1440], [0, 0, 4480, 1440], null]);
  });

  test("the X11 key that types a character: plain or with shift, in the layout in use, under Caps Lock", () => {
    const got = py(`
import linux_x11 as x
# a A / 1 ! in the first group, Cyrillic ef and the same digits in the second, a key with one symbol, a spare one.
table = [[0x61, 0x41, 0x6c6, 0x6e6], [0x31, 0x21, 0x31, 0x22], [0xff0d, 0, 0xff0d, 0], [0, 0, 0, 0]]
for sym, group, caps in ((0x61, 0, False), (0x41, 0, False), (0x61, 0, True), (0x41, 0, True), (0x21, 0, True), (0x22, 0, False), (0x22, 1, False), (0x61, 1, False), (0x1004f60, 0, False)):
    out.append(x.find_key(table, sym, group, caps))
out.append([x.wheel_button(0, 1), x.wheel_button(0, -1), x.wheel_button(1, -1), x.wheel_button(1, 1)])
`);
    expect(got).toEqual([[0, false], [0, true], [0, true], [0, false], [1, true], null, [1, true], null, null, [5, 4, 6, 7]]);
  });
});
